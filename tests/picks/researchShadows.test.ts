// @vitest-environment node
// D-1888..D-1891: the pure rules of the round-3 nightly shadows and their steps on a real migrated database: one
// run_record row per night, reruns keep the first row, the night itself still runs with the new steps.
import type { Client } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { crashGateScale, crashState, indexReturnPpm } from "@/lib/picks/crashGate";
import { runCrashGateNight, type StoredCrashGate } from "@/lib/picks/crashGateNight";
import { loadNightPicks, loadPriorPicks, type NightPick } from "@/lib/picks/nightPicks";
import { runPicksNight } from "@/lib/picks/nightly";
import { flagRaises, raiseKind } from "@/lib/picks/raiseFlag";
import { runRaiseFlagNight, type StoredRaiseFlag } from "@/lib/picks/raiseFlagNight";
import { daysToCover, medianOf, weightedMeanPpm, zScore } from "@/lib/picks/shortMarket";
import { runShortMarketNight, type StoredShortMarket } from "@/lib/picks/shortMarketNight";
import { bandList, churn, turnoverEstimate } from "@/lib/picks/turnover";
import { runTurnoverNight, type StoredTurnover } from "@/lib/picks/turnoverNight";
import { cleanupTempDbs } from "../db/helpers";
import { D, MARKET, NOW, SESSIONS, addBars, addUniverse, params, world, type Sql } from "./harness";

const pk = (code: string, rule: string, family = "F1", rank = 1): NightPick => ({
  profile: "balanced",
  rank,
  code,
  family,
  ruleVersion: rule,
  referenceMicro: 10_000_000n,
});

describe("crashGate (D-1888)", () => {
  it("is 1 normally, 1/2 at volatility percentile >= 90, 1/4 in the bear-market rebound", () => {
    const sc = (volPct: number | null, fall5Ppm: number | null, ret63Ppm: number | null) => {
      const r = crashGateScale({ volPct, fall5Ppm, ret63Ppm });
      return `${r.num}/${r.den}`;
    };
    expect(sc(50, -10_000, -50_000)).toBe("1/1");
    expect(sc(89.9, -10_000, -50_000)).toBe("1/1");
    expect(sc(null, -10_000, -50_000)).toBe("1/1");
    expect(sc(90, 20_000, -50_000)).toBe("1/2"); // still falling
    expect(sc(95, -10_000, 30_000)).toBe("1/2"); // bull market
    expect(sc(90, -10_000, -50_000)).toBe("1/4"); // panic: bear 63 sessions, 5-session rebound
    expect(sc(90, null, -50_000)).toBe("1/2");
    expect(crashState({ volPct: 92, fall5Ppm: -1, ret63Ppm: -1 })).toBe("panic");
  });
  it("indexReturnPpm uses the bar `sessions` before the last bar on or before d", () => {
    const bars = Array.from({ length: 70 }, (_, i) => ({
      d: `2030-01-${String(i + 1).padStart(3, "0")}`,
      closeMicro: BigInt(100_000_000 + i * 1_000_000),
    }));
    expect(indexReturnPpm(bars.slice(0, 63), bars[62]!.d)).toBeNull();
    expect(indexReturnPpm(bars, bars[69]!.d, 63)).toBe(Math.round((169 / 106 - 1) * 1e6));
  });
});

describe("turnover (D-1889)", () => {
  it("churn is the share of new names", () => {
    expect(churn(["A", "B", "C", "D"], ["A", "B"])).toBe(0.5);
    expect(churn([], ["A"])).toBeNull();
    expect(churn(["A", "A"], [])).toBe(1);
  });
  it("the band keeps held names within rank 2N and fills with the best new names", () => {
    const ranked = ["N1", "N2", "H1", "N3", "N4", "N5", "H2", "N6", "N7", "H3"];
    // n = 3: the band is rank <= 6; H1 (rank 3) is kept, H2 (rank 7) and H3 are not
    expect(bandList(ranked, ["H1", "H2", "H3"], 3)).toEqual(["H1", "N1", "N2"]);
    expect(bandList(ranked, [], 3)).toEqual(["N1", "N2", "H1"]);
    expect(bandList(ranked, ["MISSING"], 2)).toEqual(["N1", "N2"]);
    expect(bandList(ranked, ["N1", "N2", "H1", "N3"], 2)).toHaveLength(2);
  });
  it("turnoverEstimate scales the mean churn", () => {
    expect(turnoverEstimate(null)).toBeNull();
    expect(turnoverEstimate(0.1)).toEqual({ monthly: 0.1 * 21, annual: 0.1 * 252 });
  });
});

describe("raise flag (D-1890)", () => {
  it("classifies the kinds and flags one entry per company, newest first", () => {
    expect(raiseKind(null, "Completion of Placement")).toBe("placement");
    expect(raiseKind(null, "Share Purchase Plan Offer Booklet")).toBe("spp");
    expect(raiseKind(null, "Pro rata entitlement offer")).toBe("entitlement");
    expect(raiseKind("Proposed issue of securities", "Appendix 3B")).toBe("capital_raising");
    expect(raiseKind(null, "Quarterly activities report")).toBeNull();
    const hits = flagRaises([
      { code: "AAA", type: null, title: "Placement", publishedAt: "2030-03-01T00:00:00Z" },
      { code: "AAA", type: null, title: "SPP", publishedAt: "2030-03-03T00:00:00Z" },
      { code: "BBB", type: null, title: "Annual report", publishedAt: "2030-03-03T00:00:00Z" },
    ]);
    expect(hits).toEqual([{ code: "AAA", kind: "spp", publishedAt: "2030-03-03T00:00:00Z" }]);
  });
});

describe("short market (D-1891)", () => {
  it("median, weighted mean, z-score and days to cover", () => {
    expect(medianOf([3, 1, 2])).toBe(2);
    expect(medianOf([1, 2, 3, 4])).toBe(2.5);
    expect(medianOf([])).toBeNull();
    expect(
      weightedMeanPpm([
        { code: "A", shortPpm: 10_000, mcapEst: 3 },
        { code: "B", shortPpm: 50_000, mcapEst: 1 },
        { code: "C", shortPpm: 90_000, mcapEst: null },
      ]),
    ).toBe(20_000);
    expect(zScore(5, [1, 2])).toBeNull(); // too few observations
    expect(zScore(5, [5, 5, 5, 5])).toBeNull(); // no spread
    const z = zScore(10, [4, 6, 5, 5, 4, 6]);
    expect(z).not.toBeNull();
    expect(z!).toBeGreaterThan(1);
    expect(daysToCover({ shortPpm: 50_000, mcapEst: 1e9, closeAud: 10, advShares: 500_000 })).toBe(
      10,
    );
    expect(daysToCover({ shortPpm: 50_000, mcapEst: null, closeAud: 10, advShares: 5 })).toBeNull();
  });
});

describe("the steps on a database", () => {
  let db: Client;
  let run: Sql;
  beforeAll(async () => {
    ({ db, run } = await world());
  });
  afterAll(cleanupTempDbs);
  const rows = async (sql: string, args: (string | number)[] = []) =>
    (await db.execute({ sql, args })).rows.map((r) => ({ ...r }));
  const details = async <T>(job: string): Promise<T> =>
    JSON.parse(
      String(
        (await rows("SELECT details_json FROM run_record WHERE job = ?", [job]))[0]!.details_json,
      ),
    ) as T;

  it("crash gate: stores scale, inputs and the momentum picks once", async () => {
    await run(
      `INSERT INTO regime_daily (market, d, version, close_micro, vol_pct, fall5_ppm, raw_state, state)
       VALUES (?, ?, 1, 1, 95, -5000, 'RISK-OFF', 'RISK-OFF')`,
      [MARKET, D],
    );
    const down = SESSIONS.slice(0, 64).map((d, i) => ({
      d,
      closeMicro: BigInt(200 - i) * 1_000_000n,
    }));
    const o = {
      market: MARKET,
      d: SESSIONS[63]!,
      index: { asx: down, gspc: [] },
      picks: [pk("AAA", "F1.v1"), pk("BBB", "SL.v1", "F2"), pk("CCC", "F3.v1", "F3")],
      regime: "RISK-OFF",
      now: NOW,
    };
    // the regime row is dated D (SESSIONS[59]); the night SESSIONS[63] is within the ten-day staleness window
    const r = await runCrashGateNight(db, o);
    expect(r).toEqual({ state: "panic", scale: "1/4", momentumPicks: 2, written: 1 });
    const v = await details<StoredCrashGate>("crash-gate");
    expect(v).toMatchObject({
      volPct: 95,
      fall5Ppm: -5000,
      riskOffScale: "1/2",
      gateScaled: 2,
      riskOffScaled: 2,
    });
    expect(v.momentum.map((m) => m.code)).toEqual(["AAA", "BBB"]);
    expect(await runCrashGateNight(db, o)).toMatchObject({ written: 0, scale: "1/4" });
    expect(await rows("SELECT 1 FROM run_record WHERE job = 'crash-gate'")).toHaveLength(1);
  });

  it("turnover: churn against the prior night, rolling mean from earlier rows, the band list", async () => {
    const prior = { d: SESSIONS[58]!, picks: [pk("AAA", "F1.v1"), pk("BBB", "F1.v1", "F1", 2)] };
    const o = {
      market: MARKET,
      d: D,
      picks: [pk("AAA", "F1.v1"), pk("CCC", "F1.v1", "F1", 2)],
      prior,
      loaded: null,
      now: NOW,
    };
    const r = await runTurnoverNight(db, o);
    expect(r).toEqual({ rules: 1, worstRolling20: 0.5, written: 1 });
    const v = await details<StoredTurnover>("turnover-band");
    expect(v.rules["F1.v1"]).toMatchObject({
      churn: 0.5,
      rolling20: 0.5,
      monthlyOneSided: 10.5,
      widerRanking: false,
    });
    expect(await runTurnoverNight(db, o)).toMatchObject({ written: 0 });
    // the next night uses this night's row for the rolling mean
    const r2 = await runTurnoverNight(db, {
      ...o,
      d: SESSIONS[60]!,
      picks: [pk("DDD", "F1.v1"), pk("EEE", "F1.v1", "F1", 2)],
      prior: { d: D, picks: o.picks },
    });
    expect(r2.worstRolling20).toBe(0.75); // (1 + 0.5) / 2
  });

  it("raise flag: flags a pick company with a raising in the last 5 sessions only", async () => {
    const ann = (code: string, d: string, title: string, id: string) =>
      run(
        `INSERT INTO announcement (market, code, ann_id, published_at, ingested_at, type, price_sensitive, title, source)
         VALUES (?, ?, ?, ?, ?, NULL, 0, ?, 'test')`,
        [MARKET, code, id, `${d}T01:00:00.000Z`, `${d}T02:00:00.000Z`, title],
      );
    await ann("AAA", SESSIONS[57]!, "Placement to raise $5m", "a1");
    await ann("BBB", SESSIONS[40]!, "Placement to raise $5m", "a2"); // too old
    await ann("CCC", SESSIONS[58]!, "Quarterly report", "a3");
    const r = await runRaiseFlagNight(db, {
      market: MARKET,
      d: D,
      codes: ["AAA", "BBB", "CCC"],
      calendar: [],
      now: NOW,
    });
    expect(r).toEqual({ checked: 3, flagged: 1, written: 1 });
    const v = await details<StoredRaiseFlag>("raise-flag");
    expect(v.flagged.map((f) => [f.code, f.kind])).toEqual([["AAA", "placement"]]);
    expect(
      await runRaiseFlagNight(db, { market: MARKET, d: D, codes: [], calendar: [], now: NOW }),
    ).toMatchObject({ written: 0, flagged: 1 });
  });

  it("short market: figures from the latest published observation of the U1 universe, estimate days to cover", async () => {
    await addUniverse(run, D, [
      { code: "SA", tier: "U1", base: 0n, step: 0n },
      { code: "SB", tier: "U1", base: 0n, step: 0n },
      { code: "SC", tier: "U2", base: 0n, step: 0n },
    ]);
    const si = (code: string, asOf: string, ppm: number, pub: string) =>
      run(
        `INSERT INTO short_interest (market, code, as_of, short_ppm, published_at, ingested_at, source)
         VALUES (?, ?, ?, ?, ?, ?, 'test')`,
        [MARKET, code, asOf, ppm, pub, pub],
      );
    await si("SA", SESSIONS[50]!, 10_000, `${SESSIONS[52]!}T01:00:00.000Z`);
    await si("SA", SESSIONS[58]!, 20_000, `${SESSIONS[59]!}T01:00:00.000Z`);
    await si("SB", SESSIONS[58]!, 40_000, `${SESSIONS[59]!}T01:00:00.000Z`);
    await si("SC", SESSIONS[58]!, 90_000, `${SESSIONS[59]!}T01:00:00.000Z`); // U2: not in the market figure
    await si("SA", SESSIONS[59]!, 99_000, "2031-01-01T00:00:00.000Z"); // published after the night: never read
    const o = { market: MARKET, d: D, picks: [pk("SA", "F1.v1")], loaded: null, now: NOW };
    const r = await runShortMarketNight(db, o);
    expect(r).toEqual({ asOf: SESSIONS[58], medianPpm: 30_000, zMedian: null, written: 1 });
    const v = await details<StoredShortMarket>("short-market");
    expect(v).toMatchObject({ n: 2, medianPpm: 30_000, weightedMeanPpm: 30_000 });
    // no loaded bars: the volume is unknown, so no days to cover (null, never a guess)
    expect(v.daysToCover).toEqual([
      { code: "SA", shortPpm: 20_000, daysToCover: null, estimate: true },
    ]);
    expect(await runShortMarketNight(db, o)).toMatchObject({ written: 0 });
  });

  it("the night runs with the new steps and the pick reads see the night's picks", async () => {
    const { db: ndb, run: nrun } = await world();
    const specs = [{ code: "ZZA2", tier: "U2" as const, base: 10_000_000n, step: 0n }];
    for (const s of specs) await addBars(nrun, s, 0, 60);
    await addUniverse(nrun, D, specs);
    const night = await runPicksNight(ndb, {
      market: MARKET,
      d: D,
      params,
      calendar: [],
      now: NOW,
    });
    const tonight = await loadNightPicks(ndb, { market: MARKET, d: D });
    expect(tonight.length).toBe(night.published);
    expect(await loadPriorPicks(ndb, { market: MARKET, d: D })).toBeNull();
    for (const k of ["crashGate", "raiseFlag", "shortMarket", "turnoverBand"] as const) {
      expect(night[k]).not.toBe("failed");
      expect(night[k]).not.toBeUndefined();
    }
  });
});
