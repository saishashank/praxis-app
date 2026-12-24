// D-1877 (4): volatility-scaled sizing, REPLAY ONLY (Barroso and Santa-Clara 2015, Daniel and Moskowitz 2016: a
// momentum position sized down when its own volatility is high has a steadier result). The My-portfolio replay may
// apply it to SL and F1 buys through simulatePortfolio's `sizing: "volScaled"`; live calls never pass it.
//   budget x min(1, 0.25 / annualised 60-session volatility), annualised = daily standard deviation x sqrt(252).
// Exact on the money side: the scale is a whole number of parts per million, the budget is divided down (floor).
import { adjustSeries, scaleMicroBy } from "@/lib/data/adjustBars";
import { divFloor, type Rational } from "@/lib/money/rational";
import type { Micro } from "@/lib/money/micro";

export const VOL_TARGET = 0.25; // threshold-ok: D-1877 target annualised volatility of a position
export const VOL_SESSIONS = 60; // threshold-ok: D-1877 sessions of the volatility estimate
const TRADING_DAYS = 252; // threshold-ok: D-1877 sessions in a year (annualising)
const PPM = 1_000_000; // threshold-ok: parts per million

/**
 * The budget scaled by min(1, 0.25 / (sigma60 x sqrt(252))); `sigma60` is the DAILY standard deviation of the
 * last 60 sessions' returns. A missing, zero or non-finite sigma gives the full budget.
 */
export function volScaledBudget(budget: Micro, sigma60: number | null | undefined): Micro {
  if (sigma60 == null || !Number.isFinite(sigma60) || sigma60 <= 0) return budget;
  const scale = VOL_TARGET / (sigma60 * Math.sqrt(TRADING_DAYS));
  if (scale >= 1) return budget;
  return divFloor(budget * BigInt(Math.floor(scale * PPM)), BigInt(PPM));
}

/**
 * Closes on the adjusted basis of session `d` (D-1863): a close before a confirmed share re-base with ex-date up to
 * `d` is divided by its quantity ratio. The stored bars stay raw; only this estimate reads the adjusted series.
 */
export function adjustedCloses(
  bars: readonly { readonly d: string; readonly closeMicro: bigint }[],
  actions: readonly { readonly exD: string; readonly ratio: Rational }[] | undefined,
  d: string,
): bigint[] {
  const rebases = (actions ?? [])
    .filter((a) => a.exD <= d)
    .map((a) => ({ exDate: a.exD, ratio: a.ratio }));
  return adjustSeries(
    bars.map((b) => ({ d: b.d, c: b.closeMicro })),
    rebases,
    (b, m) => ({ d: b.d, c: scaleMicroBy(b.c, m) }),
  ).map((b) => b.c);
}

/** The daily standard deviation of the 60 simple returns ending at index i (closes up to i), or null with fewer. */
export function dailyVol60(closes: readonly bigint[], i: number): number | null {
  if (i < VOL_SESSIONS) return null;
  const rs: number[] = [];
  for (let j = i - VOL_SESSIONS + 1; j <= i; j += 1) {
    const a = closes[j - 1]!;
    if (a <= 0n) return null;
    rs.push(Number(closes[j]!) / Number(a) - 1); // money-float-ok: return statistic
  }
  const m = rs.reduce((x, y) => x + y, 0) / rs.length;
  return Math.sqrt(rs.reduce((x, y) => x + (y - m) ** 2, 0) / (rs.length - 1));
}
