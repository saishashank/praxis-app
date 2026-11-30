// D-1868: the deflated Sharpe ratio (Bailey and Lopez de Prado, 2014). A Sharpe ratio picked as the best of N
// tries is inflated by luck; the deflated ratio is the probability that the true Sharpe is above what the best of
// N tries on pure noise would show, given the length, skew and kurtosis of the return series. Pure.
//
//   SR0 = sqrt(V) * ((1 - g) * Z(1 - 1/N) + g * Z(1 - 1/(N e)))        g = Euler-Mascheroni, V = variance of the
//                                                                      N tries' Sharpe ratios, Z = inverse normal
//   DSR = Phi( (SR - SR0) * sqrt(T - 1) / sqrt(1 - skew * SR + (kurt - 1) / 4 * SR^2) )
// SR is per period (not annualised); kurt is the plain kurtosis (3 for a normal series).

const EULER = 0.5772156649015329; // threshold-ok: Euler-Mascheroni constant
const HALF = 0.5; // threshold-ok: the middle of a probability
const FOUR = 4; // threshold-ok: the (kurtosis - 1) / 4 term
const THREE = 3; // threshold-ok: the kurtosis of a normal series

/** The standard normal CDF (Abramowitz and Stegun 26.2.17, absolute error below 1e-7). */
export function normCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x)); // threshold-ok: A&S 26.2.17 constants
  const poly =
    t *
    (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429)))); // threshold-ok: A&S 26.2.17 constants
  const tail = (Math.exp(-(x * x) / 2) / Math.sqrt(2 * Math.PI)) * poly; // threshold-ok: normal density
  return x >= 0 ? 1 - tail : tail;
}

/** The inverse standard normal CDF (Acklam's rational approximation, relative error about 1e-9). */
export function normInv(p: number): number {
  if (!(p > 0 && p < 1)) return p <= 0 ? -Infinity : Infinity;
  const a = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716,
    2.506628277459239,
  ]; // threshold-ok: Acklam coefficients
  const b = [
    -54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972,
    -13.28068155288572,
  ]; // threshold-ok: Acklam coefficients
  const c = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ]; // threshold-ok: Acklam coefficients
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416]; // threshold-ok: Acklam coefficients
  const low = 0.02425; // threshold-ok: Acklam region boundary
  const tailZ = (q: number): number =>
    (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
    ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  if (p < low) return tailZ(Math.sqrt(-2 * Math.log(p))); // threshold-ok: Acklam formula
  if (p > 1 - low) return -tailZ(Math.sqrt(-2 * Math.log(1 - p))); // threshold-ok: Acklam formula
  const q = p - HALF;
  const r = q * q;
  return (
    ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
  );
}

/** The expected best Sharpe ratio of `nTrials` tries with no skill, given the variance of the tries' Sharpe ratios. */
export function expectedMaxSharpe(nTrials: number, varSharpe: number): number {
  if (nTrials <= 1 || varSharpe <= 0) return 0;
  return (
    Math.sqrt(varSharpe) *
    ((1 - EULER) * normInv(1 - 1 / nTrials) + EULER * normInv(1 - 1 / (nTrials * Math.E)))
  );
}

export type SeriesStats = {
  readonly n: number;
  readonly mean: number;
  /** Sample standard deviation. */
  readonly sd: number;
  readonly skew: number;
  /** Plain kurtosis (3 for a normal series). */
  readonly kurt: number;
  /** mean / sd, per period. */
  readonly sharpe: number;
};

export function seriesStats(xs: readonly number[]): SeriesStats {
  const n = xs.length;
  if (n === 0) return { n: 0, mean: 0, sd: 0, skew: 0, kurt: THREE, sharpe: 0 };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const m2 = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const m3 = xs.reduce((a, b) => a + (b - mean) ** 3, 0) / n; // threshold-ok: third moment
  const m4 = xs.reduce((a, b) => a + (b - mean) ** FOUR, 0) / n;
  const sd = n > 1 ? Math.sqrt((m2 * n) / (n - 1)) : 0;
  const s = Math.sqrt(m2);
  return {
    n,
    mean,
    sd,
    skew: s > 0 ? m3 / s ** THREE : 0,
    kurt: s > 0 ? m4 / s ** FOUR : THREE,
    sharpe: sd > 0 ? mean / sd : 0,
  };
}

/** The deflated Sharpe ratio: a probability 0..1 (0.95 or more is the usual bar). */
export function deflatedSharpe(o: {
  /** The per-period Sharpe ratio of the chosen series. */
  sharpe: number;
  /** Number of observations. */
  n: number;
  skew: number;
  kurt: number;
  /** How many variants were tried (the registry length), at least 1. */
  nTrials: number;
  /** Variance of the tried variants' Sharpe ratios. */
  varSharpe: number;
}): number {
  if (o.n < 2) return 0;
  const sr0 = expectedMaxSharpe(o.nTrials, o.varSharpe);
  const den = 1 - o.skew * o.sharpe + ((o.kurt - 1) / FOUR) * o.sharpe ** 2;
  if (den <= 0) return 0;
  return normCdf(((o.sharpe - sr0) * Math.sqrt(o.n - 1)) / Math.sqrt(den));
}
