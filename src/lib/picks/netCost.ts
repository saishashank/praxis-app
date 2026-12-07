// D-1892: the round-trip cost of a pick by liquidity tier, for net-of-cost judging (shadow only; nothing live reads it).
// Chen and Velikov: the average published anomaly nets about 8 bps a month after costs; ASIC (Sep 2026 quarter) quoted
// spread 11.9 bps for the top 200 against 19.0 bps for all. Pure; reuses the Cortex `costPerOrder` (fee plus the larger of
// the ARN-032 slippage and the tier half-spread floor, on each fill) and adds the square-root impact.
import type { CostProfile } from "@/lib/arena/costs";
import { sqrtImpactBps } from "@/lib/arena/sqrtImpact";
import { costPerOrder, type LiquidityTier } from "@/lib/cortex/economics/cost";
import type { Micro } from "@/lib/money/micro";

const PPM_PER_BPS = 100; // threshold-ok: parts per million in one basis point
/** Placeholder daily volatility by tier (percent), used when no per-code volatility is at hand; never tuned after a result. */
export const TIER_DAILY_VOL_PCT: Readonly<Record<LiquidityTier, number>> = {
  U1: 1.5, // threshold-ok: D-1892 U1 daily volatility placeholder
  U2: 2.5, // threshold-ok: D-1892 U2 daily volatility placeholder
  U3: 4, // threshold-ok: D-1892 U3 daily volatility placeholder
};

export type TierRoundTripInput = {
  readonly profile: CostProfile;
  readonly tier: LiquidityTier;
  readonly advMicro: Micro;
  /** The order size of one leg, micro-dollars. */
  readonly parcelMicro: Micro;
  /** Reference price per share, micro-dollars. */
  readonly priceMicro: Micro;
  /** Daily volatility, percent; default: the tier placeholder. */
  readonly dailyVolPct?: number;
};

/**
 * Round-trip cost in ppm of the parcel. `costPerOrder` already charges BOTH fills (buy and sell fee and slippage), so it
 * enters once; the square-root impact is paid on each of the two legs, so it enters twice.
 */
export function tierRoundTripPpm(i: TierRoundTripInput): number {
  const base = costPerOrder({
    profile: i.profile,
    notionalMicro: i.parcelMicro,
    priceMicro: i.priceMicro,
    tier: i.tier,
    advMicro: i.advMicro,
  }).ppm;
  const impactBps = sqrtImpactBps({
    notionalMicro: i.parcelMicro,
    advMicro: i.advMicro,
    dailyVolPct: i.dailyVolPct ?? TIER_DAILY_VOL_PCT[i.tier],
  });
  return base + Math.round(2 * impactBps * PPM_PER_BPS);
}
