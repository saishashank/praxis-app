// D-1884: Lo (2002) autocorrelation-adjusted Sharpe ratio (OFFLINE, shadow). The usual annualisation
// SR·sqrt(q) assumes independent periods; with autocorrelation ρ_k the factor becomes
//   η(q) = q / sqrt(q + 2 Σ_{k=1}^{q−1} (q − k) ρ_k)
// (Lo, "The Statistics of Sharpe Ratios", Financial Analysts Journal 2002). Positive autocorrelation
// (overlapping or trending returns) lowers η below sqrt(q): the naive figure overstates the ratio.
// Pure.
import { mean } from "./bootstrap";

export type LoSharpe = {
  /** Per-period Sharpe ratio mean / sd (sample sd). */
  readonly srPeriod: number;
  /** Naive annualised ratio srPeriod · sqrt(q). */
  readonly sr: number;
  /** Lo-adjusted annualised ratio srPeriod · η(q); NaN when the radicand is not positive. */
  readonly srAdj: number;
  readonly eta: number;
  /** Sample autocorrelations ρ_1 … ρ_L (L = min(q − 1, n − 1)). */
  readonly rhos: readonly number[];
};

/** Sample autocorrelations of lags 1..maxLag (biased denominator, as in Lo 2002). */
export function autocorrelations(xs: readonly number[], maxLag: number): number[] {
  const n = xs.length;
  const m = mean(xs);
  let c0 = 0;
  for (const v of xs) c0 += (v - m) ** 2;
  const out: number[] = [];
  for (let k = 1; k <= maxLag; k += 1) {
    if (k >= n || c0 === 0) {
      out.push(0);
      continue;
    }
    let ck = 0;
    for (let t = k; t < n; t += 1) ck += (xs[t]! - m) * (xs[t - k]! - m);
    out.push(ck / c0);
  }
  return out;
}

/** Lo (2002) Sharpe: `q` = periods per year (252 daily, 52 weekly, 12 monthly). Needs n ≥ 3. */
export function loSharpe(returns: readonly number[], q: number): LoSharpe {
  if (!Number.isInteger(q) || q < 2) throw new RangeError("q must be an integer of at least 2");
  const n = returns.length;
  if (n < 3) throw new RangeError("at least 3 returns are required");
  const m = mean(returns);
  let ss = 0;
  for (const v of returns) ss += (v - m) ** 2;
  const sd = Math.sqrt(ss / (n - 1));
  const srPeriod = sd > 0 ? m / sd : 0;
  const L = Math.min(q - 1, n - 1);
  const rhos = autocorrelations(returns, L);
  let acc = 0;
  for (let k = 1; k <= L; k += 1) acc += (q - k) * rhos[k - 1]!;
  const radicand = q + 2 * acc;
  const eta = radicand > 0 ? q / Math.sqrt(radicand) : NaN;
  return { srPeriod, sr: srPeriod * Math.sqrt(q), srAdj: srPeriod * eta, eta, rhos };
}
