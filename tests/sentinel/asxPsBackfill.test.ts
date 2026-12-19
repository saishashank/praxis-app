// @vitest-environment node
// D-1911: the store half of the price-sensitive back-fill. psdeep-NNN.json is stored only after the audit: the meta
// file says the paged list was contiguous and at least 95 % of the items dated 25 Nov to 19 Dec already exist as
// price-sensitive rows published within a minute. Items the filter let through without the flag are dropped and
// counted. A failed audit stores nothing from the psdeep files and exits non-zero. A success writes one run_record
// marker (job asx-ps-backfill, key asx-ps-backfill:AU:<coveredFrom>). Real migrated database, no network.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { asxIngestMain } from "@/lib/data/asxIngest";
import {
  overlapAudit,
  overlapPasses,
  parsePsMeta,
  psBackfillKey,
  psItemsOf,
  readPsBackfillMarker,
} from "@/lib/data/psBackfill";
import { loadMigrations, migrateUp } from "@/lib/db/migrate-core.mjs";
import { cleanupTempDbs, MIGRATIONS, tempDbUrl, track } from "../db/helpers";

afterEach(cleanupTempDbs);

const NOW = Date.parse("2026-12-19T10:00:00.000Z");

type Item = {
  symbol: string;
  date: string;
  documentKey: string;
  headline: string;
  isPriceSensitive: boolean;
  announcementTypes: string[];
};
const item = (n: number, date: string, ps = true): Item => ({
  symbol: `Z${String.fromCharCode(65 + (n % 20))}${String.fromCharCode(65 + ((n * 7) % 20))}`,
  date,
  documentKey: `2924-0${String(3300000 + n)}-X`,
  headline: `ann ${n}`,
  isPriceSensitive: ps,
  announcementTypes: ["Quarterly"],
});
/** 20 forward items in the audit window (December 2026), one hour apart. */
const forward = (): Item[] =>
  Array.from({ length: 20 }, (_, i) =>
    item(i, new Date(Date.parse("2026-12-01T01:00:00Z") + i * 3_600_000).toISOString()),
  );
/** Back-filled items of August: 3 price-sensitive, 2 without the flag. */
const august = (): Item[] => [
  item(100, "2026-08-27T02:00:00.000Z"),
  item(101, "2026-08-26T02:00:00.000Z"),
  item(102, "2026-08-25T02:00:00.000Z"),
  item(103, "2026-08-26T03:00:00.000Z", false),
  item(104, "2026-08-25T03:00:00.000Z", false),
];
const body = (items: unknown[]) => JSON.stringify({ data: { items } });
const meta = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    filter: "price_sensitive",
    stop: "cap",
    pages: 100,
    items: 25,
    oldest: "2026-08-24T22:00:00.000Z",
    newest: "2026-12-19T01:00:00.000Z",
    contiguous: true,
    firstGap: null,
    coveredFrom: "2026-08-25",
    ...over,
  });

async function setup(forwardItems: Item[] = forward()) {
  const url = tempDbUrl();
  const db = track(createClient({ url }));
  await migrateUp(db, await loadMigrations(MIGRATIONS("main")));
  const mk = (name: string, files: Record<string, string>) => {
    const d = mkdtempSync(path.join(tmpdir(), `asx-ps-${name}-`));
    for (const [n, text] of Object.entries(files)) writeFileSync(path.join(d, n), text);
    return d;
  };
  const lines: string[] = [];
  const ingest = (dir: string) =>
    asxIngestMain(
      ["--dir", dir],
      { TURSO_MAIN_URL: url },
      { nowMs: () => NOW, out: (s) => lines.push(s), openDb: (u) => createClient({ url: u }) },
    );
  // the forward ingest: what the 30-minute run already stored
  await ingest(mk("fwd", { "feed.json": body(forwardItems) }));
  lines.length = 0;
  return { db, mk, ingest, lines };
}

const count = async (db: Client, sql: string): Promise<number> =>
  Number((await db.execute(sql)).rows[0]!.n);
const markers = async (db: Client) =>
  (
    await db.execute(
      "SELECT concurrency_key AS k, details_json AS d FROM run_record WHERE job = 'asx-ps-backfill' ORDER BY 1",
    )
  ).rows.map((r) => ({ k: String(r.k), d: JSON.parse(String(r.d)) as Record<string, unknown> }));

describe("asx-ingest psdeep (D-1911)", () => {
  it("stores only price-sensitive items, drops and counts the rest, audits the overlap, writes the marker", async () => {
    const t = await setup();
    const dir = t.mk("ok", {
      "psdeep-001.json": body([...forward(), ...august()]),
      "psdeep-meta.json": meta(),
    });
    const before = await count(t.db, "SELECT COUNT(*) n FROM announcement");
    expect(await t.ingest(dir)).toBe(0);
    expect(t.lines).toContain("asx-ingest psdeep: dropped_non_ps=2");
    expect(t.lines).toContain("asx-ingest psdeep-audit: overlap=20/20 pass=true");
    expect(t.lines.some((l) => /^asx-ingest psdeep-001\.json: ok seen=23 new=3 /.test(l))).toBe(
      true,
    );
    expect(await count(t.db, "SELECT COUNT(*) n FROM announcement")).toBe(before + 3);
    expect(
      await count(t.db, "SELECT COUNT(*) n FROM announcement WHERE published_at < '2026-09-01'"),
    ).toBe(3);
    expect(await count(t.db, "SELECT COUNT(*) n FROM announcement WHERE price_sensitive = 0")).toBe(
      0,
    );
    // nothing back-filled is assessed (only the carry window is)
    expect(await count(t.db, "SELECT COUNT(*) n FROM item_assessment")).toBe(0);
    const m = await markers(t.db);
    expect(m).toHaveLength(1);
    expect(m[0]!.k).toBe(psBackfillKey("2026-08-25"));
    expect(m[0]!.k).toBe("asx-ps-backfill:AU:2026-08-25");
    expect(m[0]!.d).toMatchObject({
      coveredFrom: "2026-08-25",
      contiguous: true,
      overlap: { matched: 20, n: 20 },
      items: 23,
    });
    expect(await readPsBackfillMarker(t.db)).toMatchObject({ coveredFrom: "2026-08-25" });
    // a second run adds nothing and keeps one marker
    expect(await t.ingest(dir)).toBe(0);
    expect(await markers(t.db)).toHaveLength(1);
    expect(await count(t.db, "SELECT COUNT(*) n FROM announcement")).toBe(before + 3);
  });

  it("a failed overlap audit stores nothing from the psdeep files, writes no marker and exits non-zero", async () => {
    const t = await setup();
    // 12 of the 20 window items are unknown to the forward ingest: 8/20 matched
    const strangers = Array.from({ length: 12 }, (_, i) =>
      item(500 + i, new Date(Date.parse("2026-12-05T01:00:00Z") + i * 3_600_000).toISOString()),
    );
    const dir = t.mk("bad", {
      "psdeep-001.json": body([...forward().slice(0, 8), ...strangers, ...august()]),
      "psdeep-meta.json": meta(),
    });
    const before = await count(t.db, "SELECT COUNT(*) n FROM announcement");
    expect(await t.ingest(dir)).toBe(1);
    expect(t.lines).toContain("asx-ingest psdeep-audit: overlap=8/20 pass=false");
    expect(t.lines.some((l) => l.startsWith("asx-ingest psdeep: refused"))).toBe(true);
    expect(await count(t.db, "SELECT COUNT(*) n FROM announcement")).toBe(before);
    expect(await count(t.db, "SELECT COUNT(*) n FROM announcement_archive")).toBe(before);
    expect(await markers(t.db)).toHaveLength(0);
  });

  it("a list that is not contiguous, or a missing or unreadable meta file, stores nothing and exits non-zero", async () => {
    for (const metaText of [meta({ contiguous: false }), "not json", null]) {
      const t = await setup();
      const files: Record<string, string> = {
        "psdeep-001.json": body([...forward(), ...august()]),
      };
      if (metaText !== null) files["psdeep-meta.json"] = metaText;
      const before = await count(t.db, "SELECT COUNT(*) n FROM announcement");
      expect(await t.ingest(t.mk("gap", files))).toBe(1);
      expect(await count(t.db, "SELECT COUNT(*) n FROM announcement")).toBe(before);
      expect(await markers(t.db)).toHaveLength(0);
    }
  });

  it("the audit needs 95 %: 19 of 20 passes, 18 of 20 fails; a window with no items fails", async () => {
    expect(overlapPasses(19, 20)).toBe(true);
    expect(overlapPasses(18, 20)).toBe(false);
    expect(overlapPasses(0, 0)).toBe(false);
    const t = await setup();
    const nineteen = [...forward().slice(0, 19), item(900, "2026-12-10T01:00:00.000Z")];
    expect(await overlapAudit(t.db, nineteen)).toEqual({ matched: 19, n: 20, pass: true });
    const eighteen = [
      ...forward().slice(0, 18),
      item(901, "2026-12-10T01:00:00.000Z"),
      item(902, "2026-12-11T01:00:00.000Z"),
    ];
    expect(await overlapAudit(t.db, eighteen)).toMatchObject({ matched: 18, n: 20, pass: false });
    // items outside 25 Nov to 19 Dec are not in the window
    expect(await overlapAudit(t.db, august())).toEqual({ matched: 0, n: 0, pass: false });
  });

  it("a held row matches only when it is price sensitive and within a minute", async () => {
    const f = forward();
    const t = await setup([
      // item 0 held as NOT price sensitive; item 1 held 61 s away; the rest as they are
      { ...f[0]!, isPriceSensitive: false },
      { ...f[1]!, date: new Date(Date.parse(f[1]!.date) + 61_000).toISOString() },
      ...f.slice(2),
    ]);
    expect(await overlapAudit(t.db, f)).toMatchObject({ matched: 18, n: 20 });
    const near = [
      { ...f[0]!, isPriceSensitive: true },
      { ...f[1]!, date: new Date(Date.parse(f[1]!.date) + 60_000).toISOString() },
    ];
    // 60 s is within the minute; the row held for item 0 is not price sensitive
    const t2 = await setup([{ ...f[0]!, isPriceSensitive: false }, f[1]!]);
    expect(await overlapAudit(t2.db, near)).toMatchObject({ matched: 1, n: 2 });
  });

  it("chunks the IN list at 200 keys", async () => {
    const t = await setup([]);
    const many = Array.from({ length: 450 }, (_, i) =>
      item(2000 + i, new Date(Date.parse("2026-12-02T01:00:00Z") + i * 1000).toISOString()),
    );
    const calls: number[] = [];
    const spy = {
      execute: async (stmt: unknown) => {
        const q = stmt as { sql: string; args: unknown[] };
        calls.push(q.args.length - 2);
        return t.db.execute(q as never);
      },
    } as Pick<Client, "execute">;
    const r = await overlapAudit(spy, many);
    expect(r).toMatchObject({ matched: 0, n: 450 });
    expect(calls).toEqual([200, 200, 50]);
  });
});

describe("psBackfill helpers", () => {
  it("psItemsOf keeps flagged items and counts the rest; parsePsMeta reads defensively", () => {
    const r = psItemsOf(body([...forward().slice(0, 2), ...august()]));
    expect(r!.kept).toHaveLength(5);
    expect(r!.dropped).toBe(2);
    expect(JSON.parse(r!.keptBody).data.items).toHaveLength(5);
    expect(psItemsOf("nope")).toBeNull();
    expect(psItemsOf(JSON.stringify({ data: {} }))).toBeNull();
    expect(parsePsMeta(null)).toBeNull();
    expect(parsePsMeta(meta())).toMatchObject({ contiguous: true, coveredFrom: "2026-08-25" });
    expect(parsePsMeta(meta({ coveredFrom: "soon" }))).toBeNull();
    expect(parsePsMeta(meta({ contiguous: "yes" }))!.contiguous).toBe(false);
  });

  it("with no marker nothing is read as covered; the earliest coveredFrom wins", async () => {
    const t = await setup([]);
    expect(await readPsBackfillMarker(t.db)).toBeNull();
    for (const d of ["2026-09-01", "2026-08-25", "2026-10-02"]) {
      await t.db.execute({
        sql: `INSERT INTO run_record (job, market, concurrency_key, started_at, status)
              VALUES ('asx-ps-backfill', 'AU', ?, '2026-12-19T10:00:00.000Z', 'success')`,
        args: [psBackfillKey(d)],
      });
    }
    expect(await readPsBackfillMarker(t.db)).toEqual({
      coveredFrom: "2026-08-25",
      at: "2026-12-19T10:00:00.000Z",
    });
  });
});
