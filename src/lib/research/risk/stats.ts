// D-1922 risk engine statistics (design 3.0): block means with a lag-1 inflation, one-sided Student t p-values and
// bounds, Holm and BH adjustment, rank correlations and the placebo seed rule. Pure.
import { studentTCdf } from "@/lib/stats/studentT";

const R1_CAP = 0.99; // threshold-ok: keeps the inflation factor finite
const EPS = 1e-12; // threshold-ok: a variance this small is zero
const QUANTILE_STEPS = 100; // threshold-ok: bisection steps
const Q_HI = 1000; // threshold-ok: upper bracket of the t quantile

/** The block values of one statistic: mean, standard error (inflated when the lag-1 autocorrelation is positive), df. */
export type BlockSummary = {
  readonly blocks: number;
  readonly mean: number;
  readonly sd: number;
  readonly lag1: number;
  readonly se: number;
};

export const meanOf = (xs: ArrayLike<number>): number => {
  let s = 0;
  for (let i = 0; i < xs.length; i++) s += xs[i]!;
  return xs.length === 0 ? 0 : s / xs.length;
};

/** Sum of squared deviations from the mean. */
const sumSq = (xs: ArrayLike<number>, m: number): number => {
  let s = 0;
  for (let i = 0; i < xs.length; i++) s += (xs[i]! - m) ** 2;
  return s;
};

export function lag1(xs: ArrayLike<number>, m = meanOf(xs)): number {
  const ss = sumSq(xs, m);
  if (xs.length < 3 || ss <= EPS) return 0;
  let c = 0;
  for (let i = 1; i < xs.length; i++) c += (xs[i]! - m) * (xs[i - 1]! - m);
  return c / ss;
}

export const inflation = (r1: number): number => {
  if (!(r1 > 0)) return 1;
  const r = Math.min(r1, R1_CAP);
  return Math.sqrt((1 + r) / (1 - r));
};

export function summarise(xs: ArrayLike<number>): BlockSummary {
  const n = xs.length;
  const mean = meanOf(xs);
  const sd = n < 2 ? 0 : Math.sqrt(sumSq(xs, mean) / (n - 1));
  const r1 = lag1(xs, mean);
  return { blocks: n, mean, sd, lag1: r1, se: n < 2 ? 0 : (sd / Math.sqrt(n)) * inflation(r1) };
}

/** P(T_df >= (estimate - bound) / se): small when the estimate is clearly above the bound. */
export function pAbove(estimate: number, se: number, df: number, bound: number): number {
  if (df < 1) return 1;
  if (se <= EPS) return estimate > bound + EPS ? 0 : 1;
  return 1 - studentTCdf((estimate - bound) / se, df);
}

/** P(T_df <= (estimate - bound) / se): small when the estimate is clearly below the bound. */
export function pBelow(estimate: number, se: number, df: number, bound: number): number {
  if (df < 1) return 1;
  if (se <= EPS) return estimate < bound - EPS ? 0 : 1;
  return studentTCdf((estimate - bound) / se, df);
}

/** The t value with P(T_df <= t) = p (p in (0.5, 1)). */
export function tQuantile(p: number, df: number): number {
  let lo = 0;
  let hi = Q_HI;
  for (let i = 0; i < QUANTILE_STEPS; i++) {
    const mid = (lo + hi) / 2;
    if (studentTCdf(mid, df) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export const lowerBound = (s: BlockSummary, alpha: number): number =>
  s.blocks < 2 ? Number.NEGATIVE_INFINITY : s.mean - tQuantile(1 - alpha, s.blocks - 1) * s.se;

export const upperBound = (s: BlockSummary, alpha: number): number =>
  s.blocks < 2 ? Number.POSITIVE_INFINITY : s.mean + tQuantile(1 - alpha, s.blocks - 1) * s.se;

/** Holm step-down adjusted p-values, and the level alpha / (m - rank) each test is read at. */
export function holm(
  ps: readonly number[],
  alpha: number,
): { readonly adjusted: number[]; readonly level: number[] } {
  const m = ps.length;
  const order = ps.map((_, i) => i).sort((a, b) => ps[a]! - ps[b]! || a - b);
  const adjusted = new Array<number>(m).fill(1);
  const level = new Array<number>(m).fill(alpha / Math.max(1, m));
  let running = 0;
  order.forEach((i, rank) => {
    running = Math.max(running, Math.min(1, (m - rank) * ps[i]!));
    adjusted[i] = running;
    level[i] = alpha / (m - rank);
  });
  return { adjusted, level };
}

/** Benjamini-Hochberg adjusted p-values (reported beside Holm, design 3.0). */
export function benjaminiHochberg(ps: readonly number[]): number[] {
  const m = ps.length;
  const order = ps.map((_, i) => i).sort((a, b) => ps[b]! - ps[a]! || b - a);
  const out = new Array<number>(m).fill(1);
  let running = 1;
  order.forEach((i, k) => {
    running = Math.min(running, (ps[i]! * m) / (m - k));
    out[i] = running;
  });
  return out;
}

/** Ranks 1..n with ties averaged. */
export function ranks(xs: ArrayLike<number>): Float64Array {
  const n = xs.length;
  const order = new Array<number>(n);
  for (let i = 0; i < n; i++) order[i] = i;
  order.sort((a, b) => xs[a]! - xs[b]!);
  const out = new Float64Array(n);
  for (let i = 0; i < n;) {
    let j = i;
    while (j + 1 < n && xs[order[j + 1]!] === xs[order[i]!]) j++;
    for (let k = i; k <= j; k++) out[order[k]!] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return out;
}

export function pearson(a: ArrayLike<number>, b: ArrayLike<number>): number | null {
  const n = a.length;
  if (n < 3) return null;
  const ma = meanOf(a);
  const mb = meanOf(b);
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i]! - ma;
    const y = b[i]! - mb;
    sab += x * y;
    saa += x * x;
    sbb += y * y;
  }
  if (saa <= EPS || sbb <= EPS) return null;
  return sab / Math.sqrt(saa * sbb);
}

export const spearman = (a: ArrayLike<number>, b: ArrayLike<number>): number | null =>
  pearson(ranks(a), ranks(b));

/**
 * Partial rank correlation of x with y holding z fixed. A measure that only repeats z (rank correlation 1 with it)
 * has no information left: 0 (design 3.6, the bars are incremental).
 */
export function partialSpearman(
  x: ArrayLike<number>,
  y: ArrayLike<number>,
  z: ArrayLike<number>,
): number | null {
  const [rx, ry, rz] = [ranks(x), ranks(y), ranks(z)];
  const xy = pearson(rx, ry);
  const xz = pearson(rx, rz);
  const yz = pearson(ry, rz);
  if (xy === null || xz === null || yz === null) return null;
  const den = (1 - xz * xz) * (1 - yz * yz);
  if (den <= 1e-9) return 0; // threshold-ok: x (or y) is z up to rounding
  return (xy - xz * yz) / Math.sqrt(den);
}

/** The value at which the cumulative weight reaches q (weights need not sum to 1). */
export function weightedQuantile(
  values: readonly number[],
  weights: readonly number[],
  q: number,
): number {
  if (values.length === 0) throw new Error("no values for a quantile");
  const order = values.map((_, i) => i).sort((a, b) => values[a]! - values[b]!);
  const total = weights.reduce((a, b) => a + b, 0);
  let acc = 0;
  for (const i of order) {
    acc += weights[i]!;
    if (acc >= q * total - EPS) return values[i]!;
  }
  return values[order[order.length - 1]!]!;
}

export const SEED_PASS_Z = 2; // threshold-ok: design 3.0, a seed is within 0 +/- 2 SE
export const SEED_PASS_MIN = 17; // threshold-ok: design 3.0, at least 17 of 20 seeds
export const SEED_MEAN_Z = 0.6; // threshold-ok: design 3.0, mean seed z within +/- 0.6
export const SEEDS = 20; // threshold-ok: design 3.0, seeds of each kind

export type SeedVerdict = {
  readonly seeds: number;
  readonly within: number;
  readonly meanZ: number;
  readonly pass: boolean;
};

/** The design's placebo rule over one statistic's per-seed block values. */
export function seedRule(perSeed: readonly (readonly number[])[]): SeedVerdict {
  return zRule(
    perSeed.map((xs) => {
      const s = summarise(xs);
      return s.blocks < 2 ? Number.POSITIVE_INFINITY : zOf(s.mean, s.se);
    }),
  );
}

/** estimate / se, with a zero-variance estimate either 0 or unusable. */
export const zOf = (estimate: number, se: number): number =>
  se <= EPS ? (Math.abs(estimate) <= EPS ? 0 : Number.POSITIVE_INFINITY) : estimate / se;

/** The rule over the seeds' z values. */
export function zRule(zs: readonly number[]): SeedVerdict {
  const within = zs.filter((z) => Math.abs(z) <= SEED_PASS_Z).length;
  const meanZ = meanOf(zs);
  return {
    seeds: zs.length,
    within,
    meanZ,
    pass: zs.length >= SEEDS && within >= SEED_PASS_MIN && Math.abs(meanZ) <= SEED_MEAN_Z,
  };
}
