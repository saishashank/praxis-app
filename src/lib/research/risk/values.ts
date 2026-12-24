// D-1922: the per-block value of every test's statistic (design 3.4 to 3.6). Each takes a `Ranking`: the real measure,
// or a placebo standing in for it (random or shuffled within the night), so the same code runs both. Pure.
import { hashUnit } from "../in/engine";
import { BLOCK } from "./windows";
import {
  LIQUIDITY_ADV_MULTIPLE,
  LIQUIDITY_PARCEL_AUD,
  type Row,
  type Section,
  type Survivor,
} from "./blocks";
import { meanOf, partialSpearman, pearson, spearman, weightedQuantile } from "./stats";

export const BASKETS = 200; // threshold-ok: design 3.5 P1b, seeded baskets per block
export const BASKET_SIZE = 5; // threshold-ok: design 3.5 P1b, the night's five
export const MIN_SURVIVORS = 10; // threshold-ok: design 3.5 P1b
export const MIN_BAND = 5; // threshold-ok: D-1922, names per band (the design said 20: see CHOICES, S-move)
export const MIN_COMMON_RETURNS = 18; // threshold-ok: as the outcome's 18 of 20
export const MIN_PAIRS = 10; // threshold-ok: fewest pairs for a rank correlation
export const FIFTH = 5; // threshold-ok: design 3.6 V-state, fifths
export const MIN_NAMES = 10; // threshold-ok: fewest names for a block's statistic

/** Null = no placebo (the measure itself). */
export type Placebo = { readonly kind: "random" | "shuffle"; readonly seed: string } | null;

/** The real values, or their placebo, keyed so seeds are independent across tests, nights and names. */
export function ranking(
  values: readonly number[],
  keys: readonly string[],
  p: Placebo,
  scope: string,
): number[] {
  if (p === null) return values as number[];
  if (p.kind === "random") return keys.map((k) => hashUnit(`R|${p.seed}|${scope}|${k}`));
  const order = keys
    .map((k, i) => ({ i, u: hashUnit(`S|${p.seed}|${scope}|${k}`) }))
    .sort((a, b) => a.u - b.u);
  const out = new Array<number>(values.length);
  order.forEach((x, pos) => (out[x.i] = values[pos]!));
  return out;
}

const names = (rows: readonly Row[]): string[] => rows.map((r) => r.code);

const has = <K extends keyof Row>(rows: readonly Row[], ...keys: K[]): Row[] =>
  rows.filter((r) => keys.every((k) => r[k] !== null));

// ---- M1 and V tests ---------------------------------------------------------------------------------------------

export function m1Value(sec: Section, p: Placebo): number | null {
  const rows = has(sec.rows, "sigma60", "realised");
  if (rows.length < MIN_NAMES) return null;
  const x = ranking(
    rows.map((r) => r.sigma60!),
    names(rows),
    p,
    `M1|${sec.d}`,
  );
  return spearman(
    x,
    rows.map((r) => r.realised!),
  );
}

/** Partial rank correlation of a measure with the next-20 volatility, sigma60 held fixed. */
export function partialValue(sec: Section, p: Placebo, key: "vLong" | "vRange"): number | null {
  const rows = has(sec.rows, key, "sigma60", "realised");
  if (rows.length < MIN_NAMES) return null;
  const x = ranking(
    rows.map((r) => r[key]!),
    names(rows),
    p,
    `${key}|${sec.d}`,
  );
  return partialSpearman(
    x,
    rows.map((r) => r.realised!),
    rows.map((r) => r.sigma60!),
  );
}

// ---- T2 ---------------------------------------------------------------------------------------------------------

export const rangeWidth = (q: number, sigma: number): number => q * sigma * Math.sqrt(BLOCK);

/** |R20| / (sigma60 x sqrt 20) of every name of a block. */
export function t2Ratios(sec: Section): number[] {
  return has(sec.rows, "sigma60", "absR20")
    .filter((r) => r.sigma60! > 0)
    .map((r) => r.absR20! / (r.sigma60! * Math.sqrt(BLOCK)));
}

export function t2Value(sec: Section, q: number): number | null {
  const rows = has(sec.rows, "sigma60", "absR20");
  if (rows.length < MIN_NAMES) return null;
  return rows.filter((r) => r.absR20! <= rangeWidth(q, r.sigma60!)).length / rows.length;
}

export function t2Placebo(sec: Section, p: Placebo): number | null {
  const rows = has(sec.rows, "sigma60", "absR20");
  if (rows.length < MIN_NAMES) return null;
  const x = ranking(
    rows.map((r) => r.sigma60!),
    names(rows),
    p,
    `T2|${sec.d}`,
  );
  return spearman(
    x,
    rows.map((r) => r.absR20!),
  );
}

// ---- P1b --------------------------------------------------------------------------------------------------------

export type Basket = { readonly sigma: number; readonly absR20: number };

/** Survivors with 60 clean sessions and an outcome. */
export const basketPool = (sec: Section): Survivor[] =>
  sec.survivors.filter((s) => s.trailing !== null && (s.row?.basketLeg ?? null) !== null);

/** The equal-weight basket: the sd of the mean daily return series equals sqrt(w'Sw). */
export function basketOf(members: readonly Survivor[]): Basket {
  const len = members[0]!.trailing!.length;
  const series = new Float64Array(len);
  for (const m of members) for (let j = 0; j < len; j++) series[j]! += m.trailing![j]!;
  for (let j = 0; j < len; j++) series[j]! /= members.length;
  const mean = meanOf(series);
  let ss = 0;
  for (const v of series) ss += (v - mean) ** 2;
  return {
    sigma: Math.sqrt(ss / (len - 1)),
    absR20: Math.abs(meanOf(members.map((m) => m.row!.basketLeg!))),
  };
}

/** 200 sha256-seeded five-name baskets of a block, or none with fewer than 10 survivors. */
export function drawBaskets(sec: Section): Basket[] {
  const pool = basketPool(sec);
  if (pool.length < MIN_SURVIVORS) return [];
  const out: Basket[] = [];
  for (let i = 0; i < BASKETS; i++) {
    const idx = pool.map((_, k) => k);
    for (let k = 0; k < BASKET_SIZE; k++) {
      const j = k + Math.floor(hashUnit(`basket|${sec.d}|${i}|${k}`) * (idx.length - k));
      [idx[k], idx[j]] = [idx[j]!, idx[k]!];
    }
    out.push(basketOf(idx.slice(0, BASKET_SIZE).map((k) => pool[k]!)));
  }
  return out;
}

/** The published five of the block night (the first five in SL.v1 order), or null when one lacks data. */
export function topFiveBasket(sec: Section): Basket | null {
  const top = sec.survivors.filter((s) => s.rank < BASKET_SIZE);
  if (top.length < BASKET_SIZE) return null;
  const pool = new Set(basketPool(sec).map((s) => s.code));
  return top.every((s) => pool.has(s.code)) ? basketOf(top) : null;
}

export const basketInside = (b: Basket, q: number): boolean => b.absR20 <= rangeWidth(q, b.sigma);

export function basketPlacebo(
  baskets: readonly Basket[],
  p: Placebo,
  scope: string,
): number | null {
  if (baskets.length === 0) return null;
  const x = ranking(
    baskets.map((b) => b.sigma),
    baskets.map((_, i) => String(i)),
    p,
    `P1b|${scope}`,
  );
  return spearman(
    x,
    baskets.map((b) => b.absR20),
  );
}

// ---- S-move -----------------------------------------------------------------------------------------------------

export const smoveRows = (sec: Section): Survivor[] =>
  sec.survivors.filter((s) => s.k !== null && s.touched !== null);

/** Touch rate of the three k bands (lowest k first), or null when a band has fewer than MIN_BAND names. */
export function bandRates(
  sec: Section,
  edges: readonly [number, number],
  p: Placebo,
): [number, number, number] | null {
  const rows = smoveRows(sec);
  const k = ranking(
    rows.map((s) => s.k!),
    rows.map((s) => s.code),
    p,
    `S|${sec.d}`,
  );
  // a random placebo is not on the k scale: it is cut at its own thirds
  const cut: readonly [number, number] =
    p?.kind === "random" && k.length > 0 ? [thirds(k, 0), thirds(k, 1)] : edges;
  const n = [0, 0, 0];
  const hit = [0, 0, 0];
  rows.forEach((s, i) => {
    const band = k[i]! <= cut[0] ? 0 : k[i]! <= cut[1] ? 1 : 2;
    n[band]! += 1;
    hit[band]! += s.touched ? 1 : 0;
  });
  if (n.some((x) => x < MIN_BAND)) return null;
  return [hit[0]! / n[0]!, hit[1]! / n[1]!, hit[2]! / n[2]!];
}
const thirds = (xs: readonly number[], which: 0 | 1): number =>
  weightedQuantile(
    xs,
    xs.map(() => 1),
    (which + 1) / 3,
  );

// ---- L-fit ------------------------------------------------------------------------------------------------------

export const LIQUIDITY_ADV_FLOOR = LIQUIDITY_ADV_MULTIPLE * LIQUIDITY_PARCEL_AUD;

export function lfitValue(sec: Section): number | null {
  const shares = has(sec.rows, "adv20", "liqShare")
    .filter((r) => r.adv20! >= LIQUIDITY_ADV_FLOOR)
    .map((r) => r.liqShare!);
  return shares.length < MIN_NAMES ? null : meanOf(shares);
}

/** Share difference above and below the threshold under shuffled or random ADV. */
export function lfitPlacebo(sec: Section, p: Placebo): number | null {
  const rows = has(sec.rows, "adv20", "liqShare");
  const x = ranking(
    rows.map((r) => r.adv20!),
    names(rows),
    p,
    `L|${sec.d}`,
  );
  const floor = p?.kind === "random" && x.length > 0 ? thirds(x, 0) : LIQUIDITY_ADV_FLOOR;
  const above: number[] = [];
  const below: number[] = [];
  rows.forEach((r, i) => (x[i]! >= floor ? above : below).push(r.liqShare!));
  return above.length === 0 || below.length === 0 ? null : meanOf(above) - meanOf(below);
}

// ---- V-state and L-exit -----------------------------------------------------------------------------------------

export function vstateValue(sec: Section, p: Placebo): number | null {
  const rows = has(sec.rows, "vState", "sigma60", "realised").filter(
    (r) => r.sigma60! > 0 && r.realised! > 0,
  );
  const n = Math.floor(rows.length / FIFTH);
  if (n < MIN_NAMES) return null;
  const x = ranking(
    rows.map((r) => r.vState!),
    names(rows),
    p,
    `VS|${sec.d}`,
  );
  const order = x.map((_, i) => i).sort((a, b) => x[a]! - x[b]! || a - b);
  const ratio = (i: number): number => Math.log(rows[i]!.realised! / rows[i]!.sigma60!);
  // the angle is high when volatility is low against the share's own history
  return meanOf(order.slice(-n).map(ratio)) - meanOf(order.slice(0, n).map(ratio));
}

export function lexitValue(sec: Section, p: Placebo): number | null {
  const rows = has(sec.rows, "exitFlag", "exitOutcome");
  const flags = ranking(
    rows.map((r) => (r.exitFlag ? 1 : 0)),
    names(rows),
    p,
    `LX|${sec.d}`,
  );
  // a random flag keeps the night's count of flagged names
  const count = rows.filter((r) => r.exitFlag).length;
  const cut = p?.kind === "random" ? [...flags].sort((a, b) => b - a)[Math.max(0, count - 1)]! : 1;
  const on: number[] = [];
  const off: number[] = [];
  rows.forEach((r, i) => (count > 0 && flags[i]! >= cut ? on : off).push(r.exitOutcome!));
  return on.length === 0 || off.length === 0 ? null : meanOf(on) - meanOf(off);
}

// ---- K-pairs ----------------------------------------------------------------------------------------------------

export type Pairs = {
  readonly trailing: number[];
  readonly next: number[];
  readonly a: number[];
  readonly b: number[];
};

const commonCorr = (x: Float64Array, y: Float64Array): number | null => {
  const a: number[] = [];
  const b: number[] = [];
  for (let i = 0; i < x.length; i++)
    if (!Number.isNaN(x[i]!) && !Number.isNaN(y[i]!)) {
      a.push(x[i]!);
      b.push(y[i]!);
    }
  return a.length < MIN_COMMON_RETURNS ? null : pearson(a, b);
};

/** Every pair of survivors with a trailing and a next-20 correlation; `a`, `b` index the survivor list. */
export function pairsOf(sec: Section): Pairs {
  const out: Pairs = { trailing: [], next: [], a: [], b: [] };
  const s = sec.survivors;
  for (let i = 0; i < s.length; i++) {
    if (s[i]!.trailing === null) continue;
    for (let j = i + 1; j < s.length; j++) {
      if (s[j]!.trailing === null) continue;
      const t = pearson(s[i]!.trailing!, s[j]!.trailing!);
      const n = commonCorr(s[i]!.next!, s[j]!.next!);
      if (t === null || n === null) continue;
      out.trailing.push(t);
      out.next.push(n);
      out.a.push(i);
      out.b.push(j);
    }
  }
  return out;
}

export function kpairsRho(sec: Section, pairs: Pairs, p: Placebo): number | null {
  if (pairs.next.length < MIN_PAIRS) return null;
  const x = ranking(
    pairs.trailing,
    pairs.a.map((i, k) => `${sec.survivors[i]!.code}|${sec.survivors[pairs.b[k]!]!.code}`),
    p,
    `K|${sec.d}`,
  );
  return spearman(x, pairs.next);
}

/** Mean next-20 correlation of same-industry pairs minus the others (pairs with a code of no industry are out). */
export function kpairsIndustry(sec: Section, pairs: Pairs, p: Placebo): number | null {
  const codes = sec.survivors.map((s) => s.code);
  const labels = sec.survivors.map((s) => s.industry);
  let used: (string | null)[] = labels;
  if (p !== null) {
    const known = labels.map((l, i) => i).filter((i) => labels[i] !== null);
    const groups = [...new Set(known.map((i) => labels[i]!))].sort();
    const ids = known.map((i) => groups.indexOf(labels[i]!));
    const fake = ranking(
      ids,
      known.map((i) => codes[i]!),
      p,
      `KI|${sec.d}`,
    ).map((v) => groups[p.kind === "random" ? Math.floor(v * groups.length) : v]!);
    used = [...labels];
    known.forEach((i, k) => (used[i] = fake[k]!));
  }
  const same: number[] = [];
  const other: number[] = [];
  pairs.next.forEach((v, k) => {
    const [x, y] = [used[pairs.a[k]!], used[pairs.b[k]!]];
    if (x === null || y === null) return;
    (x === y ? same : other).push(v);
  });
  return same.length === 0 || other.length === 0 ? null : meanOf(same) - meanOf(other);
}
