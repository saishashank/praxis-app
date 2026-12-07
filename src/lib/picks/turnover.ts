// D-1889: turnover and a hold band (SHADOW ONLY: nothing live reads it). Novy-Marx and Velikov (2016): only strategies
// with under about 50 % one-sided monthly turnover keep their returns after costs, and a buy/hold spread (banding) is
// the best fix. Pure functions for the nightly shadow (./turnoverNight.ts).
export const TURNOVER_JOB = "turnover-band";
export const BAND_FACTOR = 2; // threshold-ok: D-1889 a held name stays while its rank is within 2 x N
export const ROLLING_NIGHTS = 20; // threshold-ok: D-1889 nights in the rolling mean churn (about a month)
export const SESSIONS_PER_MONTH = 21; // threshold-ok: D-1889 sessions in a month
export const SESSIONS_PER_YEAR = 252; // threshold-ok: D-1889 sessions in a year

/** Share of tonight's names that were not in the prior night's list, in [0, 1]; null when tonight's list is empty. */
export function churn(today: readonly string[], prior: readonly string[]): number | null {
  const t = [...new Set(today)];
  if (t.length === 0) return null;
  const p = new Set(prior);
  return t.filter((c) => !p.has(c)).length / t.length;
}

/**
 * The hold-band list of size `n`: names in `prior` (yesterday's list) stay while their rank in `ranked` (best first,
 * rank 1 = index 0) is within BAND_FACTOR x n, in the order of `ranked`; the rest is filled by the best other names.
 * A held name that fell out of the band, or is missing from `ranked`, is replaced.
 */
export function bandList(ranked: readonly string[], prior: readonly string[], n: number): string[] {
  const order = [...new Set(ranked)];
  const limit = BAND_FACTOR * n;
  const held = new Set(prior);
  const kept = order.slice(0, limit).filter((c) => held.has(c));
  const keep = kept.slice(0, n);
  const keepSet = new Set(keep);
  const out = [...keep];
  for (const c of order) {
    if (out.length >= n) break;
    if (!keepSet.has(c)) out.push(c);
  }
  return out;
}

/** Mean of the numbers, null when empty. */
export function meanOf(xs: readonly number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
}

/**
 * One-sided turnover estimate from a mean nightly churn (the share of the list replaced each night): per month
 * (21 nights) and per year (252). An UPPER-BOUND style estimate for a list that were held for one session each; a
 * value above 1 means the list is replaced more than once a month. Null when the mean is null.
 */
export function turnoverEstimate(
  meanChurn: number | null,
): { monthly: number; annual: number } | null {
  if (meanChurn === null) return null;
  return { monthly: meanChurn * SESSIONS_PER_MONTH, annual: meanChurn * SESSIONS_PER_YEAR };
}
