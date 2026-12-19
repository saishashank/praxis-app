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

/** D-1894 R3-F3-no-runup: a cross-section needs at least this many U1/U2 codes with a return, else the fixed 10 % line. */
export const RUNUP_MIN_CROSS = 20; // threshold-ok: D-1894 smallest cross-section that ranks a code
export const RUNUP_FALLBACK = makeRational(1n, 10n); // threshold-ok: D-1894 fallback run-up line, +10 %
const RUNUP_SESSIONS = 5; // threshold-ok: D-1894 five sessions before the announcement
const RUNUP_FIFTH = 5n; // threshold-ok: D-1894 top fifth of the night

export type Runup = {
  /** The 5-session return ending the session BEFORE D (D is the announcement day); null = no history. */
  readonly value: Rational | null;
  readonly flagged: boolean;
  readonly basis: "cross-section" | "fixed-line";
};

/**
 * The pre-announcement run-up flag (ASIC REP 787 leakage signal). Reads only bars before the announcement day:
 * the 5-session return of the adjusted closes without the last bar (D). Flagged when the value is in the top
 * fifth of the night U1/U2 cross-section (fewer than a fifth of the ranked values are strictly above it and it is positive); with
 * fewer than 20 ranked values, when it is above +10 %. A common subtraction (the ASX 200 or a median) cannot
 * change a rank, so none is made.
 */
export function inRunupTopFifth(codes: readonly CodeFacts[], code: string): Runup {
  const values = new Map<string, Rational | null>();
  for (const c of codes) {
    values.set(c.code, lookbackReturn(c.closesAdj.slice(0, -1), RUNUP_SESSIONS));
  }
  const own = values.get(code) ?? null;
  const ranked: Rational[] = [];
  for (const c of codes) {
    if (c.tier !== "U1" && c.tier !== "U2") continue;
    const v = values.get(c.code) ?? null;
    if (v !== null) ranked.push(v);
  }
  if (own === null) return { value: null, flagged: false, basis: "fixed-line" };
  if (ranked.length < RUNUP_MIN_CROSS) {
    return { value: own, flagged: cmpRat(own, RUNUP_FALLBACK) > 0, basis: "fixed-line" };
  }
  const above = ranked.filter((v) => cmpRat(v, own) > 0).length;
  return {
    value: own,
    // a run-up needs a positive return: in a flat cross-section nothing is flagged
    flagged:
      cmpRat(own, makeRational(0n)) > 0 && BigInt(above) * RUNUP_FIFTH < BigInt(ranked.length),
    basis: "cross-section",
  };
}
