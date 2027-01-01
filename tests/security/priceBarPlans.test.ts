// @vitest-environment node
// D-1933: Turso bills every row a statement scans, and `price_bar` holds about half a million rows. Without table
// statistics SQLite answers `market = ? AND d = ?` through the primary key (market, code, d), which scans every row of
// the market, although idx_price_bar_market_d (market, d) exists. This test reads every SQL text of the source that
// names price_bar, asks SQLite for its plan on the real schema and fails on a plan that walks the whole market.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Client } from "@libsql/client";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupTempDbs, freshDb } from "../db/helpers";

/** Statements that read the whole table on purpose, outside the nightly jobs: one line each, with the reason. */
const WHOLE_TABLE: readonly { file: string; why: string }[] = [
  { file: "scripts/restore/cohortCheck.mjs", why: "restore drill, on a restored copy" },
  { file: "src/lib/data/splitFrequency.ts", why: "one-off research report, run by hand" },
  { file: "src/lib/data/backfill/seedRecent.mjs", why: "one-off seeding, run by hand" },
];

/** The text of a string, template or `a + b` expression; every `${…}` reads as one bound value. */
function textOf(n: ts.Node): string | null {
  if (ts.isStringLiteralLike(n)) return n.text;
  if (ts.isTemplateExpression(n))
    return n.head.text + n.templateSpans.map((s) => `?${s.literal.text}`).join("");
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const a = textOf(n.left);
    const b = textOf(n.right);
    return a === null && b === null ? null : `${a ?? "?"}${b ?? "?"}`;
  }
  return null;
}

function sqlTexts(file: string): string[] {
  const out: string[] = [];
  const walk = (n: ts.Node): void => {
    const t = textOf(n);
    if (t !== null) {
      if (/\b(FROM|JOIN)\s+price_bar\b/.test(t) && /^\s*(SELECT|WITH|INSERT|DELETE)\b/i.test(t))
        out.push(t);
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true));
  return out;
}

const files = execFileSync(
  "git",
  ["grep", "-l", "price_bar", "--", "src", "scripts", "worker/src"],
  {
    encoding: "utf8",
  },
)
  .split("\n")
  .filter((f) => /\.(ts|tsx|mjs)$/.test(f) && !/\.(test|d)\.|\.d\.mts$/.test(f));

let db: Client;
beforeAll(async () => {
  db = await freshDb("main");
});
afterAll(cleanupTempDbs);

/** The plan lines of `sql` that walk price_bar without a date or a code. */
async function wholeMarket(sql: string): Promise<string[] | null> {
  // a whole WHERE clause passed in as a constant cannot be planned here (nightHealth: a dated universe list)
  if (/\bWHERE \?\s*$/.test(sql)) return null;
  const names = new Set(
    [
      ...sql.matchAll(
        /\bprice_bar(?:\s+(?:AS\s+)?(?!WHERE|JOIN|ON|ORDER|GROUP|INDEXED|LIMIT|AS)([a-z]\w*))?/gi,
      ),
    ].map((m) => m[1] ?? "price_bar"),
  );
  let rows;
  try {
    const args = Array<string>((sql.match(/\?/g) ?? []).length).fill("1");
    rows = (await db.execute({ sql: `EXPLAIN QUERY PLAN ${sql}`, args })).rows;
  } catch {
    return null; // a text built from fragments that does not stand alone
  }
  return rows
    .map((r) => String(r.detail))
    .filter((d) => {
      const m = /^(SCAN|SEARCH) (\S+)(.*)$/.exec(d);
      if (m === null || !names.has(m[2]!)) return false;
      // MIN/MAX over an index prefix reads one row
      if (
        /COVERING INDEX idx_price_bar_market_d \(market=\?\)/.test(d) &&
        /\b(MIN|MAX)\((\w+\.)?d\)/.test(sql)
      )
        return false;
      return m[1] === "SCAN" || /\(market=\?\)/.test(m[3]!);
    });
}

describe("price_bar reads never walk the whole market", () => {
  it("catches the query shape that used up the December 2026 allowance", async () => {
    expect(
      await wholeMarket("SELECT code, c FROM price_bar WHERE market = ? AND d = ?"),
    ).toHaveLength(1);
    expect(
      await wholeMarket(
        "SELECT code, c FROM price_bar INDEXED BY idx_price_bar_market_d WHERE market = ? AND d = ?",
      ),
    ).toEqual([]);
  });

  it("every statement of the source uses a date or a code", async () => {
    const bad: string[] = [];
    let planned = 0;
    for (const file of files) {
      if (WHOLE_TABLE.some((w) => w.file === file)) continue;
      for (const sql of sqlTexts(file)) {
        const walks = await wholeMarket(sql);
        if (walks === null) continue;
        planned += 1;
        if (walks.length > 0)
          bad.push(`${file}: ${sql.replace(/\s+/g, " ").slice(0, 160)} => ${walks.join("; ")}`);
      }
    }
    expect(bad).toEqual([]);
    expect(planned).toBeGreaterThan(50); // the reader still understands the source
  });
});
