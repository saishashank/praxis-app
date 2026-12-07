// D-1891: market-level short interest and days-to-cover (SHADOW ONLY: nothing live reads it). Rapach, Ringgenberg and
// Zhou (2016) find aggregate short interest predicts market returns, in the US and in 16 other markets including
// Australia (high short interest, lower returns). Pure statistics for the nightly shadow (./shortMarketNight.ts).
export const SHORT_MARKET_JOB = "short-market";
export const Z_OBSERVATIONS = 20; // threshold-ok: D-1891 observations in the z-score (the latest plus 19 earlier rows)
export const MIN_Z_OBSERVATIONS = 5; // threshold-ok: D-1891 fewest observations for a z-score
export const SHORT_MAX_ROWS = 4000; // threshold-ok: D-1891 U1 rows over the 14-day lookback the one market read may return
export const ADV_SESSIONS = 20; // threshold-ok: D-1891 sessions of the average daily volume (shares) for days to cover
const PPM = 1_000_000; // threshold-ok: parts per million

export type ShortObs = {
  readonly code: string;
  readonly shortPpm: number;
  readonly mcapEst: number | null;
};

/** Median of the numbers, null when empty. */
export function medianOf(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Market-cap weighted mean short_ppm over the observations with a positive market cap, null when none. */
export function weightedMeanPpm(obs: readonly ShortObs[]): number | null {
  let w = 0;
  let sum = 0;
  for (const o of obs) {
    if (o.mcapEst === null || !(o.mcapEst > 0)) continue;
    w += o.mcapEst;
    sum += o.mcapEst * o.shortPpm;
  }
  return w > 0 ? sum / w : null;
}

/** z-score of `x` against `prior` (earlier observations): needs MIN_Z_OBSERVATIONS and a non-zero spread, else null. */
export function zScore(x: number, prior: readonly number[]): number | null {
  const all = [x, ...prior.slice(0, Z_OBSERVATIONS - 1)];
  if (all.length < MIN_Z_OBSERVATIONS) return null;
  const mean = all.reduce((a, b) => a + b, 0) / all.length;
  const sd = Math.sqrt(all.reduce((a, b) => a + (b - mean) ** 2, 0) / (all.length - 1));
  return sd > 0 ? (x - mean) / sd : null;
}

/**
 * Days to cover (an ESTIMATE): shares short / average daily volume, where shares short = short_ppm x shares_est and
 * shares_est = mcap_est / close (close in AUD). Null with a missing market cap, close or volume.
 */
export function daysToCover(a: {
  shortPpm: number;
  mcapEst: number | null;
  closeAud: number | null;
  advShares: number | null;
}): number | null {
  if (a.mcapEst === null || a.closeAud === null || a.advShares === null) return null;
  if (!(a.mcapEst > 0) || !(a.closeAud > 0) || !(a.advShares > 0)) return null;
  const sharesEst = a.mcapEst / a.closeAud;
  return ((a.shortPpm / PPM) * sharesEst) / a.advShares;
}
