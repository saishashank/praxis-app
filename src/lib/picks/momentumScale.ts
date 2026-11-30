// D-1866: momentum crash filter (Daniel and Moskowitz 2016: momentum crashes after market falls; scaling
// it down in a falling market roughly doubles its Sharpe ratio). The trend and breakout strategies (the
// nightly shortlist SL.v1 and family F1) take half the usual size while the market regime is RISK-OFF.
// Pure and exact: the scale is a rational. A missing or unknown regime never blocks anything: the scale
// is 1 and the caller records that the regime was missing.
import { makeRational, ratFromInt, type Rational } from "@/lib/money/rational";

/** The regime label (regime_daily.state, ../agents/regime.ts) that halves momentum picks. */
export const RISK_OFF_LABEL = "RISK-OFF";
const SHORTLIST_RULE_PREFIX = "SL"; // threshold-ok: D-920 rule versions of the shortlist start with SL
const MOMENTUM_FAMILY = "F1"; // threshold-ok: the breakout / momentum family

/** What a RISK-OFF night does to a momentum pick's size: one half. */
export const RISK_OFF_SCALE: Rational = makeRational(1n, 2n);
const FULL: Rational = ratFromInt(1n);

/** The size scale for a regime label: RISK-OFF is 1/2, every other label, unknown or missing is 1. */
export function momentumScale(regimeLabel: string | null | undefined): Rational {
  return regimeLabel === RISK_OFF_LABEL ? RISK_OFF_SCALE : FULL;
}

/** True for the picks the filter applies to: rule version starting "SL", or family F1. */
export function isMomentumPick(family: string, ruleVersion: string): boolean {
  return ruleVersion.startsWith(SHORTLIST_RULE_PREFIX) || family === MOMENTUM_FAMILY;
}

/** The based-on line of a halved pick. */
export const RISK_OFF_BASED_ON =
  "Market is risk-off: half the usual size for trend and breakout picks.";

/** One stored regime row (date, state). */
export type RegimeRow = { readonly d: string; readonly state: string };

/**
 * The label of the latest row dated on or before `d` (`strictlyBefore`: dated before `d`), or null when
 * none. `rows` are sorted by date, oldest first. A row dated after `d` is never used (no look-ahead).
 */
export function regimeAsOf(
  rows: readonly RegimeRow[],
  d: string,
  strictlyBefore = false,
): string | null {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const r = rows[mid]!.d;
    if (strictlyBefore ? r < d : r <= d) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? null : rows[lo - 1]!.state;
}
