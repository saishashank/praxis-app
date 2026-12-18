// @vitest-environment node
// D-1902 / D-1903: the extra inputs of the historic probe check. Short interest and confirmed dividends
// read from the database (keyset paging, only confirmed actions), dividend history derived from the
// Yahoo history files on disk (explicit events, adjclose factor, events-only files, several folders),
// and the read-only retry wrapper of the database client. Synthetic ZZ data only.
import type { Client } from "@libsql/client";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { isReadSql, withReadRetry } from "@/lib/cortex/transient";
import { loadDerivedDividends } from "@/lib/replay/derivedDividends";
import { loadProbeExtras } from "@/lib/replay/probeExtras";
import { cleanupTempDbs, freshDb } from "../db/helpers";

afterEach(cleanupTempDbs);

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmpDir = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), "praxis-div-"));
  dirs.push(d);
  return d;
};

describe("loadProbeExtras", () => {
  async function seed(db: Client): Promise<void> {
    const short = (code: string, asOf: string, ppm: number) => ({
      sql: `INSERT INTO short_interest (market, code, as_of, short_ppm, published_at, ingested_at, source)
            VALUES ('AU', ?, ?, ?, 't', 't', 'zz')`,
      args: [code, asOf, ppm],
    });
    const action = (id: number, code: string, type: string, ex: string, dps: number) => ({
      sql: `INSERT INTO corporate_action (id, market, code, type, ex_date, payload_json, evidence_json, known_at)
            VALUES (?, 'AU', ?, ?, ?, ?, ?, ?)`,
      args: [
        id,
        code,
        type,
        ex,
        id === 7 ? "5" : JSON.stringify({ dps }),
        id === 4 ? "not json" : null,
        id === 7 ? null : `${ex}T00:00:00.000Z`,
      ],
    });
    const event = (actionId: number, status: string) => ({
      sql: `INSERT INTO corporate_action_event (action_id, at, status, by, note) VALUES (?, '2026-03-01T00:00:00Z', ?, 'zz', NULL)`,
      args: [actionId, status],
    });
    await db.batch(
      [
        short("ZZA", "2026-01-15", 1200),
        short("ZZA", "2026-02-15", 1500),
        short("ZZB", "2026-02-01", 300),
        short("ZZA", "2024-01-01", 999), // before `from`: not read
        action(1, "ZZA", "cash_dividend", "2026-02-20", 0.5), // confirmed
        action(2, "ZZB", "special_dividend", "2026-02-21", 1), // confirmed
        action(3, "ZZB", "cash_dividend", "2026-02-22", 0.2), // queued: pending, not read
        action(4, "ZZA", "cash_dividend", "2026-03-20", 0.3), // confirmed, evidence is not JSON
        action(5, "ZZA", "split", "2026-02-20", 2), // not a dividend: not read
        action(6, "ZZA", "cash_dividend", "2020-01-01", 9), // before `from`
        action(7, "ZZC", "cash_dividend", "2026-04-01", 1), // payload not an object, no known_at
        event(1, "auto_confirmed"),
        event(2, "auto_confirmed"),
        event(3, "queued"),
        event(4, "auto_confirmed"),
        event(7, "auto_confirmed"),
      ],
      "write",
    );
  }

  it("reads short interest by code and only the confirmed dividend actions since `from`", async () => {
    const db = await freshDb("main");
    await seed(db);
    const x = await loadProbeExtras(db, "AU", "2026-01-01");
    expect(x.shortRows).toBe(3);
    expect(x.shorts.get("ZZA")).toEqual([
      { asOf: "2026-01-15", ppm: 1200 },
      { asOf: "2026-02-15", ppm: 1500 },
    ]);
    expect(x.shorts.get("ZZB")).toEqual([{ asOf: "2026-02-01", ppm: 300 }]);
    expect(x.dividendRows).toBe(5); // actions read (the pending one included), not only confirmed
    expect([...x.corpActions.keys()].sort()).toEqual(["ZZA", "ZZB", "ZZC"]);
    expect(x.corpActions.get("ZZC")![0]).toMatchObject({ payload: {}, knownAt: null });
    expect(
      x.corpActions
        .get("ZZA")!
        .map((a) => [a.exDate, (a as { status?: string }).status, a.payload.dps]),
    ).toEqual([
      ["2026-02-20", "confirmed", 0.5],
      ["2026-03-20", "confirmed", 0.3],
    ]);
    // ZZB's queued one is pending and dropped; its special dividend is confirmed
    expect(x.corpActions.get("ZZB")!.map((a) => a.type)).toEqual(["special_dividend"]);
    db.close();
  });

  it("an empty database gives empty maps and zero counts", async () => {
    const db = await freshDb("main");
    const x = await loadProbeExtras(db, "AU", "2026-01-01");
    expect(x.shorts.size).toBe(0);
    expect(x.corpActions.size).toBe(0);
    expect([x.shortRows, x.dividendRows]).toEqual([0, 0]);
    db.close();
  });

  it("pages short interest by keyset: a full page asks again after its last (code, as_of)", async () => {
    const pages: { sql: string; args: unknown[] }[] = [];
    const full = Array.from({ length: 20_000 }, (_, i) => ({
      code: "ZZA",
      as_of: `d${String(i).padStart(6, "0")}`,
      short_ppm: 1,
    }));
    const db = {
      execute: async (s: { sql: string; args: unknown[] }) => {
        if (!/short_interest/.test(s.sql)) return { rows: [] };
        pages.push(s);
        return { rows: pages.length === 1 ? full : [{ code: "ZZB", as_of: "z", short_ppm: 2 }] };
      },
    };
    const x = await loadProbeExtras(db as never, "AU", "2026-01-01");
    expect(pages).toHaveLength(2);
    expect(pages[0]!.sql).not.toContain("(code, as_of) >");
    expect(pages[1]!.sql).toContain("(code, as_of) > (?, ?)");
    expect(pages[1]!.args).toEqual(["AU", "2026-01-01", "ZZA", "d019999"]);
    expect(x.shortRows).toBe(20_001);
    expect(x.shorts.get("ZZB")).toEqual([{ asOf: "z", ppm: 2 }]);
  });
});

describe("loadDerivedDividends", () => {
  const T = (iso: string): number => Date.parse(iso) / 1000;
  const write = (dir: string, name: string, body: unknown): void =>
    writeFileSync(path.join(dir, name), typeof body === "string" ? body : JSON.stringify(body));

  it("uses explicit events, the adjclose factor, and events-only files; one dividend per code and day", () => {
    const a = tmpDir();
    const b = tmpDir();
    // AAA: explicit events win over the (also present) adjclose step
    write(a, "AAA.json", {
      timestamps: [T("2026-02-18T23:00:00Z"), T("2026-02-19T23:00:00Z")],
      close: [10, 9],
      adjclose: [9, 9],
      dividends: { "1": { amount: 1, date: T("2026-02-19T23:00:00Z") } },
    });
    // BBB: price file without events: the factor step 1 - 0.8/40 gives dps 0.8
    const f = 1 - 0.8 / 40;
    write(a, "BBB.json", {
      timestamps: [T("2026-03-01T23:00:00Z"), T("2026-03-02T23:00:00Z"), T("2026-03-03T23:00:00Z")],
      close: [40, 39.2, 39.5],
      adjclose: [40 * f, 39.2, 39.5],
    });
    // CCC: events only, fetched_at gives the history end
    write(a, "CCC.json", {
      dividends: { "1": { amount: 0.4, date: T("2026-04-02T00:00:00Z") } },
      fetched_at: "2026-05-01T08:00:00Z",
    });
    // DDD: events only but empty; EEE: not a history file; a non-json file; a price file with no bars
    write(a, "DDD.json", { dividends: {} });
    write(a, "EEE.json", { something: 1 });
    write(a, "notes.txt", "ignore me");
    write(a, "FFF.json", { timestamps: [], close: [], adjclose: [] });
    // the second folder repeats AAA's day (dropped) and adds another AAA day and a new code
    write(b, "AAA.json", {
      dividends: {
        "1": { amount: 7, date: T("2026-02-19T23:00:00Z") },
        "2": { amount: 2, date: T("2026-06-10T00:00:00Z") },
      },
      fetched_at: "2026-06-12T00:00:00Z",
    });
    write(b, "GGG.json", { dividends: { "1": { amount: 0.1, date: T("2020-01-01T00:00:00Z") } } });
    const r = loadDerivedDividends([a, b], "2026-01-01");
    expect(r.files).toBe(7); // AAA BBB CCC DDD FFF (a) + AAA GGG (b); EEE is no history file
    expect([...r.byCode.keys()].sort()).toEqual(["AAA", "BBB", "CCC"]);
    expect(r.byCode.get("AAA")!.map((x) => [x.exDate, x.payload.dps])).toEqual([
      ["2026-02-20", 1],
      ["2026-06-10", 2],
    ]);
    expect(Number(r.byCode.get("BBB")![0]!.payload.dps)).toBeCloseTo(0.8, 6);
    expect(r.byCode.get("BBB")![0]!.payload.source).toBe("yahoo_adjclose");
    expect(r.byCode.get("CCC")![0]).toMatchObject({
      id: "derived:CCC:2026-04-02",
      exDate: "2026-04-02",
    });
    expect(r.rows).toBe(4);
    expect(r.last).toBe("2026-06-12");
  });

  it("an empty folder gives nothing and a null history end", () => {
    const d = tmpDir();
    mkdirSync(path.join(d, "sub"));
    const r = loadDerivedDividends([d], "2026-01-01");
    expect(r).toEqual({ byCode: new Map(), rows: 0, files: 0, last: null });
  });
});

type Loose = {
  execute: (s: unknown) => Promise<unknown>;
  batch: (s: unknown) => Promise<unknown>;
  close: () => string;
};

describe("withReadRetry and isReadSql", () => {
  const dropped = () =>
    Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });

  it("tells reads from writes, with leading space and object statements", () => {
    expect(isReadSql("  SELECT 1")).toBe(true);
    expect(isReadSql("with x as (select 1) select * from x")).toBe(true);
    expect(isReadSql({ sql: "PRAGMA foreign_keys" })).toBe(true);
    expect(isReadSql("INSERT INTO t VALUES (1)")).toBe(false);
    expect(isReadSql({ sql: "DELETE FROM t" })).toBe(false);
    expect(isReadSql("selected")).toBe(false);
  });

  it("retries a read batch, never a batch with a write, and gives up after the tries", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    let batches = 0;
    const db = {
      url: "file:x",
      execute: async () => {
        throw dropped();
      },
      batch: async () => {
        batches += 1;
        throw dropped();
      },
      close() {
        return this === db ? "bound" : "unbound";
      },
    };
    const r = withReadRetry(db, 3, sleep) as unknown as Loose;
    await expect(r.batch(["SELECT 1", { sql: "select 2" }])).rejects.toThrow("fetch failed");
    expect(batches).toBe(3);
    expect(waits).toEqual([1000, 2000]);
    batches = 0;
    await expect(r.batch(["SELECT 1", "INSERT INTO t VALUES (1)"])).rejects.toThrow();
    expect(batches).toBe(1);
    batches = 0;
    await expect(r.batch("SELECT 1")).rejects.toThrow(); // not an array: never retried
    expect(batches).toBe(1);
    // a plain property and a method pass through, the method bound to the real client
    expect((r as unknown as typeof db).url).toBe("file:x");
    expect(r.close()).toBe("bound");
  });

  it("a data error is thrown at once, and a read that recovers returns its result", async () => {
    let n = 0;
    const db = {
      execute: async (s: string) => {
        n += 1;
        if (s === "SELECT bad") throw new RangeError("data error");
        if (n < 3) throw dropped();
        return "ok";
      },
      batch: async () => "b",
    };
    const r = withReadRetry(db, 5, async () => undefined) as unknown as Loose;
    await expect(r.execute("SELECT bad")).rejects.toThrow("data error");
    expect(n).toBe(1);
    await expect(r.execute("SELECT 1")).resolves.toBe("ok");
    expect(n).toBe(3);
    await expect(r.batch(["SELECT 1"])).resolves.toBe("b");
  });
});

describe("derived dividend edge cases", () => {
  it("skips bars without a usable close or adjusted close, and reads the default window and zone", async () => {
    const { dividendsFromAdjClose, dividendsFromEvents } =
      await import("@/lib/replay/derivedDividends");
    const DAY = 86_400;
    const t0 = Date.parse("2025-08-20T00:00:00Z") / 1000;
    const f = 1 - 0.5 / 10;
    const out = dividendsFromAdjClose("X", {
      timestamps: [t0, t0 + DAY, t0 + 2 * DAY, t0 + 3 * DAY, t0 + 4 * DAY],
      close: [10, null, 0, 9.5, 9.6],
      adjclose: [10 * f, 5, 5, 9.5, 9.6],
      tz: "Australia/Sydney",
    });
    // the null and zero bars are skipped; the step from the first bar to the fourth is the dividend
    expect(out).toHaveLength(1);
    expect(Number(out[0]!.payload.dps)).toBeCloseTo(0.5, 6);
    expect(out[0]!.exDate).toBe("2025-08-23");
    // events: no usable amount or date is dropped; a negative amount too
    expect(
      dividendsFromEvents("X", { a: { amount: 1 }, b: { date: t0 }, c: { amount: -1, date: t0 } }),
    ).toEqual([]);
  });
});
