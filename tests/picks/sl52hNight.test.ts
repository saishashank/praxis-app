// @vitest-environment node
// D-1908: the nightly SL.52h shadow on a real migrated database: SL.v1's filters and cut, the A-D1-02 rank, one row per
// night, and a night with no bars (or a failing trial read) never throws.
import type { Client } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { highProximityOf } from "@/lib/cortex/angles/d1";
import {
  measure52h,
  runSl52hShadow,
  SL_52H_SHADOW_JOB,
  SL_52H_VERSION,
  type StoredSl52h,
} from "@/lib/picks/sl52hNight";
import { shortlistReplayKit, type DayBar } from "@/lib/picks/shortlist";
import { prepareCodes, type LoadedBars } from "@/lib/picks/shortlistLoad";
import { cleanupTempDbs } from "../db/helpers";
import { MARKET, NOW, sessionList, world } from "./harness";

const DAYS = sessionList(300);
const LAST = DAYS[299]!;
const micro = (x: number): bigint => BigInt(Math.round(x * 1e6));

/** A flat path with a small wiggle, then a climb over the last 63 sessions to `up`, then `tail` (a last-days move). */
function path(up: number, tail: number): DayBar[] {
  const closes = DAYS.map((_, i) => {
    const wiggle = i % 2 === 1 ? 1.002 : 0.998;
    const climb = i >= 300 - 63 ? 1 + (up * (i - (300 - 63))) / 63 : 1;
    const drop = i >= 297 ? 1 + (tail * (i - 296)) / 3 : 1;
    return 100 * climb * drop * wiggle;
  });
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

// STEADY climbs 50 % then slips 2 % (higher rise / volatility, proximity < 1); HIGH climbs 20 % and ends on its high.
const names = ["STEADY", "HIGH", "LEFT", ...Array.from({ length: 7 }, (_, k) => `FLAT${k}`)];
const loaded: LoadedBars = {
  codes: names,
  left: new Set(["LEFT"]),
  tierOf: new Map(names.map((c) => [c, "U2"] as const)),
  bars: new Map(
    names.map((c) => [
      c,
      c === "STEADY"
        ? path(0.5, -0.02)
        : c === "HIGH"
          ? path(0.2, 0)
          : c === "LEFT"
            ? path(0.5, 0)
            : path(0, 0),
    ]),
  ),
};

let db: Client;
beforeAll(async () => {
  ({ db } = await world());
});
afterAll(cleanupTempDbs);
const rows = async (sql: string, args: (string | number)[] = []) =>
  (await db.execute({ sql, args })).rows.map((r) => ({ ...r }));
const o = (extra: Record<string, unknown> = {}) => ({
  market: MARKET,
  d: LAST,
  loaded,
  now: NOW,
  calendar: [] as [],
  ...extra,
});

describe("measure52h (D-1908)", () => {
  it("rise is SL.v1's own 63-session rise and the score is A-D1-02's value", () => {
    const bars = path(0.2, 0);
    const m = measure52h("HIGH", bars, 299)!;
    expect(m.rise).toBeCloseTo(
      Number(bars[299]!.closeMicro) / Number(bars[299 - 63]!.closeMicro) - 1,
      12,
    );
    expect(m.score).toBe(
      highProximityOf(
        bars.map((b) => b.closeMicro),
        250,
        0,
      ),
    );
    expect(m.score).toBe(1);
    expect(measure52h("X", bars, 62)).toBeNull(); // too young for a 63-session rise
    // a code with fewer than 250 bars keeps its filter place and ranks last (score 0)
    expect(measure52h("X", bars.slice(100), 199)!.score).toBe(0);
  });
});

describe("runSl52hShadow (D-1908)", () => {
  it("ranks by 52-week-high proximity inside SL.v1's filters, and stores the night once", async () => {
    const r = await runSl52hShadow(db, o());
    expect(r).toEqual({ selected: 2, written: 1, trial: "pending 0" });
    const stored = await rows("SELECT * FROM run_record WHERE job = ?", [SL_52H_SHADOW_JOB]);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      concurrency_key: `${SL_52H_SHADOW_JOB}:${MARKET}:${LAST}`,
      status: "success",
      items_processed: 2,
    });
    const v = JSON.parse(String(stored[0]!.details_json)) as StoredSl52h;
    expect(v.version).toBe(SL_52H_VERSION);
    expect(v.d).toBe(LAST);
    // SL.v1 puts the steadier, stronger STEADY first; SL.52h puts the code on its high first
    expect(v.v1).toEqual(["STEADY", "HIGH"]);
    expect(v.codes).toEqual(["HIGH", "STEADY"]);
    expect(v.pool).toContain("FLAT0");
    expect(v.pool).not.toContain("LEFT"); // left out for a price break
    // a rerun keeps the first row
    expect(await runSl52hShadow(db, o())).toMatchObject({ selected: 2, written: 0 });
    expect(await rows("SELECT 1 FROM run_record WHERE job = ?", [SL_52H_SHADOW_JOB])).toHaveLength(
      1,
    );
  });

  it("every code it picks is in SL.v1's passing set (same universe, trend filters, stop and cut)", () => {
    const codes = names.filter((c) => c !== "LEFT");
    const { input } = prepareCodes({
      codes,
      bars: loaded.bars,
      tierOf: new Map(codes.map((c) => [c, "U2" as const])),
    });
    // the passing set before the top-five cut: SL.v1 with a take far above the number of codes
    const passing = new Set(
      shortlistReplayKit(input)
        .select(LAST, 1000)
        .map((x) => x.s.code),
    );
    expect(passing.size).toBeGreaterThan(0);
    for (const c of ["HIGH", "STEADY"]) expect(passing.has(c)).toBe(true);
    for (const c of ["FLAT0", "FLAT1"]) expect(passing.has(c)).toBe(false); // below the +5 % rise
  });

  it("stores nothing and does not throw on a night with no bars", async () => {
    const empty: LoadedBars = { codes: [], bars: new Map(), left: new Set() };
    const r = await runSl52hShadow(db, o({ d: DAYS[290]!, loaded: empty }));
    expect(r).toEqual({ selected: 0, written: 0, trial: "pending 0" });
    // bars exist but none on the night's own date
    const r2 = await runSl52hShadow(db, o({ d: "2040-01-02" }));
    expect(r2).toMatchObject({ selected: 0, written: 0 });
    expect(
      await rows("SELECT 1 FROM run_record WHERE job = ? AND scheduled_for <> ?", [
        SL_52H_SHADOW_JOB,
        LAST,
      ]),
    ).toHaveLength(0);
  });

  it("a failing trial read is reported as error and leaves the stored night alone", async () => {
    const broken = new Proxy(db, {
      get(t, k) {
        if (k === "execute") {
          return (q: { sql: string }) =>
            /scheduled_for >/.test(q.sql)
              ? Promise.reject(new Error("boom"))
              : t.execute(q as never);
        }
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    }) as Client;
    const r = await runSl52hShadow(broken, o());
    expect(r).toMatchObject({ selected: 2, written: 0, trial: "error" });
  });
});
