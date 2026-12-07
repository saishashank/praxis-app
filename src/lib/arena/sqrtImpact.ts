// D-1892: the square-root market-impact law (Almgren; Frazzini, Israel and Moskowitz), a pure function.
//   impact = k x sigma_daily x sqrt(notional / ADV)
// The model never prices a live order: it only judges strategies net of cost, in shadow. Money is bigint micro; the
// result is a plain number of basis points (a statistic, never a price).
import { type Micro } from "@/lib/money/micro";

/** k = 1 (Almgren's order of magnitude for liquid shares): pre-registered, never tuned after a result. */
export const SQRT_IMPACT_K = 1; // threshold-ok: D-1892 impact coefficient
/** The participation notional / ADV is capped here: an order larger than a whole day's value is not modelled further. */
export const SQRT_IMPACT_MAX_PARTICIPATION = 1; // threshold-ok: D-1892 participation cap, 100 % of the day
/** The impact is capped at 500 bps (5 %) so one stale ADV cannot swamp a statistic. */
export const SQRT_IMPACT_CAP_BPS = 500; // threshold-ok: D-1892 impact cap
const BPS_PER_PCT = 100; // threshold-ok: basis points in one percent
const SCALE = 1_000_000n; // threshold-ok: fixed-point scale of the bigint participation ratio

export type SqrtImpactInput = {
  readonly notionalMicro: Micro;
  /** 20-session average daily traded value, micro-dollars. */
  readonly advMicro: Micro;
  /** Daily return volatility in percent (2 = 2 % a day). */
  readonly dailyVolPct: number;
  readonly k?: number;
};

/**
 * Impact in basis points of the price for trading `notionalMicro` against `advMicro`. A zero notional gives 0. An ADV at
 * or below zero, or a negative or non-finite volatility, is unknown liquidity and gives the cap (the dearest case).
 */
export function sqrtImpactBps(i: SqrtImpactInput): number {
  const k = i.k ?? SQRT_IMPACT_K;
  if (i.notionalMicro <= 0n) return 0;
  if (i.advMicro <= 0n || !Number.isFinite(i.dailyVolPct) || i.dailyVolPct < 0) {
    return SQRT_IMPACT_CAP_BPS;
  }
  // participation as a fixed-point ratio first (bigint); only the final square root is a float
  const ratio = Number((i.notionalMicro * SCALE) / i.advMicro) / Number(SCALE); // money-float-ok: D-1892 participation statistic, never a price
  const part = Math.min(ratio, SQRT_IMPACT_MAX_PARTICIPATION); // money-float-ok: D-1892 statistic
  return Math.min(k * i.dailyVolPct * BPS_PER_PCT * Math.sqrt(part), SQRT_IMPACT_CAP_BPS); // money-float-ok: D-1892 impact in bps, a statistic
}
