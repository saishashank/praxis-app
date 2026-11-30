// @vitest-environment node
// D-1863: the nightly shortlist (SL.v1) runs on bars adjusted for the share re-bases CONFIRMED by the
// decision cut-off, and leaves out a code with an unexplained price break (reason price_break). ZZCON is
// the steadiest riser and consolidates 1-for-10 on session 300 (price x10, volume / 10 in the raw bars).
// Synthetic ZZ codes and dates.
import type { Client, InStatement } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadShortlistInputs, adjustForShortlist } from "@/lib/picks/shortlistLoad";
import { shortlistNotes, type DayBar } from "@/lib/picks/shortlist";
import { PRICE_BREAK, PRICE_BREAK_WORDS } from "@/lib/data/adjustBars";
import { makeRational } from "@/lib/money/rational";
import { cleanupTempDbs, freshDb } from "../db/helpers";

const START = Date.parse("2025-01-01T00:00:00Z");
const day = (i: number) => new Date(START + i * 86_400_000).toISOString().slice(0, 10);
const N = 340;
const EX = 300;
const D = day(N - 1);
let db: Client;

const p4 = (x: number): number => Math.round(x * 10_000) / 10_000;

function rows(code: string, g: number, phase: number, consolidated: boolean): InStatement[] {
  return Array.from({ length: N }, (_, i) => {
    const base = 10 * (1 + g) ** i * (1 + 0.01 * Math.sin(i / 3 + phase));
    const post = consolidated && i >= EX;
    const c = post ? base * 10 : base;
    return {
      sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
            VALUES ('AU', ?, ?, ?, ?, ?, ?, ?, 'test', ?, ?)`,
      args: [
        code,
        day(i),
        p4(c * 0.998),
        p4(c * 1.015),
        p4(c * 0.985),
        p4(c),
        post ? 10_000 : 100_000,
        `${day(i)}T07:00:00.000Z`,
        `${day(i)}T07:00:00.000Z`,
      ],
    };
  });
}

async function confirm(knownAt: string) {
  const res = await db.execute({
    sql: `INSERT INTO corporate_action (market, code, type, ex_date, record_date, payload_json, evidence_json, known_at)
          VALUES ('AU', 'ZZCON', 'consolidation', ?, NULL, ?, NULL, ?)`,
    args: [day(EX), JSON.stringify({ old: 10, new: 1 }), knownAt],
  });
  await db.execute({
    sql: `INSERT INTO corporate_action_event (action_id, at, status, by, note)
          VALUES (?, ?, 'auto_confirmed', 'synthetic', NULL)`,
    args: [res.lastInsertRowid as never, knownAt],
  });
}

beforeEach(async () => {
  db = await freshDb("main");
  const stmts: InStatement[] = [];
  const codes: [string, string][] = [["ZZCON", "U1"]];
  stmts.push(...rows("ZZCON", 0.005, 0, true));
  [0.004, 0.0035, 0.003, 0.0028, 0.0025].forEach((g, k) => {
    codes.push([`ZZUP${k}`, "U1"]);
    stmts.push(...rows(`ZZUP${k}`, g, k + 1, false));
  });
  [0, -0.001, 0.0002, -0.0005, 0.0001, -0.002].forEach((g, k) => {
    codes.push([`ZZFL${k}`, "U2"]);
    stmts.push(...rows(`ZZFL${k}`, g, k + 7, false));
  });
  for (const [code, tier] of codes) {
    stmts.push({
      sql: `INSERT INTO universe_snapshot (market, d, code, status, tier, mcap_est, adv, halted)
            VALUES ('AU', ?, ?, 'active', ?, 1e9, 1e7, 0)`,
      args: [D, code, tier],
    });
  }
  await db.batch(stmts, "write");
});
afterEach(cleanupTempDbs);

const run = () => loadShortlistInputs(db as never, { market: "AU", d: D, exclude: new Set() });

describe("loadShortlistInputs on adjusted bars (D-1863)", () => {
  it("with the consolidation confirmed the code is ranked on its continuous rise, tonight's price raw", async () => {
    await confirm(`${day(EX - 1)}T00:00:00.000Z`);
    const out = await run();
    const x = out.find((p) => p.code === "ZZCON");
    expect(x).toBeDefined();
    const rise = Number(/up (\d+)%/.exec(x!.basedOn[0]!)![1]);
    expect(rise).toBeLessThan(60); // ~ +36 % in 63 sessions; the raw series would read +900 % and more
    expect(x!.referenceMicro).toBeGreaterThan(30_000_000n); // tonight's close is the RAW bar (about 55)
  });

  it("without a confirmed action the code is left out", async () => {
    const out = await run();
    expect(out.map((p) => p.code)).not.toContain("ZZCON");
    expect(out.length).toBeGreaterThan(0); // the other risers are unaffected
  });

  it("an action confirmed after the decision cut-off is not applied (no look-ahead)", async () => {
    await confirm(`${D}T23:59:00.000Z`); // after the cut-off of D
    expect((await run()).map((p) => p.code)).not.toContain("ZZCON");
  });
});

describe("shortlist notes (D-1863)", () => {
  it("a price_break code is left out of the ranking and noted with the fixed reason", () => {
    const bar = (i: number, c: number): DayBar => ({
      d: day(i),
      openMicro: BigInt(Math.round(c * 1e6)),
      highMicro: BigInt(Math.round(c * 1e6)),
      lowMicro: BigInt(Math.round(c * 1e6)),
      closeMicro: BigInt(Math.round(c * 1e6)),
      volume: 1000,
    });
    const notes = shortlistNotes(
      [{ code: "ZZB", tier: "U1", bars: [bar(0, 1), bar(1, 1)] }],
      day(1),
      ["ZZB"],
      new Set(["ZZB"]),
    );
    expect(notes.get("ZZB")).toEqual({
      note: PRICE_BREAK_WORDS,
      onShortlist: false,
      kind: "excluded",
      reason: PRICE_BREAK,
    });
  });

  it("adjustForShortlist keeps a code whose break a confirmed re-base explains", () => {
    const m = (i: number, c: number, v: number): DayBar => ({
      d: day(i),
      openMicro: BigInt(c),
      highMicro: BigInt(c),
      lowMicro: BigInt(c),
      closeMicro: BigInt(c),
      volume: v,
    });
    const bars = Array.from({ length: 30 }, (_, i) =>
      i < 20 ? m(i, 1_000_000, 1000) : m(i, 10_000_000, 100),
    );
    const re = new Map([["ZZB", [{ exDate: day(20), ratio: makeRational(1n, 10n) }]]]);
    const kept = adjustForShortlist(["ZZB"], new Map([["ZZB", bars]]), re);
    expect(kept.left).toEqual([]);
    expect(kept.bars.get("ZZB")![0]!.closeMicro).toBe(10_000_000n);
    expect(adjustForShortlist(["ZZB"], new Map([["ZZB", bars]]), new Map()).left).toEqual(["ZZB"]);
  });
});
