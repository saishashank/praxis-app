// @vitest-environment node
// D-1921: the harm alarm on planted series: a losing list fires it, the random fives are its build check, a zero edge
// rarely trips it, and nothing is stored before the lock date. Synthetic data only.
import type { Client } from "@libsql/client";
import { afterAll, describe, expect, it } from "vitest";
import { setConfig } from "@/lib/config/store";
import { nthSessionAfter } from "@/lib/picks/generate";
import {
  harmBarKey,
  harmCostFn,
  harmGate,
  harmKey,
  harmVerdict,
  harmY,
  HARM_H,
  HARM_JOB,
  randomFive,
  readHarmVerdict,
  runHarmAlarm,
  runHarmNight,
  type HarmBar,
  type StoredHarmNight,
} from "@/lib/picks/harmAlarm";
import { eProcess } from "@/lib/picks/sl52hTrial";
import { readLatches } from "@/lib/proof/latch";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { cleanupTempDbs } from "../db/helpers";
import { MARKET, NOW, sessionList, world } from "./harness";

afterAll(cleanupTempDbs);

const S = sessionList(1000);
const O = 1_000_000n;
const PICKS = ["A1", "A2", "A3", "A4", "A5"];
const OTHERS = Array.from({ length: 30 }, (_, i) => `B${i}`);
const night = (d: string): StoredHarmNight => ({
  version: "t",
  d,
  picks: PICKS.map((code) => ({ code, buyMaxMicro: "1010000" })),
  survivors: [...PICKS, ...OTHERS].map((code) => ({ code, buyMaxMicro: "1010000" })),
});
const dates = S.slice(0, 900);
const bars = (pickRet: number, otherRet: (i: number) => number): Map<string, HarmBar> => {
  const m = new Map<string, HarmBar>();
  const close = (r: number): HarmBar => ({ o: O, c: BigInt(Math.round(1e6 * (1 + r))) });
  for (const d of S) {
    for (const code of PICKS) m.set(harmBarKey(code, d), close(pickRet));
    OTHERS.forEach((code, i) => m.set(harmBarKey(code, d), close(otherRet(i))));
  }
  return m;
};
const input = (pickRet: number, otherRet: (i: number) => number) => ({
  nightDates: dates,
  nights: new Map(dates.map((d) => [d, night(d)])),
  bars: bars(pickRet, otherRet),
  basis: (_c: string, _d: string, x: bigint) => x,
  calendar: [],
  asOfD: S.at(-1)!,
  costOf: () => 0,
});
const flat = (r: number) => () => r;

describe("the harm process", () => {
  it("clips to +/- 10 percent", () => {
    expect([harmY(0.5), harmY(-0.5), harmY(0.05)]).toEqual([1, -1, 0.5]);
  });

  it("fires on a losing list and never on a winning or equal one", () => {
    const lost = runHarmAlarm(input(-0.05, flat(0.02)));
    expect(lost.result).toMatchObject({ state: "decided", verdict: "HARM" });
    if (lost.result.state === "decided") expect(lost.result.H).toBeGreaterThanOrEqual(HARM_H);
    expect(lost.report.placeboFired).toBeLessThanOrEqual(1);
    expect(runHarmAlarm(input(0.05, flat(0))).result.state).toBe("watching");
    expect(runHarmAlarm(input(0, flat(0))).report.H).toBe(1);
  });

  it("leaves out a pick not bought at its limit; an empty side counts 0", () => {
    const inp = input(-0.05, flat(0.02));
    for (const d of S) for (const c of PICKS) inp.bars.set(harmBarKey(c, d), { o: 2n * O, c: O });
    expect(runHarmAlarm(inp).report.blockMeanX).toBe(0);
  });

  it("is not moved by doubled costs when both sides pay the same", () => {
    const r = runHarmAlarm({ ...input(-0.05, flat(0.02)), costOf: () => 0.01 });
    expect(r.report.stressH).toBeCloseTo(r.report.H, 6);
  });

  it("is void when the random fives fire too", () => {
    // one huge winner lifts the survivors' mean: nearly every random five (without it) loses against it
    const r = runHarmAlarm(input(-0.5, (i) => (i < 29 ? -0.1 : 20)));
    expect(r.report.placeboFired).toBeGreaterThan(1);
    expect(r.result).toMatchObject({ verdict: "VOID" });
  });

  it("draws the same five for the same night and seed", () => {
    const n = night("2030-02-01");
    expect(randomFive(n, 3)).toEqual(randomFive(n, 3));
    expect(randomFive(n, 3)).not.toEqual(randomFive(n, 4));
    expect(randomFive(n, 3)).toHaveLength(5);
  });

  it("rarely trips on a zero edge (at most about 1 in 20)", () => {
    let seed = 7;
    const uni = (): number => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };
    const normal = (): number => Math.sqrt(-2 * Math.log(uni())) * Math.cos(2 * Math.PI * uni());
    let fired = 0;
    const paths = 600;
    for (let p = 0; p < paths; p += 1) {
      const ys = Array.from({ length: 40 }, () => -harmY(0.045 * normal()));
      if (eProcess(ys).some((h) => h >= HARM_H)) fired += 1;
    }
    expect(fired / paths).toBeLessThanOrEqual(0.05);
  });

  it("prices a company without a snapshot row at the dearest tier", () => {
    const cost = harmCostFn(new Map());
    expect(cost("ZZ", 10_000_000n)).toBeGreaterThan(0);
    expect(cost("ZZ", 0n)).toBeGreaterThan(0);
  });
});

describe("store", () => {
  const seed = async (db: Client, d: string) => {
    await recordSuccessOnce(db, {
      job: HARM_JOB,
      market: MARKET,
      concurrencyKey: harmKey(MARKET, d),
      scheduledFor: d,
      now: NOW,
      itemsProcessed: 5,
      details: night(d),
    });
  };

  it("stores nothing before the lock date", async () => {
    const { db } = await world();
    const loaded = { codes: [], bars: new Map(), left: new Set<string>() };
    for (const lockD of [null, "2035-01-01"]) {
      const r = await runHarmNight(db, {
        market: MARKET,
        d: S[5]!,
        loaded,
        now: NOW,
        calendar: [],
        lockD,
      });
      expect(r.state).toBe("not_started");
    }
    const n = await db.execute("SELECT COUNT(*) AS n FROM run_record");
    expect(Number(n.rows[0]!.n)).toBe(0);
  });

  it("stores a HARM once, sets the latch and hides parcels only with the key on", async () => {
    const { db } = await world();
    const blockNights = S.filter((_, i) => i % 20 === 0).slice(0, 30);
    const statements: { sql: string; args: (string | number)[] }[] = [];
    for (const d of blockNights) {
      await seed(db, d);
      for (const at of [nthSessionAfter(d, 1, []), nthSessionAfter(d, 20, [])]) {
        for (const code of [...PICKS, ...OTHERS]) {
          statements.push({
            sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
                  VALUES (?, ?, ?, 1, 1.1, 0.8, ?, 1000, 'test', ?, ?)`,
            args: [MARKET, code, at, PICKS.includes(code) ? 0.9 : 1.02, NOW, NOW],
          });
        }
      }
    }
    await db.batch(statements, "write");
    const q = { market: MARKET, asOfD: S.at(-1)!, calendar: [], now: NOW };
    const v = await harmVerdict(db, q);
    expect(v).toMatchObject({ state: "decided", verdict: "HARM" });
    expect(await readHarmVerdict(db, MARKET)).toEqual(v);
    expect(await harmVerdict(db, q)).toEqual(v);
    expect((await readLatches(db, MARKET)).has("harm-alarm")).toBe(true);
    await setConfig(db, {
      key: "picks_harm_alarm_gate",
      value: 0,
      userId: null,
      reason: "test",
      now: NOW,
    });
    expect(await harmGate(db, MARKET)).toEqual({ hidden: false, text: null });
    await setConfig(db, {
      key: "picks_harm_alarm_gate",
      value: 1,
      userId: null,
      reason: "test",
      now: NOW,
    });
    const gate = await harmGate(db, MARKET);
    expect(gate.hidden).toBe(true);
    expect(gate.text).toContain(blockNights[0]!);
    expect(gate.text).toContain("not advice to sell");
  }, 120_000);
});
