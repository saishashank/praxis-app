// D-1888: the momentum crash gate (SHADOW ONLY: nothing live reads it). Daniel and Moskowitz (2016) show momentum
// crashes in a "panic state": the market has fallen over the past months, volatility is high and the market
// rebounds. FAJ 2020 (conditional volatility targeting) finds that acting only at the extremes helps, while plain
// volatility targeting raised drawdown in Australia. The rule, exact and fixed:
//   - normal                                            -> scale 1
//   - market volatility percentile >= 90                -> scale 1/2 ("high-vol")
//   - volatility percentile >= 90 AND the ASX 200 63-session return is negative AND its 5-session return is
//     positive (a bear-market rebound)                  -> scale 1/4 ("panic")
// Missing inputs never gate (scale 1). Pure; used by the nightly shadow (./crashGateNight.ts) and the replay option.
import { makeRational, ratFromInt, type Rational } from "@/lib/money/rational";
import type { UsBar } from "./overnightGate";

export const CRASH_GATE_JOB = "crash-gate";
export const CRASH_VOL_PCT = 90; // threshold-ok: D-1888 market volatility percentile (regime_daily.vol_pct) from which the gate acts
export const CRASH_RETURN_SESSIONS = 63; // threshold-ok: D-1888 sessions of the bear-state return (about three months, the regime ledger window)
const PPM = 1_000_000; // threshold-ok: parts per million

export type CrashState = "normal" | "high-vol" | "panic";
export type CrashInput = {
  /** regime_daily.vol_pct of the latest row (0 to 100), null when unknown. */
  readonly volPct: number | null;
  /** regime_daily.fall5_ppm: 1 - C_D / C_{D-5} in ppm; negative means the market ROSE over five sessions. */
  readonly fall5Ppm: number | null;
  /** ASX 200 63-session return in ppm, null when the history is too short. */
  readonly ret63Ppm: number | null;
};

const FULL: Rational = ratFromInt(1n);
const HALF: Rational = makeRational(1n, 2n);
const QUARTER: Rational = makeRational(1n, 4n); // threshold-ok: D-1888 panic-state scale

/** The state of the night under the rule above. */
export function crashState(i: CrashInput): CrashState {
  if (i.volPct === null || i.volPct < CRASH_VOL_PCT) return "normal";
  if (i.ret63Ppm !== null && i.fall5Ppm !== null && i.ret63Ppm < 0 && i.fall5Ppm < 0)
    return "panic";
  return "high-vol";
}

/** The size scale for momentum picks: 1, 1/2 (high volatility) or 1/4 (panic state). */
export function crashGateScale(i: CrashInput): Rational {
  const s = crashState(i);
  return s === "panic" ? QUARTER : s === "high-vol" ? HALF : FULL;
}

/** The return in ppm of the last bar dated on or before `d` against the bar `sessions` bars earlier; null when short. */
export function indexReturnPpm(
  bars: readonly UsBar[],
  d: string,
  sessions = CRASH_RETURN_SESSIONS,
): number | null {
  let n = 0;
  while (n < bars.length && bars[n]!.d <= d) n++;
  if (n <= sessions) return null;
  const last = bars[n - 1]!;
  const first = bars[n - 1 - sessions]!;
  if (first.closeMicro <= 0n) return null;
  return Math.round((Number(last.closeMicro) / Number(first.closeMicro) - 1) * PPM); // money-float-ok: index return statistic
}
