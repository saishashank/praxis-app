// D-1912 report-only cost lines: the AU P6 round trip by tier and parcel. The arithmetic is that of `tierRoundTripPpm`
// (src/lib/picks/netCost.ts): the Cortex `costPerOrder` (fee plus the larger of slippage and the tier half-spread floor on
// both fills) plus the square-root impact on each of the two legs. It is restated here, outside src/lib/research, because
// the research boundary and the picks isolation test forbid importing the picks folder from research, runner or script code;
// tests/research/in/cli.test.ts pins this function to `tierRoundTripPpm` so the two cannot drift. Nothing reads it for a decision.
import { COST_PROFILES } from "../../../src/lib/arena/costs";
import { sqrtImpactBps } from "../../../src/lib/arena/sqrtImpact";
import { costPerOrder, type LiquidityTier } from "../../../src/lib/cortex/economics/cost";
import { AU_TIERS } from "../../../src/lib/market/seed/au/tickTable.mjs";

const REFERENCE_PRICE_MICRO = 5_000_000n; // reference share price A$5 for the tick floor
const AUD_MICRO = 1_000_000n;
const PPM = 1_000_000;
const PPM_PER_BPS = 100;
/** Placeholder daily volatility by tier in percent (the values of TIER_DAILY_VOL_PCT in picks/netCost.ts). */
const DAILY_VOL_PCT: Readonly<Record<LiquidityTier, number>> = { U1: 1.5, U2: 2.5, U3: 4 };

/** Round trip in ppm of the parcel for a tier at the tier's ADV floor. */
export function auP6RoundTripPpm(parcelAud: number, tier: "U1" | "U2"): number {
  const advMicro = tier === "U1" ? AU_TIERS.u1.advMicro : AU_TIERS.u2.advMicro;
  const parcelMicro = BigInt(parcelAud) * AUD_MICRO;
  const base = costPerOrder({
    profile: COST_PROFILES.P6,
    notionalMicro: parcelMicro,
    priceMicro: REFERENCE_PRICE_MICRO,
    tier,
    advMicro,
  }).ppm;
  const impactBps = sqrtImpactBps({
    notionalMicro: parcelMicro,
    advMicro,
    dailyVolPct: DAILY_VOL_PCT[tier],
  });
  return base + Math.round(2 * impactBps * PPM_PER_BPS);
}

/** Round trip as a fraction of the parcel. */
export function auP6RoundTrip(parcelAud: number, tier: "U1" | "U2"): number {
  return auP6RoundTripPpm(parcelAud, tier) / PPM;
}
