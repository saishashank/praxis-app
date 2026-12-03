// D-1876 shared helpers for the shadow challengers `rebound_rel` (F4) and `turnover_cont` (F1):
// a code's return relative to its industry, and its recent turnover against its own normal.
// Pure and exact (rationals; volumes are bigint). No clock, no random source, no look-ahead:
// every input is a bar known at the cut-off of D.
import {
  addRat,
  cmpRat,
  divRat,
  makeRational,
  ratFromInt,
  subRat,
  type Rational,
} from "@/lib/money/rational";
import { lookbackReturn } from "../indicators";
import type { ViewBar } from "../decisionView";
import type { CodeFacts } from "./types";

/** An industry needs at least this many codes (with a return) for its own median to count. */
export const MIN_INDUSTRY_PEERS = 5; // threshold-ok: D-1876 minimum industry size for a sector median
/** Turnover: sessions in the recent window (D included) and in the normal window before it. */
export const TURNOVER_RECENT = 5; // threshold-ok: D-1876 recent turnover window
export const TURNOVER_BASE = 60; // threshold-ok: D-1876 normal turnover window (median)

/** Median of a non-empty list of rationals (even count: mean of the two middle values). */
export function medianRat(values: readonly Rational[]): Rational | null {
  if (values.length === 0) return null;
  const s = [...values].sort(cmpRat);
  const mid = s.length >> 1;
  if (s.length % 2 === 1) return s[mid]!;
  return divRat(addRat(s[mid - 1]!, s[mid]!), ratFromInt(2n));
}

/** Median of bigint volumes as a rational. */
function medianBig(values: readonly bigint[]): Rational | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = s.length >> 1;
  if (s.length % 2 === 1) return makeRational(s[mid]!);
  return makeRational(s[mid - 1]! + s[mid]!, 2n);
}

const cache = new WeakMap<
  readonly CodeFacts[],
  Map<number, ReadonlyMap<string, Rational | null>>
>();

/**
 * Relative k-session returns of every code in `codes` (one night): the code's adjusted k-session
 * return minus the median k-session return of the codes of the same industry (all tiers present,
 * the code included) when that industry has at least five codes with a return, else minus the
 * median of all U1 and U2 codes. An unknown industry uses the U1+U2 median. A code with no own
 * return maps to null; so does a code with no usable median.
 */
export function relReturns(
  codes: readonly CodeFacts[],
  k: number,
): ReadonlyMap<string, Rational | null> {
  let perK = cache.get(codes);
  if (perK === undefined) {
    perK = new Map();
    cache.set(codes, perK);
  }
  const hit = perK.get(k);
  if (hit !== undefined) return hit;
  const own = new Map<string, Rational | null>();
  const byIndustry = new Map<string, Rational[]>();
  const broad: Rational[] = [];
  for (const c of codes) {
    const r = lookbackReturn(c.closesAdj, k);
    own.set(c.code, r);
    if (r === null) continue;
    if (c.tier === "U1" || c.tier === "U2") broad.push(r);
    const ind = c.industry;
    if (ind !== undefined && ind !== null && ind !== "") {
      const list = byIndustry.get(ind) ?? [];
      list.push(r);
      byIndustry.set(ind, list);
    }
  }
  const broadMedian = medianRat(broad);
  const industryMedian = new Map<string, Rational>();
  for (const [ind, list] of byIndustry) {
    if (list.length >= MIN_INDUSTRY_PEERS) industryMedian.set(ind, medianRat(list)!);
  }
  const out = new Map<string, Rational | null>();
  for (const c of codes) {
    const r = own.get(c.code) ?? null;
    if (r === null) {
      out.set(c.code, null);
      continue;
    }
    const ind = c.industry;
    const med =
      ind !== undefined && ind !== null && ind !== ""
        ? (industryMedian.get(ind) ?? broadMedian)
        : broadMedian;
    out.set(c.code, med === null ? null : subRat(r, med));
  }
  perK.set(k, out);
  return out;
}

/** The relative k-session return of one code (see `relReturns`); null for an unknown code. */
export function relReturn(codes: readonly CodeFacts[], code: string, k: number): Rational | null {
  return relReturns(codes, k).get(code) ?? null;
}

/**
 * Mean raw volume of the last 5 sessions (D included) over the median daily raw volume of the 60
 * sessions before them. Null with fewer than 65 bars or a zero median.
 */
export function turnoverRatio(rawBars: readonly ViewBar[]): Rational | null {
  const need = TURNOVER_RECENT + TURNOVER_BASE;
  if (rawBars.length < need) return null;
  const tail = rawBars.slice(-need);
  const base = tail.slice(0, TURNOVER_BASE).map((b) => b.volume);
  const recent = tail.slice(TURNOVER_BASE).map((b) => b.volume);
  const median = medianBig(base);
  if (median === null || median.num === 0n) return null;
  const mean = makeRational(
    recent.reduce((a, b) => a + b, 0n),
    BigInt(TURNOVER_RECENT),
  );
  return divRat(mean, median);
}
