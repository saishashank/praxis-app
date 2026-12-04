// D-1877: SL.res, the residual-momentum variant of the nightly shortlist (SHADOW ONLY: nothing live reads it).
// Blitz, Huij and Martens: momentum measured on the part of a return the market does not explain is steadier and
// crashes less. Same universe, trend filters, stop, buy limit and TAKE_PER_DAY as SL.v1 (./shortlist.ts); only the
// 63-session rise filter and the rank change. For decision day D and a code with adjusted bars up to D:
//   - OLS with an intercept of the code's daily returns on the ASX 200's daily returns over the 252 sessions ending
//     at D; fewer than 200 paired returns and the code is skipped;
//   - residual return = the sum, over the last 63 paired returns, of (r - beta x r_market);
//   - the top fifth by residual return that night, and at least +5 %, then ranked by the residual return divided by
//     the standard deviation of those 63 daily residuals.
// Pure and deterministic; bars and index closes are used only up to D (no look-ahead).
import type { DayBar, ResidualMeasure } from "./shortlist";

export const RES_WINDOW = 252; // threshold-ok: D-1877 sessions of the regression (about a year)
export const RES_MIN_PAIRS = 200; // threshold-ok: D-1877 paired returns the regression needs
export const RES_RISE_N = 63; // threshold-ok: D-1877 sessions the residuals are summed over (as SL.v1)
const PPM = 1_000_000; // threshold-ok: parts per million

/** OLS of y on x with an intercept; null when x has no variance or there are fewer than 2 pairs. */
export function olsBeta(
  y: readonly number[],
  x: readonly number[],
): { readonly alpha: number; readonly beta: number } | null {
  const n = Math.min(y.length, x.length);
  if (n < 2) return null;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i += 1) {
    sx += x[i]!;
    sy += y[i]!;
  }
  const mx = sx / n;
  const my = sy / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i += 1) {
    sxx += (x[i]! - mx) ** 2;
    sxy += (x[i]! - mx) * (y[i]! - my);
  }
  if (!(sxx > 0)) return null;
  const beta = sxy / sxx;
  return { alpha: my - beta * mx, beta };
}

/** The ASX 200 close by date (index points; only a ratio of two of them is ever used). */
export type IndexCloses = ReadonlyMap<string, number>;

export function indexCloseMap(
  bars: readonly { readonly d: string; readonly closeMicro: bigint }[],
): Map<string, number> {
  return new Map(bars.map((b) => [b.d, Number(b.closeMicro) / PPM])); // money-float-ok: index level ratio, never a price
}

/**
 * The residual rise and its rank score of the code at bar index i (the decision day), or null when fewer than
 * RES_MIN_PAIRS paired returns exist in the 252 sessions ending at i, or the beta cannot be estimated. A return
 * pairs a bar with the bar before it; it needs the index close on both dates.
 */
export function residualMeasure(
  bars: readonly DayBar[],
  i: number,
  index: IndexCloses,
): ResidualMeasure | null {
  const ys: number[] = [];
  const xs: number[] = [];
  for (let j = Math.max(1, i - RES_WINDOW + 1); j <= i; j += 1) {
    const a = bars[j - 1]!;
    const b = bars[j]!;
    const ia = index.get(a.d);
    const ib = index.get(b.d);
    if (ia === undefined || ib === undefined || a.closeMicro <= 0n || ia <= 0) continue;
    ys.push(Number(b.closeMicro) / Number(a.closeMicro) - 1); // money-float-ok: return statistic
    xs.push(ib / ia - 1);
  }
  if (ys.length < RES_MIN_PAIRS || ys.length < RES_RISE_N) return null;
  const fit = olsBeta(ys, xs);
  if (fit === null) return null;
  const xTail = xs.slice(-RES_RISE_N);
  const res = ys.slice(-RES_RISE_N).map((y, k) => y - fit.beta * xTail[k]!);
  const sum = res.reduce((a, b) => a + b, 0);
  const mean = sum / res.length;
  const sd = Math.sqrt(res.reduce((a, b) => a + (b - mean) ** 2, 0) / (res.length - 1));
  return { rise: sum, score: sd > 0 ? sum / sd : 0 };
}

/** The measure function the SL.res selection takes: `shortlistResidualKit(codes).select(d, take, residualMeasureOf(index))`. */
export function residualMeasureOf(
  index: IndexCloses,
): (code: string, bars: readonly DayBar[], i: number) => ResidualMeasure | null {
  return (_code, bars, i) => residualMeasure(bars, i, index);
}

export const SL_RES_SHADOW_JOB = "sl-res-shadow";

/** The night's stored shadow row (run_record details of job `sl-res-shadow`). */
export type StoredSlRes = {
  readonly version: string;
  readonly d: string;
  /** The night's top SL.res codes, best first. */
  readonly codes: readonly string[];
  /** The night's top SL.v1 codes on the same bars (report only). */
  readonly v1: readonly string[];
  /** U1/U2 active, not halted codes with bars tonight (the trial's random pool). */
  readonly pool: readonly string[];
};
