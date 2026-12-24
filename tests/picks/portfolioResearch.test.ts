// @vitest-environment node
// D-1877 volatility sizing and D-1882 overnight gate in simulatePortfolio: replay-only options, default unchanged.
import { describe, expect, it } from "vitest";
import { getCostProfile } from "@/lib/arena/costs";
import { makeRational } from "@/lib/money/rational";
import { STRATEGY_NAMES_DEFAULT } from "@/lib/config/keys";
import {
  simulatePortfolio,
  type DatedBar,
  type PortfolioInput,
  type PortfolioParams,
  type PortfolioPick,
  type ProfileParams,
} from "@/lib/picks/portfolio";
import { strategyNames } from "@/lib/picks/portfolioWords";
import { adjustedCloses, dailyVol60, volScaledBudget } from "@/lib/picks/volSizing";
import { sessionList } from "./harness";

const M = 1_000_000n;
const DAYS = sessionList(70);
const BUY = 65; // index of the buy session; the pick is published on the session before
const NAMES = strategyNames(
  Object.fromEntries(Object.entries(STRATEGY_NAMES_DEFAULT).map(([k, v]) => [k, v.name])),
);
const PROFILE: ProfileParams = {
  holdings: 4,
  riskPpm: 1_000_000,
  stockCapPpm: 300_000,
  smallStockCapPpm: 200_000,
  allocation: { shrinkN: 20, volTilt: 1, weakCash: 0 },
  bandPpm: 100_000,
  minHoldSessions: 0,
};
const P: PortfolioParams = {
  seedMicro: 1_000n * M,
  minParcelMicro: 100n * M,
  strategyCapPpm: 400_000,
  costMaxPpm: 50_000,
  weakAverageSessions: 3,
  weakQuietSessions: 2,
  shortlistAverageSessions: 3,
  costProfile: getCostProfile("P6"),
  profile: PROFILE,
  names: NAMES,
};
const m = (x: number) => BigInt(Math.round(x * 1e6));
function bars(closes: number[]): DatedBar[] {
  return closes.map((c, i) => ({
    d: DAYS[i]!,
    openMicro: m(c),
    highMicro: m(c),
    lowMicro: m(c),
    closeMicro: m(c),
  }));
}
const choppy = bars(DAYS.map((_, i) => (i % 2 === 0 ? 10 : 10.3))); // about 3 % a day
const calm = bars(DAYS.map(() => 10));
const pick = (o: Partial<PortfolioPick> = {}): PortfolioPick => ({
  pubD: DAYS[BUY - 1]!,
  rank: 1,
  code: "ZZA",
  strategy: "SL",
  tier: "U1",
  referenceMicro: 10n * M,
  entryD: DAYS[BUY]!,
  entryMicro: 10n * M,
  stopMicro: 9n * M,
  aimMicro: 50n * M,
  timeFrameSessions: 20,
  ...o,
});
const OFF = [{ d: DAYS[BUY - 1]!, state: "RISK-OFF" }];
const run = (
  b: DatedBar[],
  x: Partial<PortfolioInput> = {},
  k: Partial<PortfolioPick> = {},
  p: PortfolioParams = P,
) =>
  simulatePortfolio(
    {
      picks: [pick(k)],
      finished: [],
      bars: new Map([["ZZA", b]]),
      signalDays: new Map(),
      closeSignals: new Map(),
      advMicro: new Map(),
      asOfD: DAYS[69]!,
      ...x,
    },
    p,
  );
const qty = (r: ReturnType<typeof run>) =>
  r.trades.filter((t) => t.side === "buy").map((t) => t.qty);

describe("sizing volScaled (D-1877)", () => {
  const sigma = dailyVol60(
    choppy.map((b) => b.closeMicro),
    BUY - 1,
  )!;
  const expected = volScaledBudget(250n * M, sigma) / (10n * M);

  it("default and an explicit default are the same result", () => {
    const base = run(choppy);
    expect(qty(base)).toEqual([25n]);
    expect(run(choppy, { sizing: "default" })).toEqual(base);
    expect(run(choppy, { sizing: undefined, overnightGate: false })).toEqual(base);
  });

  it("scales an SL buy by its own 60-session volatility", () => {
    expect(sigma).toBeGreaterThan(0.025);
    expect(expected).toBeLessThan(25n);
    expect(qty(run(choppy, { sizing: "volScaled" }))).toEqual([expected]);
  });

  it("a calm stock keeps the full budget (the cap at 1); other strategies are unchanged", () => {
    expect(qty(run(calm, { sizing: "volScaled" }))).toEqual([25n]);
    expect(qty(run(choppy, { sizing: "volScaled" }, { strategy: "F2" }))).toEqual([25n]);
  });

  it("applies to F1 as well, and replaces the RISK-OFF halving instead of stacking on it", () => {
    expect(qty(run(choppy, { sizing: "volScaled" }, { strategy: "F1" }))).toEqual([expected]);
    expect(qty(run(calm, { regimeRows: OFF }))).toEqual([12n]); // the halving as before
    expect(qty(run(calm, { regimeRows: OFF, sizing: "volScaled" }))).toEqual([25n]); // not halved
    expect(qty(run(choppy, { regimeRows: OFF, sizing: "volScaled" }))).toEqual([expected]);
  });

  it("reads the adjusted basis: a planted consolidation is no fake jump (D-1916)", () => {
    // 1-for-10 on session 40: the stored bars are raw, A$1 before and A$10 from the ex-date
    const raw = bars(DAYS.map((_, i) => (i < 40 ? 1 : 10)));
    const ratio = { num: 1n, den: 10n };
    const actions = new Map([["ZZA", [{ exD: DAYS[40]!, ratio }]]]);
    const unadjusted = qty(run(raw, { sizing: "volScaled" }));
    expect(unadjusted[0]!).toBeLessThan(25n);
    expect(qty(run(raw, { sizing: "volScaled", actions }))).toEqual([25n]);
    expect(adjustedCloses(raw, actions.get("ZZA"), DAYS[BUY]!)).toEqual(
      calm.map((b) => b.closeMicro),
    );
    // a re-base after session d is not known on d
    expect(adjustedCloses(raw, actions.get("ZZA"), DAYS[39]!)[0]).toBe(1n * M);
  });

  it("never goes below the D-1875 smallest buy", () => {
    // A$200 minimum: the scaled budget (about A$130) is under it, so the floor (20 shares) is bought
    const r = run(choppy, { sizing: "volScaled" }, {}, { ...P, minParcelMicro: 200n * M });
    expect(qty(r)).toEqual([20n]);
    // the full budget itself under the minimum: still skipped as small
    const small = run(choppy, { sizing: "volScaled" }, {}, { ...P, minParcelMicro: 300n * M });
    expect(qty(small)).toEqual([]);
    expect(small.skipped.map((x) => x.reason)).toContain("small");
  });

  it("with fewer than 60 sessions of history before the buy the budget is the full one", () => {
    expect(qty(run(choppy.slice(40), { sizing: "volScaled" }))).toEqual([25n]);
  });
});

describe("overnightGate (D-1882)", () => {
  const delay = new Map([[DAYS[BUY]!, "delay" as const]]);
  it("is off by default: labels alone change nothing", () => {
    const base = run(calm);
    expect(run(calm, { overnightLabels: delay })).toEqual(base);
    expect(run(calm, { overnightGate: false, overnightLabels: delay })).toEqual(base);
  });
  it("makes no buy on a delay session and records the skip", () => {
    const r = run(calm, { overnightGate: true, overnightLabels: delay });
    expect(qty(r)).toEqual([]);
    expect(r.skipped).toEqual([{ pubD: DAYS[BUY - 1], rank: 1, code: "ZZA", reason: "overnight" }]);
  });
  it("buys on a none or favourable session, on a different date, or with no labels", () => {
    for (const label of ["none", "favourable"] as const) {
      const labels = new Map([[DAYS[BUY]!, label]]);
      expect(qty(run(calm, { overnightGate: true, overnightLabels: labels }))).toEqual([25n]);
    }
    const other = new Map([[DAYS[BUY + 1]!, "delay" as const]]);
    expect(qty(run(calm, { overnightGate: true, overnightLabels: other }))).toEqual([25n]);
    expect(qty(run(calm, { overnightGate: true }))).toEqual([25n]);
  });
});

describe("crashGate (D-1888)", () => {
  const scales = (n: bigint, dd: bigint) => new Map([[DAYS[BUY]!, makeRational(n, dd)]]);
  it("is off by default: scales alone change nothing", () => {
    const base = run(calm);
    expect(run(calm, { crashScales: scales(1n, 4n) })).toEqual(base);
    expect(run(calm, { crashGate: false, crashScales: scales(1n, 4n) })).toEqual(base);
  });
  it("scales an SL or F1 buy by the session scale (half; a quarter is held up to the smallest buy of 10 shares), other strategies stay full", () => {
    expect(qty(run(calm, { crashGate: true, crashScales: scales(1n, 2n) }))).toEqual([12n]);
    expect(qty(run(calm, { crashGate: true, crashScales: scales(1n, 4n) }))).toEqual([10n]);
    expect(
      qty(run(calm, { crashGate: true, crashScales: scales(1n, 4n) }, { strategy: "F1" })),
    ).toEqual([10n]);
    expect(
      qty(run(calm, { crashGate: true, crashScales: scales(1n, 4n) }, { strategy: "F2" })),
    ).toEqual([25n]);
  });
  it("replaces the RISK-OFF halving, and a session without a scale is full size", () => {
    expect(qty(run(calm, { regimeRows: OFF }))).toEqual([12n]);
    expect(qty(run(calm, { regimeRows: OFF, crashGate: true }))).toEqual([25n]);
    const other = new Map([[DAYS[BUY + 1]!, makeRational(1n, 4n)]]);
    expect(qty(run(calm, { crashGate: true, crashScales: other }))).toEqual([25n]);
  });
  it("never goes below the D-1875 smallest buy", () => {
    const r = run(
      calm,
      { crashGate: true, crashScales: scales(1n, 4n) },
      {},
      { ...P, minParcelMicro: 200n * M },
    );
    expect(qty(r)).toEqual([20n]);
  });
});
