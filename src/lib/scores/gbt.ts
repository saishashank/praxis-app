// D-1868: gradient-boosted regression trees in plain TypeScript. Pure and deterministic: no dependencies, no
// Math.random, no clock; the same rows and the same parameters always give the same model (identical JSON).
//
//  - Features are numbers, NaN = missing. Each feature is cut into at most 32 bins at quantiles of the TRAINING
//    values (equal values never split across bins; the cut points are the distinct values at the quantile
//    positions, so ties are deterministic).
//  - Squared loss: each tree fits the residuals; a leaf holds the mean residual times the learning rate.
//  - A split is "value < cut goes left"; rows with a missing value go to the side that lowers the loss (the side
//    is stored in the node, `m` = 1 for left). Splits keep at least `minLeaf` rows on each side.
//  - Fixed tie-breaks: the best gain wins; an equal gain goes to the lowest feature index, then the lowest bin,
//    then missing-to-left before missing-to-right.

export type GbtParams = {
  readonly trees: number;
  readonly depth: number;
  readonly learningRate: number;
  readonly minLeaf: number;
};

export type GbtNode =
  | { readonly v: number }
  | {
      readonly f: number;
      /** A row goes left when its value is below this cut. */
      readonly t: number;
      /** 1 when a missing value goes left, 0 when it goes right. */
      readonly m: 0 | 1;
      readonly l: GbtNode;
      readonly r: GbtNode;
    };

export type GbtModel = {
  readonly kind: "gbt1";
  readonly base: number;
  readonly features: number;
  readonly trees: readonly GbtNode[];
};

export const GBT_BINS = 32; // threshold-ok: D-1868 histogram bins per feature
const MISSING = 255; // threshold-ok: D-1868 bin code of a missing value (a byte)
const MIN_GAIN = 1e-12; // threshold-ok: D-1868 a split must lower the loss by more than rounding noise

type Prepared = {
  readonly cuts: number[][];
  readonly bins: Uint8Array;
  readonly n: number;
  readonly p: number;
};

/** Quantile cut points of one feature: the distinct values at the bin boundaries, strictly increasing. */
function cutsOf(values: number[]): number[] {
  const v = values.filter((x) => !Number.isNaN(x)).sort((a, b) => a - b);
  const cuts: number[] = [];
  for (let i = 1; i < GBT_BINS; i += 1) {
    const x = v[Math.floor((i * v.length) / GBT_BINS)];
    if (x === undefined) continue;
    if (cuts.length === 0 ? x > v[0]! : x > cuts[cuts.length - 1]!) cuts.push(x);
  }
  return cuts;
}

/** The bin of a value: the number of cuts at or below it (a value below cut b is in a bin <= b). */
function binOf(cuts: readonly number[], x: number): number {
  if (Number.isNaN(x)) return MISSING;
  let lo = 0;
  let hi = cuts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1; // threshold-ok: binary search midpoint
    if (cuts[mid]! <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function prepare(x: readonly (readonly number[])[]): Prepared {
  const n = x.length;
  const p = n === 0 ? 0 : x[0]!.length;
  const cuts: number[][] = [];
  for (let j = 0; j < p; j += 1) cuts.push(cutsOf(x.map((row) => row[j]!)));
  const bins = new Uint8Array(n * p);
  for (let i = 0; i < n; i += 1)
    for (let j = 0; j < p; j += 1) bins[i * p + j] = binOf(cuts[j]!, x[i]![j]!);
  return { cuts, bins, n, p };
}

type Split = { f: number; b: number; m: 0 | 1; gain: number };

function bestSplit(
  pre: Prepared,
  rows: readonly number[],
  res: Float64Array,
  minLeaf: number,
): Split | null {
  let total = 0;
  for (const i of rows) total += res[i]!;
  const n = rows.length;
  const base = (total * total) / n;
  let best: Split | null = null;
  const sum = new Float64Array(GBT_BINS + 1);
  const cnt = new Float64Array(GBT_BINS + 1);
  for (let f = 0; f < pre.p; f += 1) {
    sum.fill(0);
    cnt.fill(0);
    let mSum = 0;
    let mCnt = 0;
    for (const i of rows) {
      const b = pre.bins[i * pre.p + f]!;
      if (b === MISSING) {
        mSum += res[i]!;
        mCnt += 1;
      } else {
        sum[b] = sum[b]! + res[i]!;
        cnt[b] = cnt[b]! + 1;
      }
    }
    const nb = pre.cuts[f]!.length; // bins 0..nb hold values; a cut at b splits "bin <= b" from the rest
    let cs = 0;
    let cc = 0;
    for (let b = 0; b < nb; b += 1) {
      cs += sum[b]!;
      cc += cnt[b]!;
      for (const m of [1, 0] as const) {
        const ls = m === 1 ? cs + mSum : cs;
        const lc = m === 1 ? cc + mCnt : cc;
        const rs = total - ls;
        const rc = n - lc;
        if (lc < minLeaf || rc < minLeaf) continue;
        const gain = (ls * ls) / lc + (rs * rs) / rc - base;
        if (gain > MIN_GAIN && (best === null || gain > best.gain)) best = { f, b, m, gain };
      }
    }
  }
  return best;
}

function grow(
  pre: Prepared,
  rows: readonly number[],
  res: Float64Array,
  depth: number,
  p: GbtParams,
  pred: Float64Array,
): GbtNode {
  const leaf = (): GbtNode => {
    let s = 0;
    for (const i of rows) s += res[i]!;
    const v = (s / rows.length) * p.learningRate;
    for (const i of rows) pred[i] = pred[i]! + v;
    return { v };
  };
  if (depth === 0 || rows.length < 2 * p.minLeaf) return leaf(); // threshold-ok: both sides need minLeaf rows
  const s = bestSplit(pre, rows, res, p.minLeaf);
  if (s === null) return leaf();
  const left: number[] = [];
  const right: number[] = [];
  for (const i of rows) {
    const b = pre.bins[i * pre.p + s.f]!;
    if (b === MISSING ? s.m === 1 : b <= s.b) left.push(i);
    else right.push(i);
  }
  return {
    f: s.f,
    t: pre.cuts[s.f]![s.b]!,
    m: s.m,
    l: grow(pre, left, res, depth - 1, p, pred),
    r: grow(pre, right, res, depth - 1, p, pred),
  };
}

/** Train. Rows with a NaN target are dropped; no rows gives a model that predicts 0. */
export function fitGbt(
  x: readonly (readonly number[])[],
  y: readonly number[],
  params: GbtParams,
): GbtModel {
  const keep: number[] = [];
  for (let i = 0; i < x.length; i += 1) if (!Number.isNaN(y[i]!)) keep.push(i);
  const xs = keep.map((i) => x[i]!);
  const ys = keep.map((i) => y[i]!);
  if (xs.length === 0) return { kind: "gbt1", base: 0, features: 0, trees: [] };
  const pre = prepare(xs);
  const n = xs.length;
  const base = ys.reduce((a, b) => a + b, 0) / n;
  const pred = new Float64Array(n).fill(base);
  const res = new Float64Array(n);
  const all = Array.from({ length: n }, (_, i) => i);
  const trees: GbtNode[] = [];
  for (let t = 0; t < params.trees; t += 1) {
    for (let i = 0; i < n; i += 1) res[i] = ys[i]! - pred[i]!;
    trees.push(grow(pre, all, res, params.depth, params, pred));
  }
  return { kind: "gbt1", base, features: pre.p, trees };
}

function walk(node: GbtNode, row: readonly number[]): number {
  let cur = node;
  while (!("v" in cur)) {
    const x = row[cur.f]!;
    const goLeft = Number.isNaN(x) ? cur.m === 1 : x < cur.t;
    cur = goLeft ? cur.l : cur.r;
  }
  return cur.v;
}

export function predictGbt(model: GbtModel, row: readonly number[]): number {
  let s = model.base;
  for (const t of model.trees) s += walk(t, row);
  return s;
}

/** The number of leaves over all trees. */
export function leafCount(model: GbtModel): number {
  const c = (n: GbtNode): number => ("v" in n ? 1 : c(n.l) + c(n.r));
  return model.trees.reduce((a, t) => a + c(t), 0);
}
