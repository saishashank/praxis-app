// @vitest-environment node
// D-1892 (net-of-cost judging) and D-1893 (industry momentum): the pure rules and the nightly steps on a real migrated
// database. Synthetic data only; every step stores one run_record row, a rerun keeps the first.
import type { Client } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { costProfileOfMarket } from "@/lib/arena/costs";
import { SQRT_IMPACT_CAP_BPS, sqrtImpactBps } from "@/lib/arena/sqrtImpact";
import { costPerOrder } from "@/lib/cortex/economics/cost";
import { staticProfile } from "@/lib/market/staticProfile.mjs";
import { nthSessionAfter } from "@/lib/picks/generate";
import { runIndustryMomNight } from "@/lib/picks/industryMomNight";
import {
  CANDIDATES_PER_NIGHT,
  industryMomentum,
  industryOfCodes,
  sideOfPicks,
  stockReturnPpm,
  winnerCandidates,
  type CompositeRow,
} from "@/lib/picks/industryMomentum";
import { tierRoundTripPpm } from "@/lib/picks/netCost";
import {
  type CodeCost,
  loadCodeCosts,
  netRescore,
  runNetCostNight,
} from "@/lib/picks/netCostTrial";
import type { NightPick } from "@/lib/picks/nightPicks";
import { runPicksNight } from "@/lib/picks/nightly";
import type { DayBar } from "@/lib/picks/shortlist";
import type { LoadedBars } from "@/lib/picks/shortlistLoad";
import {
  barKey,
  runTrial,
  tradeReturn,
  TRIAL_SEED,
  type TrialBar,
  type TrialInput,
} from "@/lib/picks/unprovenTrial";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { cleanupTempDbs } from "../db/helpers";
import {
  MARKET,
  NOW,
  SESSIONS,
  addBars,
  addUniverse,
  params,
  sessionList,
  world,
  type Sql,
} from "./harness";

const profile = costProfileOfMarket(staticProfile(MARKET));
const A = (n: number): bigint => BigInt(Math.round(n * 1e6));

describe("sqrtImpactBps (D-1892)", () => {
  const i = (notional: number, adv: number, vol: number) =>
    sqrtImpactBps({ notionalMicro: A(notional), advMicro: A(adv), dailyVolPct: vol });

  it("is k x sigma x sqrt(notional / ADV): a whole day at 2 % volatility is 200 bps, a quarter of it 100", () => {
    expect(i(1000, 1000, 2)).toBeCloseTo(200, 6);
    expect(i(250, 1000, 2)).toBeCloseTo(100, 6);
    expect(
      sqrtImpactBps({ notionalMicro: A(250), advMicro: A(1000), dailyVolPct: 2, k: 2 }),
    ).toBeCloseTo(200, 6);
  });
  it("is capped: participation at 100 % and the impact at 500 bps", () => {
    expect(i(10_000, 1000, 2)).toBeCloseTo(200, 6); // participation capped at the whole day
    expect(i(1000, 1000, 9)).toBe(SQRT_IMPACT_CAP_BPS);
  });
  it("is 0 for a zero notional and the cap for unknown liquidity or volatility", () => {
    expect(i(0, 1000, 2)).toBe(0);
    expect(i(100, 0, 2)).toBe(SQRT_IMPACT_CAP_BPS);
    expect(i(100, 1000, Number.NaN)).toBe(SQRT_IMPACT_CAP_BPS);
    expect(i(100, 1000, -1)).toBe(SQRT_IMPACT_CAP_BPS);
  });
});

describe("tierRoundTripPpm (D-1892)", () => {
  const base = { profile, parcelMicro: A(1000), priceMicro: A(5) };
  it("is the Cortex round-trip cost (both fills, once) plus the impact on each of the two legs", () => {
    const adv = A(200_000);
    const cpo = costPerOrder({
      profile,
      notionalMicro: A(1000),
      priceMicro: A(5),
      tier: "U2",
      advMicro: adv,
    }).ppm;
    const impact = sqrtImpactBps({ notionalMicro: A(1000), advMicro: adv, dailyVolPct: 2.5 });
    expect(tierRoundTripPpm({ ...base, tier: "U2", advMicro: adv })).toBe(
      cpo + Math.round(2 * impact * 100),
    );
  });
  it("rises as liquidity falls and as the volatility rises", () => {
    const at = (tier: "U1" | "U2" | "U3", adv: number, vol?: number) =>
      tierRoundTripPpm({ ...base, tier, advMicro: A(adv), dailyVolPct: vol });
    expect(at("U2", 50_000)).toBeGreaterThan(at("U2", 5_000_000));
    expect(at("U3", 100_000)).toBeGreaterThan(at("U1", 100_000));
    expect(at("U2", 200_000, 4)).toBeGreaterThan(at("U2", 200_000, 1));
  });
});

// ---- the trial under another cost ----

const NIGHTS = SESSIONS.slice(0, 22);
const POOL = Array.from({ length: 12 }, (_, i) => `P${String(i).padStart(2, "0")}`);
const OPEN = 1_000_000n;
const poolR = (i: number, n: number): number => (((i * 7 + n * 3) % 11) - 5) / 100;

function trialInput(oursR: number, asOfD: string): TrialInput {
  const bars = new Map<string, TrialBar>();
  const put = (code: string, d: string, r: number) => {
    const first = nthSessionAfter(d, 1, []);
    const last = nthSessionAfter(d, 5, []);
    bars.set(barKey(code, first), { o: OPEN, c: OPEN });
    bars.set(barKey(code, last), {
      o: OPEN,
      c: BigInt(Math.round(Number(OPEN) * (1 + r + 0.005))),
    });
  };
  const picks: { d: string; code: string }[] = [];
  const pools = new Map<string, string[]>();
  for (const [n, d] of NIGHTS.entries()) {
    picks.push({ d, code: "OUR" });
    put("OUR", d, oursR);
    POOL.forEach((c, i) => put(c, d, poolR(i, n)));
    pools.set(d, POOL);
  }
  return { picks, bars, pools, calendar: [], asOfD };
}
const LATE = SESSIONS[60]!;

describe("the optional cost of runTrial / tradeReturn (D-1892)", () => {
  it("omitted, or the flat 0.5 % given explicitly, the result is byte-identical to the pre-registered rule", () => {
    const inp = trialInput(0.03, LATE);
    const plain = runTrial(inp);
    expect(runTrial(inp, TRIAL_SEED, undefined)).toEqual(plain);
    expect(runTrial(inp, TRIAL_SEED, () => 0.005)).toEqual(plain);
    expect(plain.state).toBe("decided");
    const d = NIGHTS[0]!;
    expect(tradeReturn("OUR", d, inp.bars, [], LATE)).toBe(
      tradeReturn("OUR", d, inp.bars, [], LATE, () => 0.005),
    );
  });
  it("a dearer cost lowers every return by the difference and passes the entry open to the cost", () => {
    const inp = trialInput(0.03, LATE);
    const d = NIGHTS[0]!;
    let seen: [string, string, bigint] | null = null;
    const r = tradeReturn("OUR", d, inp.bars, [], LATE, (c, n, o) => {
      seen = [c, n, o];
      return 0.015;
    });
    expect(r).toBeCloseTo(tradeReturn("OUR", d, inp.bars, [], LATE)! - 0.01, 10);
    expect(seen).toEqual(["OUR", d, OPEN]);
  });
});

describe("netRescore (D-1892)", () => {
  const costs = new Map<string, CodeCost>([
    ["OUR", { tier: "U2", advMicro: A(300_000) }],
    ...POOL.map((c): [string, CodeCost] => [c, { tier: "U1", advMicro: A(20_000_000) }]),
  ]);
  it("re-runs the same window with the tier cost; our mean falls by our extra cost and the verdict can change", () => {
    const inp = trialInput(0.02, LATE);
    const flat = runTrial(inp);
    const r = netRescore(inp, TRIAL_SEED, costs, profile);
    expect(flat.state).toBe("decided");
    expect(r.net.state).toBe("decided");
    if (flat.state !== "decided" || r.net.state !== "decided") return;
    expect(r.net.nights).toBe(flat.nights);
    expect(r.net.picks).toBe(flat.picks);
    expect(r.meanPickCostPpm!).toBeGreaterThan(0);
    // ours is the dear U2 name against cheap U1 pool names: the net mean is below the flat-cost mean by the extra cost
    expect(r.net.meanPpm).toBeCloseTo(flat.meanPpm - (r.meanPickCostPpm! - 5000), -1);
    expect(r.net.percentile).toBeLessThanOrEqual(flat.percentile);
    expect(r.priced).toBe(NIGHTS.length);
    expect(r.unpriced).toBe(0);
  });
  it("prices a code without a snapshot row as U3 at the ADV floor", () => {
    const r = netRescore(trialInput(0.02, LATE), TRIAL_SEED, new Map(), profile);
    expect(r.unpriced).toBe(NIGHTS.length);
    expect(r.meanPickCostPpm!).toBeGreaterThan(5000);
  });
});

// ---- the nightly steps on a database ----

describe("runNetCostNight (D-1892)", () => {
  let db: Client;
  let run: Sql;
  beforeAll(async () => {
    ({ db, run } = await world());
  });
  afterAll(cleanupTempDbs);
  const rows = async (sql: string, args: (string | number)[] = []) =>
    (await db.execute({ sql, args })).rows.map((r) => ({ ...r }));
  const AS_OF = SESSIONS[60]!;
  const o = { market: MARKET, d: AS_OF, calendar: [], now: NOW };

  it("waits while neither trial has a stored verdict, and writes nothing", async () => {
    expect(await runNetCostNight(db, o)).toEqual({
      unproven: "waiting",
      slRes: "waiting",
      written: 0,
    });
    expect(await rows("SELECT 1 FROM run_record WHERE job = 'net-cost-trial'")).toHaveLength(0);
  });

  it("re-runs a decided sl-res trial with tier costs, stores the net verdict beside the original once", async () => {
    // 22 stored SL.res nights, one pick each, the pool of 12; the original verdict stored as decided
    const mk = (code: string, d: string, r: number) => {
      const first = nthSessionAfter(d, 1, []);
      const last = nthSessionAfter(d, 5, []);
      return [
        run(
          `INSERT OR IGNORE INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
           VALUES (?, ?, ?, 1, 1, 1, 1, 1000000, 'test', ?, ?)`,
          [MARKET, code, first, `${first}T07:00:00.000Z`, `${first}T07:00:00.000Z`],
        ),
        run(
          `INSERT OR IGNORE INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
           VALUES (?, ?, ?, 1, ?, 1, ?, 1000000, 'test', ?, ?)`,
          [
            MARKET,
            code,
            last,
            1 + r + 0.005,
            1 + r + 0.005,
            `${last}T07:00:00.000Z`,
            `${last}T07:00:00.000Z`,
          ],
        ),
      ];
    };
    for (const [n, d] of NIGHTS.entries()) {
      await Promise.all([...mk("OUR", d, 0.02), ...POOL.flatMap((c, i) => mk(c, d, poolR(i, n)))]);
      await recordSuccessOnce(db, {
        job: "sl-res-shadow",
        market: MARKET,
        concurrencyKey: `sl-res-shadow:${MARKET}:${d}`,
        scheduledFor: d,
        now: NOW,
        itemsProcessed: 1,
        details: { version: "SL.res.v1", d, codes: ["OUR"], v1: [], pool: POOL },
      });
    }
    await addUniverse(run, AS_OF, [
      { code: "OUR", tier: "U2", base: 1n, step: 0n },
      ...POOL.map((code) => ({ code, tier: "U1" as const, base: 1n, step: 0n })),
    ]);
    const original = {
      state: "decided",
      verdict: "PASS",
      nights: 20,
      picks: 20,
      meanPpm: 15_000,
      percentile: 95,
      decidedD: "x",
    };
    await recordSuccessOnce(db, {
      job: "sl-res-trial",
      market: MARKET,
      concurrencyKey: `sl-res-trial:${MARKET}`,
      scheduledFor: AS_OF,
      now: NOW,
      itemsProcessed: 20,
      details: { result: original, v1: null, sequential: null },
    });

    const r = await runNetCostNight(db, o);
    expect(r.unproven).toBe("waiting");
    expect(["PASS", "FAIL"]).toContain(r.slRes);
    expect(r.written).toBe(1);
    const stored = await rows("SELECT * FROM run_record WHERE job = 'net-cost-trial'");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      concurrency_key: `net-cost-trial:${MARKET}:sl-res`,
      status: "success",
    });
    const v = JSON.parse(String(stored[0]!.details_json)) as {
      original: typeof original;
      net: { state: string; meanPpm: number };
      priced: number;
    };
    expect(v.original).toEqual(original); // the original verdict is carried beside, never replaced
    expect(v.net.state).toBe("decided");
    expect(v.net.meanPpm).toBeLessThan(0.02 * 1e6); // the net mean is below the gross return
    expect(v.priced).toBe(NIGHTS.length);
    // the original run_record row is untouched
    expect(
      await rows("SELECT details_json FROM run_record WHERE job = 'sl-res-trial'"),
    ).toHaveLength(1);
    // a rerun keeps the first row
    expect(await runNetCostNight(db, o)).toEqual({
      unproven: "waiting",
      slRes: "done",
      written: 0,
    });
    expect(await rows("SELECT 1 FROM run_record WHERE job = 'net-cost-trial'")).toHaveLength(1);
  });

  it("loadCodeCosts reads the latest snapshot on or before the night, in chunks", async () => {
    const m = await loadCodeCosts(db, {
      market: MARKET,
      asOfD: AS_OF,
      codes: ["OUR", ...POOL, "NONE"],
    });
    expect(m.get("OUR")).toEqual({ tier: "U2", advMicro: 1_000_000n * 1_000_000n });
    expect(m.has("NONE")).toBe(false);
    expect(
      await loadCodeCosts(db, { market: MARKET, asOfD: SESSIONS[0]!, codes: ["OUR"] }),
    ).toEqual(new Map());
  });
});

// ---- industry momentum ----

const DAYS = sessionList(80);
const INDUSTRIES = ["Banks", "Mining", "Energy", "Health", "Retail", "Tech", "Utilities", "Telco"];
/** `daily` ppm per industry per session; the last session of the window can be overridden. */
function composite(
  daily: Record<string, number>,
  sessions = 25,
  lastOverride: Record<string, number> = {},
): CompositeRow[] {
  const days = DAYS.slice(0, sessions);
  return days.flatMap((d, i) =>
    Object.entries(daily).map(([industry, retPpm]) => ({
      d,
      industry,
      retPpm:
        i === sessions - 1 && lastOverride[industry] !== undefined
          ? lastOverride[industry]!
          : retPpm,
    })),
  );
}
const steady = Object.fromEntries(INDUSTRIES.map((n, i) => [n, (i - 3) * 1000]));

describe("industryMomentum (D-1893)", () => {
  it("ranks by the compounded return of the 21 sessions before the latest, winners top 3, losers bottom 3", () => {
    const m = industryMomentum(composite(steady))!;
    expect(m.ranks[0]).toMatchObject({ industry: "Telco", rank: 1 });
    expect(m.ranks[0]!.retPpm).toBe(Math.round((1.004 ** 21 - 1) * 1e6));
    expect(m.winners).toEqual(["Telco", "Utilities", "Tech"]);
    expect(m.losers).toEqual(["Banks", "Mining", "Energy"]); // worst first
    expect(m.from).toBe(DAYS[3]); // 25 sessions: the window is 21 sessions, then the skipped one
    expect(m.to).toBe(DAYS[23]);
    expect(m.skipped).toBe(DAYS[24]);
  });
  it("skips the latest session: a huge move on it changes nothing", () => {
    const base = industryMomentum(composite(steady))!;
    const jump = industryMomentum(composite(steady, 25, { Banks: 900_000 }))!;
    expect(jump.ranks).toEqual(base.ranks);
    expect(jump.winners).toEqual(base.winners);
  });
  it("needs 22 sessions, and an industry needs the whole window", () => {
    expect(industryMomentum(composite(steady, 21))).toBeNull();
    expect(industryMomentum(composite(steady, 22))).not.toBeNull();
    const rows = composite(steady).filter((r) => !(r.industry === "Banks" && r.d === DAYS[10]));
    expect(industryMomentum(rows)!.ranks.map((r) => r.industry)).not.toContain("Banks");
    expect(industryMomentum([])).toBeNull();
  });
  it("with fewer than 6 industries each side is half of them, rounded down", () => {
    const m = industryMomentum(composite({ A: 3000, B: 2000, C: 1000, D: -1000, E: -2000 }))!;
    expect(m.winners).toEqual(["A", "B"]);
    expect(m.losers).toEqual(["E", "D"]);
  });
  it("breaks equal returns by industry name", () => {
    const m = industryMomentum(composite({ B: 1000, A: 1000, C: 0 }))!;
    expect(m.ranks.map((r) => r.industry)).toEqual(["A", "B", "C"]);
  });
});

describe("industry map and picks (D-1893)", () => {
  it("takes the latest classification on or before the night (point in time)", () => {
    const map = industryOfCodes(
      [
        { code: "AAA", industry: "Banks", asOf: "2030-01-01" },
        { code: "AAA", industry: "Mining", asOf: "2030-02-01" },
        { code: "AAA", industry: "Energy", asOf: "2030-06-01" },
        { code: "BBB", industry: "Tech", asOf: "2030-07-01" },
      ],
      "2030-03-01",
    );
    expect(map.get("AAA")).toBe("Mining");
    expect(map.has("BBB")).toBe(false);
  });
  it("labels each pick winner, loser, middle or unknown, one entry per code", () => {
    const map = new Map([
      ["W", "Telco"],
      ["L", "Banks"],
      ["M", "Retail"],
    ]);
    const out = sideOfPicks(["M", "W", "L", "X", "W"], map, {
      winners: ["Telco"],
      losers: ["Banks"],
    });
    expect(out).toEqual([
      { code: "L", industry: "Banks", side: "loser" },
      { code: "M", industry: "Retail", side: "middle" },
      { code: "W", industry: "Telco", side: "winner" },
      { code: "X", industry: null, side: "unknown" },
    ]);
  });
});

const dayBars = (n: number, growth: number, endD: string): DayBar[] => {
  const start = DAYS.indexOf(endD) - (n - 1);
  return Array.from({ length: n }, (_, i) => {
    const c = BigInt(Math.round(10_000_000 * (1 + growth * (i / (n - 1)))));
    return {
      d: DAYS[start + i]!,
      openMicro: c,
      highMicro: c,
      lowMicro: c,
      closeMicro: c,
      volume: 1_000_000,
    };
  });
};

describe("winnerCandidates (D-1893)", () => {
  const D0 = DAYS[69]!;
  it("stockReturnPpm is the 63-session return and null with too few bars or a stale last bar", () => {
    const b = dayBars(70, 0.7, D0);
    expect(stockReturnPpm(b, D0)).toBe(
      Math.round((Number(b[69]!.closeMicro) / Number(b[6]!.closeMicro) - 1) * 1e6),
    );
    expect(stockReturnPpm(b.slice(-60), D0)).toBeNull();
    expect(stockReturnPpm(b, DAYS[70]!)).toBeNull();
  });
  it("takes the top 5 U1/U2 codes by 63-session return among the winner industries only", () => {
    const codes = Array.from({ length: 9 }, (_, i) => `W${i}`);
    const bars = new Map<string, readonly DayBar[]>(
      codes.map((c, i) => [c, dayBars(70, 0.1 + i * 0.1, D0)]),
    );
    bars.set("LOSER", dayBars(70, 5, D0));
    bars.set("U3W", dayBars(70, 6, D0));
    bars.set("NOIND", dayBars(70, 7, D0));
    const industryOf = new Map(codes.map((c) => [c, "Telco"]));
    industryOf.set("LOSER", "Banks");
    industryOf.set("U3W", "Telco");
    const tierOf = new Map<string, "U1" | "U2" | "U3">([["U3W", "U3"]]);
    const out = winnerCandidates([...bars.keys()], bars, tierOf, industryOf, ["Telco"], D0);
    expect(out.map((c) => c.code)).toEqual(["W8", "W7", "W6", "W5", "W4"]);
    expect(out).toHaveLength(CANDIDATES_PER_NIGHT);
    expect(out[0]).toMatchObject({ industry: "Telco" });
  });
});

describe("runIndustryMomNight on a database (D-1893)", () => {
  let db: Client;
  let run: Sql;
  beforeAll(async () => {
    ({ db, run } = await world());
  });
  afterAll(cleanupTempDbs);
  const rows = async (sql: string, args: (string | number)[] = []) =>
    (await db.execute({ sql, args })).rows.map((r) => ({ ...r }));
  const D0 = SESSIONS[69]!;
  const codes = ["WIN1", "WIN2", "LOS1", "MID1"];
  const industryOfCode: Record<string, string> = {
    WIN1: "Telco",
    WIN2: "Telco",
    LOS1: "Banks",
    MID1: "Retail",
  };
  const loaded: LoadedBars = {
    codes,
    left: new Set(),
    tierOf: new Map(codes.map((c) => [c, "U2" as const])),
    bars: new Map(
      codes.map((c, i) => [
        c,
        Array.from({ length: 70 }, (_, k) => {
          const close = BigInt(
            Math.round(10_000_000 * (1 + (i === 0 ? 0.5 : i === 1 ? 0.2 : 0) * (k / 69))),
          );
          return {
            d: SESSIONS[k]!,
            openMicro: close,
            highMicro: close,
            lowMicro: close,
            closeMicro: close,
            volume: 1_000_000,
          };
        }),
      ]),
    ),
  };
  const picks: NightPick[] = ["WIN1", "LOS1", "ZZZ9"].map((code, i) => ({
    profile: "balanced",
    rank: i + 1,
    code,
    family: "F1",
    ruleVersion: "F1.v1",
    referenceMicro: 10_000_000n,
  }));
  const o = () => ({ market: MARKET, d: D0, loaded, picks, now: NOW, calendar: [] });

  it("stores nothing while the composite history is short", async () => {
    const r = await runIndustryMomNight(db, o());
    expect(r).toEqual({
      ranked: 0,
      winners: 0,
      picksInWinners: 0,
      picksInLosers: 0,
      written: 0,
      trial: "pending 0",
    });
    expect(await rows("SELECT 1 FROM run_record WHERE job = 'industry-mom'")).toHaveLength(0);
  });

  it("stores the night once: ranks, winners and losers, picks by side, candidates and the pool", async () => {
    const inds = { ...steady, Telco: 9000, Banks: -9000, Retail: 0 };
    const days = SESSIONS.slice(45, 70); // 25 sessions ending at D0
    for (const d of days) {
      for (const [industry, ret] of Object.entries(inds)) {
        await run(
          `INSERT INTO sector_composite_daily (market, d, industry, ret_ppm, n_members, map_as_of, created_at)
           VALUES (?, ?, ?, ?, 5, ?, ?)`,
          [MARKET, d, industry, ret, d, NOW],
        );
      }
    }
    for (const [code, industry] of Object.entries(industryOfCode)) {
      await run(
        `INSERT INTO instrument_class (market, code, industry, source, as_of, loaded_at) VALUES (?, ?, ?, 'test', ?, ?)`,
        [MARKET, code, industry, SESSIONS[0]!, NOW],
      );
    }
    const r = await runIndustryMomNight(db, o());
    expect(r).toMatchObject({
      ranked: 8,
      winners: 3,
      picksInWinners: 1,
      picksInLosers: 1,
      written: 1,
    });
    const stored = await rows("SELECT * FROM run_record WHERE job = 'industry-mom'");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      concurrency_key: `industry-mom:${MARKET}:${D0}`,
      items_processed: 2,
    });
    const v = JSON.parse(String(stored[0]!.details_json)) as {
      winners: string[];
      losers: string[];
      picks: { code: string; side: string }[];
      candidates: { code: string }[];
      pool: string[];
    };
    expect(v.winners[0]).toBe("Telco");
    expect(v.losers[0]).toBe("Banks"); // worst first
    expect(v.picks).toEqual([
      { code: "LOS1", industry: "Banks", side: "loser" },
      { code: "WIN1", industry: "Telco", side: "winner" },
      { code: "ZZZ9", industry: null, side: "unknown" },
    ]);
    expect(v.candidates.map((c) => c.code)).toEqual(["WIN1", "WIN2"]);
    expect(v.pool).toEqual(codes);
    // a rerun keeps the first row
    expect(await runIndustryMomNight(db, o())).toMatchObject({ ranked: 8, written: 0 });
    expect(await rows("SELECT 1 FROM run_record WHERE job = 'industry-mom'")).toHaveLength(1);
  });
});

describe("the steps beside the nightly picks (D-1892, D-1893)", () => {
  it("run in the night, report their lines and write no verdict before a trial is decided", async () => {
    const { db: ndb, run: nrun } = await world();
    const specs = [
      { code: "ZZA2", tier: "U2" as const, base: 10_000_000n, step: 0n },
      { code: "ZZB1", tier: "U1" as const, base: 10_000_000n, step: 0n },
    ];
    for (const s of specs) await addBars(nrun, s, 0, 60);
    const D = SESSIONS[59]!;
    await addUniverse(nrun, D, specs);
    const res = await runPicksNight(ndb, { market: MARKET, d: D, params, calendar: [], now: NOW });
    expect(res.netCost).toEqual({ unproven: "waiting", slRes: "waiting", written: 0 });
    expect(res.industryMom).not.toBe("failed");
    if (res.industryMom !== null) expect(res.industryMom).toMatchObject({ ranked: 0, written: 0 });
  });
});
