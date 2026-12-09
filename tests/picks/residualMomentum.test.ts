// @vitest-environment node
// D-1877: SL.res (residual momentum) and the replay volatility scale, on synthetic series only.
import { describe, expect, it } from "vitest";
import {
  RES_MIN_PAIRS,
  indexCloseMap,
  olsBeta,
  residualMeasure,
  residualMeasureOf,
} from "@/lib/picks/residualMomentum";
import { shortlistResidualKit, type DayBar, type ShortlistCode } from "@/lib/picks/shortlist";
import { dailyVol60, volScaledBudget } from "@/lib/picks/volSizing";
import { mulberry32 } from "@/lib/picks/unprovenTrial";
import { sessionList } from "./harness";

const M = 1_000_000n;
const N = 300;
const DAYS = sessionList(N);
const micro = (x: number): bigint => BigInt(Math.round(x * 1e6));

/** Market returns: a steady drift with noise (seeded). */
function marketReturns(seed: number): number[] {
  const rand = mulberry32(seed);
  return DAYS.map((_, i) => (i === 0 ? 0 : 0.0015 + (rand() - 0.5) * 0.01));
}
const levels = (rs: number[], start = 100): number[] => {
  const out: number[] = [];
  let v = start;
  for (const r of rs) {
    v *= 1 + r;
    out.push(v);
  }
  return out;
};
const indexBars = (rs: number[]) =>
  levels(rs, 1000).map((c, i) => ({ d: DAYS[i]!, closeMicro: micro(c) }));

/** A code's bars from its daily returns; a 2.5 % daily range gives a stop 2 x ATR (about 5 %) away. */
function barsOf(rs: number[]): DayBar[] {
  const closes = levels(rs);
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

/** r = beta x market + noise + a drift in the last 63 sessions. */
function stock(mkt: number[], beta: number, recentDrift: number, seed: number): number[] {
  const rand = mulberry32(seed);
  return mkt.map((m, i) =>
    i === 0 ? 0 : beta * m + (rand() - 0.5) * 0.008 + (i >= N - 63 ? recentDrift : 0),
  );
}

describe("olsBeta (D-1877)", () => {
  it("recovers the slope and intercept of a synthetic series", () => {
    const rand = mulberry32(7);
    const x = Array.from({ length: 400 }, () => (rand() - 0.5) * 0.02);
    const y = x.map((v) => 0.001 + 1.5 * v + (rand() - 0.5) * 0.002);
    const fit = olsBeta(y, x)!;
    expect(fit.beta).toBeCloseTo(1.5, 1);
    expect(fit.alpha).toBeCloseTo(0.001, 3);
  });
  it("is null without variance or with fewer than two pairs", () => {
    expect(olsBeta([1, 2, 3], [1, 1, 1])).toBeNull();
    expect(olsBeta([1], [1])).toBeNull();
  });
});

describe("residualMeasure (D-1877)", () => {
  const mkt = marketReturns(11);
  const idx = indexCloseMap(indexBars(mkt));
  const i = N - 1;

  it("a beta-2 stock rising only with the market has a near-zero residual; an idiosyncratic riser a large one", () => {
    const highBeta = residualMeasure(barsOf(stock(mkt, 2, 0, 1)), i, idx)!;
    const riser = residualMeasure(barsOf(stock(mkt, 1, 0.0025, 2)), i, idx)!;
    expect(Math.abs(highBeta.rise)).toBeLessThan(0.05);
    expect(riser.rise).toBeGreaterThan(0.12);
    expect(riser.score).toBeGreaterThan(0);
  });

  it("skips a code with fewer than 200 paired returns", () => {
    const bars = barsOf(stock(mkt, 1, 0, 3));
    expect(RES_MIN_PAIRS).toBe(200);
    expect(residualMeasure(bars, 150, idx)).toBeNull(); // 150 returns only
    // the index misses most dates: too few pairs
    const sparse = new Map([...idx].filter((_, k) => k % 2 === 0));
    expect(residualMeasure(bars, i, sparse)).toBeNull();
  });

  it("uses nothing after the decision day (no look-ahead)", () => {
    const rs = stock(mkt, 1, 0.002, 4);
    const full = barsOf(rs);
    const at = 250;
    const a = residualMeasure(full, at, idx)!;
    const cut = residualMeasure(full.slice(0, at + 1), at, idx)!;
    // the same bars with the future rewritten and the future index closes removed
    const changed = barsOf(rs.map((r, k) => (k > at ? r + 0.05 : r)));
    const early = new Map([...idx].filter(([d]) => d <= DAYS[at]!));
    expect(cut).toEqual(a);
    expect(residualMeasure(changed, at, early)).toEqual(a);
  });
});

describe("SL.res selection and rank (D-1877)", () => {
  const mkt = marketReturns(21);
  const idx = indexCloseMap(indexBars(mkt));
  const codes: ShortlistCode[] = [
    { code: "RISE1", tier: "U2", bars: barsOf(stock(mkt, 1, 0.0028, 31)) },
    { code: "RISE2", tier: "U1", bars: barsOf(stock(mkt, 1, 0.0016, 32)) },
    { code: "BETA2", tier: "U1", bars: barsOf(stock(mkt, 2, 0, 33)) },
    ...Array.from({ length: 7 }, (_, k) => ({
      code: `FLAT${k}`,
      tier: "U2" as const,
      bars: barsOf(stock(mkt, 1, 0, 40 + k)),
    })),
  ];
  const d = DAYS[N - 1]!;
  const kit = shortlistResidualKit(codes);

  it("keeps the idiosyncratic risers, best score first, and drops a code that only follows the market", () => {
    const picks = kit.select(d, 5, residualMeasureOf(idx));
    expect(picks.map((p) => p.code)).toEqual(["RISE1", "RISE2"]);
    expect(picks.every((p) => p.rise >= 0.05)).toBe(true);
    expect(picks[0]!.score).toBeGreaterThan(picks[1]!.score);
    // the stop is the SL.v1 stop: 2 x ATR below the close, between 3 % and 10 % away
    const p = picks[0]!;
    const dist = Number(p.closeMicro - p.stopMicro) / Number(p.closeMicro);
    expect(dist).toBeGreaterThan(0.03);
    expect(dist).toBeLessThan(0.1);
  });

  it("is deterministic and honours take", () => {
    const a = kit.select(d, 5, residualMeasureOf(idx));
    expect(kit.select(d, 5, residualMeasureOf(idx))).toEqual(a);
    expect(kit.select(d, 1, residualMeasureOf(idx)).map((x) => x.code)).toEqual(["RISE1"]);
  });

  it("selects nothing when no code has a measure (no index history)", () => {
    expect(kit.select(d, 5, residualMeasureOf(new Map()))).toEqual([]);
    expect(kit.select("1999-01-01", 5, residualMeasureOf(idx))).toEqual([]);
  });
});

describe("volScaledBudget (D-1877)", () => {
  const annual = (a: number) => a / Math.sqrt(252); // the daily sigma of an annual volatility
  it("is capped at the full budget at or below 25 % annual volatility", () => {
    expect(volScaledBudget(250n * M, annual(0.1))).toBe(250n * M);
    expect(volScaledBudget(250n * M, annual(0.25))).toBeLessThanOrEqual(250n * M);
    expect(volScaledBudget(250n * M, annual(0.25))).toBeGreaterThan(249n * M);
  });
  it("scales by 0.25 / volatility above it", () => {
    const half = volScaledBudget(1000n * M, annual(0.5));
    expect(half).toBeLessThanOrEqual(500n * M);
    expect(half).toBeGreaterThan(499n * M);
    const quarter = volScaledBudget(1000n * M, annual(1));
    expect(quarter).toBeLessThanOrEqual(250n * M);
    expect(quarter).toBeGreaterThan(249n * M);
  });
  it("gives the full budget for a missing, zero or non-finite sigma", () => {
    for (const s of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(volScaledBudget(7n * M, s)).toBe(7n * M);
  });
  it("dailyVol60 needs 60 returns and measures their standard deviation", () => {
    const closes = Array.from({ length: 70 }, (_, k) => (k % 2 === 0 ? 10n * M : 10_300_000n));
    expect(dailyVol60(closes, 59)).toBeNull();
    const sigma = dailyVol60(closes, 65)!;
    expect(sigma).toBeGreaterThan(0.028);
    expect(sigma).toBeLessThan(0.032);
    expect(
      dailyVol60(
        Array.from({ length: 70 }, () => 10n * M),
        65,
      ),
    ).toBe(0);
  });
});
