// D-1883 calibration upgrades (OFFLINE, shadow; nothing live reads them): isotonic regression by
// pool-adjacent-violators, the Murphy (1973) Brier decomposition, and coverage of predicted ranges.
// Pure. Sources: Zadrozny and Elkan 2002 (isotonic calibration), Murphy 1973 (Brier partition).
import { ISOTONIC_MIN_NEFF } from "./calibration";
import { wilsonInterval, type Interval } from "./binomial";

const DECILES = 10; // threshold-ok: D-1883 default bin count of the Brier decomposition
const WILSON_CONFIDENCE = 0.95; // threshold-ok: D-1883 coverage interval level

export type IsotonicPoint = { readonly p: number; readonly y: 0 | 1; readonly w?: number };

export type IsotonicBlock = {
  /** Lowest and highest raw p in the block. */
  readonly pLo: number;
  readonly pHi: number;
  /** The calibrated probability of the block (weighted mean of y). */
  readonly value: number;
  readonly weight: number;
};

export type IsotonicMap = {
  readonly blocks: readonly IsotonicBlock[];
  readonly nEff: number;
  /** Calibrated p for a raw p: the block whose range starts at or below p (clamped at the ends). */
  readonly apply: (p: number) => number;
};

/** Kish effective sample size (Σw)² / Σw². */
export function kishNEff(w: readonly number[]): number {
  let s = 0;
  let s2 = 0;
  for (const v of w) {
    s += v;
    s2 += v * v;
  }
  return s2 > 0 ? (s * s) / s2 : 0;
}

/**
 * Isotonic regression of y on p by pool-adjacent-violators (weighted). Returns null when the effective
 * sample (Kish) is below `minNeff` (default `ISOTONIC_MIN_NEFF`: below it Platt is the map, CTX-012).
 */
export function isotonicFit(
  points: readonly IsotonicPoint[],
  minNeff: number = ISOTONIC_MIN_NEFF,
): IsotonicMap | null {
  const w = points.map((x) => x.w ?? 1);
  for (const v of w) if (!(v > 0)) throw new RangeError("weights must be positive");
  for (const x of points) if (!(x.p >= 0 && x.p <= 1)) throw new RangeError("p must be in [0, 1]");
  const nEff = kishNEff(w);
  if (points.length === 0 || nEff < minNeff) return null;
  const order = points.map((_, i) => i).sort((a, b) => points[a]!.p - points[b]!.p || a - b);
  type B = { pLo: number; pHi: number; sum: number; weight: number };
  const stack: B[] = [];
  for (const i of order) {
    const x = points[i]!;
    stack.push({ pLo: x.p, pHi: x.p, sum: w[i]! * x.y, weight: w[i]! });
    // pool while the previous block's mean is not below this one (equal p pools too: one value per p)
    while (stack.length > 1) {
      const b = stack[stack.length - 1]!;
      const a = stack[stack.length - 2]!;
      if (a.sum / a.weight < b.sum / b.weight && a.pHi < b.pLo) break;
      stack.pop();
      stack.pop();
      stack.push({ pLo: a.pLo, pHi: b.pHi, sum: a.sum + b.sum, weight: a.weight + b.weight });
    }
  }
  const blocks: IsotonicBlock[] = stack.map((b) => ({
    pLo: b.pLo,
    pHi: b.pHi,
    value: b.sum / b.weight,
    weight: b.weight,
  }));
  const apply = (p: number): number => {
    let found = blocks[0]!;
    for (const b of blocks) {
      if (b.pLo <= p) found = b;
      else break;
    }
    return found.value;
  };
  return { blocks, nEff, apply };
}

export type BrierDecomposition = {
  readonly reliability: number;
  readonly resolution: number;
  readonly uncertainty: number;
  /** The Brier score itself, mean (p − y)². */
  readonly brier: number;
  /** brier − (reliability − resolution + uncertainty): the within-bin variance of p lost to binning. */
  readonly binningError: number;
};

/** Murphy (1973): BS = reliability − resolution + uncertainty, on `bins` equal-width bins of p. */
export function brierDecomposition(
  p: readonly number[],
  y: readonly (0 | 1)[],
  bins: number = DECILES,
): BrierDecomposition {
  if (p.length !== y.length || p.length === 0)
    throw new RangeError("p and y must have the same positive length");
  if (!Number.isInteger(bins) || bins < 1) throw new RangeError("bins must be a positive integer");
  const n = new Array<number>(bins).fill(0);
  const sp = new Array<number>(bins).fill(0);
  const sy = new Array<number>(bins).fill(0);
  let bs = 0;
  let sumY = 0;
  for (let i = 0; i < p.length; i += 1) {
    const v = p[i]!;
    if (!(v >= 0 && v <= 1)) throw new RangeError("p must be in [0, 1]");
    const b = Math.min(bins - 1, Math.floor(v * bins));
    n[b]! += 1;
    sp[b]! += v;
    sy[b]! += y[i]!;
    bs += (v - y[i]!) ** 2;
    sumY += y[i]!;
  }
  const N = p.length;
  const base = sumY / N;
  let rel = 0;
  let res = 0;
  for (let b = 0; b < bins; b += 1) {
    if (n[b]! === 0) continue;
    const pk = sp[b]! / n[b]!;
    const ok = sy[b]! / n[b]!;
    rel += (n[b]! / N) * (pk - ok) ** 2;
    res += (n[b]! / N) * (ok - base) ** 2;
  }
  const unc = base * (1 - base);
  const brier = bs / N;
  return {
    reliability: rel,
    resolution: res,
    uncertainty: unc,
    brier,
    binningError: brier - (rel - res + unc),
  };
}

export type RangeInterval = { readonly lo: number; readonly hi: number; readonly actual: number };

export type RangeCoverage = {
  readonly n: number;
  readonly covered: number;
  /** Share of ranges that contained the actual value (NaN for n = 0). */
  readonly share: number;
  readonly ci: Interval;
};

/** Share of predicted [lo, hi] ranges that contained the realised value, with a Wilson interval. */
export function rangeCoverage(
  intervals: readonly RangeInterval[],
  confidence: number = WILSON_CONFIDENCE,
): RangeCoverage {
  let covered = 0;
  for (const r of intervals) if (r.actual >= r.lo && r.actual <= r.hi) covered += 1;
  const n = intervals.length;
  return {
    n,
    covered,
    share: n > 0 ? covered / n : NaN,
    ci: wilsonInterval(covered, n, confidence),
  };
}
