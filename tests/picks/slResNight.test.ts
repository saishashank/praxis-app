// @vitest-environment node
// D-1877 / D-1882: the nightly shadow steps on a real migrated database: the one bounded index read, SL.res and the
// overnight label stored once per night, and a failing step never stops the night.
import type { Client } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { INDEX_CODE } from "@/lib/data/index/indexBars.mjs";
import { staticProfile } from "@/lib/market/staticProfile.mjs";
import { loadNightIndexBars } from "@/lib/picks/nightIndex";
import { runPicksNight } from "@/lib/picks/nightly";
import { runOvernightGateNight } from "@/lib/picks/overnightNight";
import { runSlResShadow, SL_RES_SHADOW_JOB, type StoredSlRes } from "@/lib/picks/slResNight";
import type { DayBar } from "@/lib/picks/shortlist";
import type { LoadedBars } from "@/lib/picks/shortlistLoad";
import { mulberry32 } from "@/lib/picks/unprovenTrial";
import { cleanupTempDbs } from "../db/helpers";
import {
  D,
  MARKET,
  NOW,
  addBars,
  addUniverse,
  params,
  sessionList,
  world,
  type Sql,
} from "./harness";

const US = staticProfile(MARKET).regimeIndex!;
const DAYS = sessionList(300);
const LAST = DAYS[299]!;
const micro = (x: number): bigint => BigInt(Math.round(x * 1e6));
const levels = (rs: number[], start: number): number[] => {
  const out: number[] = [];
  let v = start;
  for (const r of rs) {
    v *= 1 + r;
    out.push(v);
  }
  return out;
};
const mkt = (() => {
  const rand = mulberry32(5);
  return DAYS.map((_, i) => (i === 0 ? 0 : 0.0015 + (rand() - 0.5) * 0.01));
})();
const asxBars = levels(mkt, 1000).map((c, i) => ({ d: DAYS[i]!, closeMicro: micro(c) }));
function barsOf(beta: number, drift: number, seed: number): DayBar[] {
  const rand = mulberry32(seed);
  const rs = mkt.map((m, i) =>
    i === 0 ? 0 : beta * m + (rand() - 0.5) * 0.008 + (i >= 300 - 63 ? drift : 0),
  );
  const closes = levels(rs, 100);
  return closes.map((c, i) => {
    const prev = i === 0 ? c : closes[i - 1]!;
    return {
      d: DAYS[i]!,
      openMicro: micro(prev),
      highMicro: micro(Math.max(c, prev) * 1.0125),
      lowMicro: micro(Math.min(c, prev) * 0.9875),
      closeMicro: micro(c),
      volume: 1_000_000,
    };
  });
}
const names = ["RISE1", "RISE2", "BETA2", ...Array.from({ length: 7 }, (_, k) => `FLAT${k}`)];
const loaded: LoadedBars = {
  codes: names,
  left: new Set(["FLAT6"]),
  tierOf: new Map(names.map((c) => [c, c === "RISE1" ? "U1" : "U2"] as const)),
  bars: new Map(
    names.map((c, k) => [
      c,
      c === "RISE1"
        ? barsOf(1, 0.0028, 31)
        : c === "RISE2"
          ? barsOf(1, 0.0016, 32)
          : c === "BETA2"
            ? barsOf(2, 0, 33)
            : barsOf(1, 0, 40 + k),
    ]),
  ),
};

let db: Client;
let run: Sql;
beforeAll(async () => {
  ({ db, run } = await world());
});
afterAll(cleanupTempDbs);
const rows = async (sql: string, args: (string | number)[] = []) =>
  (await db.execute({ sql, args })).rows.map((r) => ({ ...r }));
const insertIndex = (code: string, d: string, close: number) =>
  run(
    `INSERT INTO index_bar (market, index_code, d, o_micro, h_micro, l_micro, c_micro, source, published_at, ingested_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'test', ?, ?)`,
    [MARKET, code, d, close, close, close, close, `${d}T07:00:00.000Z`, `${d}T07:00:00.000Z`],
  );

describe("loadNightIndexBars (D-1877, D-1882)", () => {
  it("reads the ASX 200 up to D and the S&P 500 only strictly before D, within the date bounds", async () => {
    const day = (k: number) => DAYS[299 - k]!;
    await insertIndex(INDEX_CODE, day(0), 7_000_000_000);
    await insertIndex(INDEX_CODE, day(1), 6_990_000_000);
    await insertIndex(INDEX_CODE, "2000-01-03", 1_000_000_000); // far outside the 400-day window
    await insertIndex(US, day(0), 5_000_000_000); // dated D: never read at D's cut-off
    await insertIndex(US, day(1), 4_900_000_000);
    await insertIndex(US, day(2), 4_850_000_000);
    await insertIndex(US, "2000-01-03", 1_000_000_000); // older than the 10-day bound
    const r = await loadNightIndexBars(db, { market: MARKET, d: day(0) });
    expect(r.asx.map((b) => b.d)).toEqual([day(1), day(0)]);
    expect(r.gspc.map((b) => b.d)).toEqual([day(2), day(1)]);
    expect(r.gspc[1]!.closeMicro).toBe(4_900_000_000n);
  });
});

describe("runSlResShadow (D-1877)", () => {
  const o = () => ({
    market: MARKET,
    d: LAST,
    loaded,
    index: { asx: asxBars, gspc: [] },
    now: NOW,
    calendar: [],
  });

  it("stores the night once: SL.res codes, the SL.v1 codes of the same bars and the pool without left-out codes", async () => {
    const r = await runSlResShadow(db, o());
    expect(r).toEqual({ selected: 2, written: 1, trial: "pending 0" });
    const stored = await rows("SELECT * FROM run_record WHERE job = ?", [SL_RES_SHADOW_JOB]);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      concurrency_key: `${SL_RES_SHADOW_JOB}:${MARKET}:${LAST}`,
      status: "success",
      items_processed: 2,
    });
    const v = JSON.parse(String(stored[0]!.details_json)) as StoredSlRes;
    expect(v.codes).toEqual(["RISE1", "RISE2"]);
    expect(v.pool).toContain("BETA2");
    expect(v.pool).not.toContain("FLAT6"); // left out for a price break
    expect(v.v1.length).toBeLessThanOrEqual(5);
    // a rerun keeps the first row
    const again = await runSlResShadow(db, o());
    expect(again).toMatchObject({ selected: 2, written: 0 });
    expect(await rows("SELECT 1 FROM run_record WHERE job = ?", [SL_RES_SHADOW_JOB])).toHaveLength(
      1,
    );
  });

  it("writes nothing when the ASX 200 history is too short", async () => {
    const r = await runSlResShadow(db, {
      ...o(),
      d: DAYS[298]!,
      index: { asx: asxBars.slice(0, 50), gspc: [] },
    });
    expect(r).toMatchObject({ selected: 0, written: 0 });
    expect(await rows("SELECT 1 FROM run_record WHERE job = ?", [SL_RES_SHADOW_JOB])).toHaveLength(
      1,
    );
  });
});

describe("runOvernightGateNight (D-1882)", () => {
  const us = (d: string, c: number) => ({ d, closeMicro: micro(c) });
  it("stores the label and the move once, from the last US session before D", async () => {
    const gspc = [us("2031-02-03", 100), us("2031-02-04", 97), us("2031-02-05", 150)];
    const o = { market: MARKET, d: "2031-02-05", index: { asx: [], gspc }, now: NOW };
    const r = await runOvernightGateNight(db, o);
    expect(r).toEqual({ label: "delay", movePpm: -30_000, written: 1 });
    const stored = await rows("SELECT * FROM run_record WHERE job = 'overnight-gate'");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ concurrency_key: `overnight-gate:${MARKET}:2031-02-05` });
    expect(JSON.parse(String(stored[0]!.details_json))).toEqual({
      d: "2031-02-05",
      usD: "2031-02-04",
      movePpm: -30_000,
      label: "delay",
    });
    expect(await runOvernightGateNight(db, o)).toMatchObject({ label: "delay", written: 0 });
    expect(await rows("SELECT 1 FROM run_record WHERE job = 'overnight-gate'")).toHaveLength(1);
  });
  it("stores nothing without two US bars before D", async () => {
    const r = await runOvernightGateNight(db, {
      market: MARKET,
      d: "2031-03-05",
      index: { asx: [], gspc: [us("2031-03-04", 100)] },
      now: NOW,
    });
    expect(r).toEqual({ label: null, movePpm: null, written: 0 });
  });
});

describe("the steps beside the nightly picks", () => {
  it("run on the shortlist's bars, and a failing index read is reported without stopping the night", async () => {
    const { db: ndb, run: nrun } = await world();
    const specs = [
      { code: "ZZA2", tier: "U2" as const, base: 10_000_000n, step: 0n },
      { code: "ZZB1", tier: "U1" as const, base: 10_000_000n, step: 0n },
    ];
    for (const s of specs) await addBars(nrun, s, 0, 60);
    await addUniverse(nrun, D, specs);
    const ok = await runPicksNight(ndb, { market: MARKET, d: D, params, calendar: [], now: NOW });
    // no index history stored: SL.res has nothing to rank, the gate has no US move; the night itself is fine
    expect(ok.slResShadow).toEqual({ selected: 0, written: 0, trial: "pending 0" });
    expect(ok.overnightGate).toEqual({ label: null, movePpm: null, written: 0 });

    const broken = new Proxy(ndb, {
      get(t, k) {
        if (k === "execute") {
          return (q: { sql: string }) =>
            /index_bar/.test(q.sql) ? Promise.reject(new Error("boom")) : t.execute(q as never);
        }
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    }) as Client;
    const bad = await runPicksNight(broken, {
      market: MARKET,
      d: D,
      params,
      calendar: [],
      now: NOW,
    });
    expect(bad.slResShadow).toBe("failed");
    expect(bad.overnightGate).toBe("failed");
    expect(bad.published).toBe(ok.published);
    expect(bad.shortlist).toBe(ok.shortlist);
  });
});
