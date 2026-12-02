// D-1867: a nightly score (0-100) for every liquid company (U1/U2, active), with the three reasons behind it.
// Pure: bars in (adjusted for confirmed re-bases by the caller, D-1863, oldest first, up to and including the
// night D only), scores out. A code with an unexplained price break gets no score and the reason `price_break`.
//
// Six factors, each a ranking among the night's scored companies (0 = worst, 100 = best):
//   mom     12-1 month trend: the rise from 252 to 21 sessions ago
//   trend   the rise over the last 63 sessions
//   calm    low volatility: the spread of 63 daily moves, lower is better
//   liq     liquidity: the median traded value of the last 60 sessions
//   rebound the 5-session return, lower is better (a short-term reversal)
//   high    closeness to the 252-session high: close / highest close
// Score = the equal-weight mean of the available factors, rounded; at least 4 of 6 are needed, else
// `short_history`. Ties in a factor are broken by code (the earlier code ranks lower), so the same bars always
// give the same scores. Only indicators are computed here: no money.
import type { DayBar } from "@/lib/picks/shortlist";

export const SCORE_VERSION = "US1";
export const FACTORS = ["mom", "trend", "calm", "liq", "rebound", "high"] as const;
export type Factor = (typeof FACTORS)[number];
export type NoScoreReason = "short_history" | "price_break";

export type ScoreBar = Pick<DayBar, "d" | "closeMicro" | "volume">;
export type Driver = { readonly factor: Factor; readonly text: string };
export type ScoredCode = {
  readonly code: string;
  readonly score: number;
  /** Each available factor, 0..100 (higher is better for the share). */
  readonly factors: Readonly<Partial<Record<Factor, number>>>;
  readonly drivers: readonly Driver[];
};
export type UniverseScoreResult = {
  readonly scored: readonly ScoredCode[];
  readonly left: readonly { readonly code: string; readonly reason: NoScoreReason }[];
};

const MOM_FAR = 252; // threshold-ok: D-1867 sessions back for the 12-1 month trend
const MOM_NEAR = 21; // threshold-ok: D-1867 sessions skipped (the last month)
const TREND_N = 63; // threshold-ok: D-1867 sessions of the trend and of the volatility
const LIQ_N = 60; // threshold-ok: D-1867 sessions of the median traded value
const REBOUND_N = 5; // threshold-ok: D-1867 sessions of the short-term return
const HIGH_N = 252; // threshold-ok: D-1867 sessions of the high
const MIN_FACTORS = 4; // threshold-ok: D-1867 factors needed for a score
const DRIVERS = 3; // threshold-ok: D-1867 reasons shown
const FULL = 100; // threshold-ok: percent base
const MID = 50; // threshold-ok: the neutral rank
const TWO = 2; // threshold-ok: the middle pair of an even count
const TENTH = 10; // threshold-ok: one decimal

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / TWO);
  return s.length % TWO === 1 ? s[m]! : (s[m - 1]! + s[m]!) / TWO;
};

/** The raw factor values of one code (higher raw = better), keyed by factor; a factor without enough bars is absent. */
export function rawFactors(bars: readonly ScoreBar[], d: string): Partial<Record<Factor, number>> {
  const out: Partial<Record<Factor, number>> = {};
  const n = bars.length;
  if (n === 0 || bars[n - 1]!.d !== d) return out; // no bar tonight: nothing to rank
  const c = (i: number): number => Number(bars[i]!.closeMicro); // money-float-ok: indicator only
  const last = n - 1;
  if (n > MOM_FAR && c(last - MOM_FAR) > 0) out.mom = c(last - MOM_NEAR) / c(last - MOM_FAR) - 1;
  if (n > TREND_N && c(last - TREND_N) > 0) out.trend = c(last) / c(last - TREND_N) - 1;
  if (n > TREND_N) {
    const r: number[] = [];
    for (let i = last - TREND_N + 1; i <= last; i += 1) {
      if (c(i - 1) > 0 && c(i) > 0) r.push(Math.log(c(i) / c(i - 1)));
    }
    if (r.length === TREND_N) {
      const mean = r.reduce((a, b) => a + b, 0) / r.length;
      const v = r.reduce((a, b) => a + (b - mean) ** TWO, 0) / (r.length - 1);
      out.calm = -Math.sqrt(v); // lower volatility is better
    }
  }
  if (n >= LIQ_N) out.liq = median(bars.slice(-LIQ_N).map((b) => Number(b.closeMicro) * b.volume)); // money-float-ok: indicator only
  if (n > REBOUND_N && c(last - REBOUND_N) > 0) out.rebound = -(c(last) / c(last - REBOUND_N) - 1);
  if (n >= HIGH_N) {
    let hi = 0;
    for (let i = n - HIGH_N; i < n; i += 1) hi = Math.max(hi, c(i));
    if (hi > 0) out.high = c(last) / hi;
  }
  return out;
}

/** Cross-sectional rank 0..100 of each code for one factor; ties go by code (earlier code ranks lower). */
function rankFactor(values: ReadonlyMap<string, number>): Map<string, number> {
  const order = [...values.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  const out = new Map<string, number>();
  order.forEach(([code], i) => {
    out.set(code, order.length === 1 ? MID : (i * FULL) / (order.length - 1));
  });
  return out;
}

const top = (pct: number): number => Math.max(1, Math.ceil(FULL - pct)); // "top 10 %"
const bottom = (pct: number): number => Math.max(1, Math.ceil(pct)); // "bottom 10 %"

/** Plain words for a factor given its rank (high = good). No internal terms. */
export function driverText(f: Factor, pct: number): string {
  const good = pct >= MID;
  switch (f) {
    case "mom":
      return good
        ? `Strong 12-month trend (top ${top(pct)} %)`
        : `Weak 12-month trend (bottom ${bottom(pct)} %)`;
    case "trend":
      return good
        ? `Rising over the last 3 months (top ${top(pct)} %)`
        : `Falling over the last 3 months (bottom ${bottom(pct)} %)`;
    case "calm":
      return good ? "Calmer than most shares" : "Bumpier than most shares";
    case "liq":
      return good ? "Traded more than most shares" : "Traded less than most shares";
    case "rebound":
      return good
        ? "Fell over the last week (possible rebound)"
        : "Rose over the last week (may pause)";
    case "high":
      return good ? "Close to its 12-month high" : "Well below its 12-month high";
  }
}

/**
 * The night's scores. `bars` holds each code's adjusted bars, oldest first (bars after `d` are ignored, so
 * nothing later can change a score); `broken` is the set of codes with an unexplained price break.
 */
export function scoreUniverse(o: {
  d: string;
  codes: readonly string[];
  bars: ReadonlyMap<string, readonly ScoreBar[]>;
  broken?: ReadonlySet<string>;
}): UniverseScoreResult {
  const left: { code: string; reason: NoScoreReason }[] = [];
  const raw = new Map<string, Partial<Record<Factor, number>>>();
  for (const code of [...new Set(o.codes)].sort()) {
    if (o.broken?.has(code) === true) {
      left.push({ code, reason: "price_break" });
      continue;
    }
    const upto = (o.bars.get(code) ?? []).filter((b) => b.d <= o.d);
    const f = rawFactors(upto, o.d);
    if (Object.keys(f).length < MIN_FACTORS) {
      left.push({ code, reason: "short_history" });
      continue;
    }
    raw.set(code, f);
  }
  const ranks = new Map<Factor, Map<string, number>>();
  for (const f of FACTORS) {
    const vals = new Map<string, number>();
    for (const [code, r] of raw) if (r[f] !== undefined) vals.set(code, r[f]!);
    ranks.set(f, rankFactor(vals));
  }
  const scored: ScoredCode[] = [];
  for (const code of raw.keys()) {
    const factors: Partial<Record<Factor, number>> = {};
    const have = FACTORS.filter((f) => ranks.get(f)!.has(code));
    for (const f of have) factors[f] = Math.round(ranks.get(f)!.get(code)! * TENTH) / TENTH;
    const mean = have.reduce((a, f) => a + ranks.get(f)!.get(code)!, 0) / have.length;
    const drivers = [...have]
      .sort(
        (a, b) =>
          Math.abs(ranks.get(b)!.get(code)! - MID) - Math.abs(ranks.get(a)!.get(code)! - MID) ||
          FACTORS.indexOf(a) - FACTORS.indexOf(b),
      )
      .slice(0, DRIVERS)
      .map((f) => ({ factor: f, text: driverText(f, ranks.get(f)!.get(code)!) }));
    scored.push({ code, score: Math.round(mean), factors, drivers });
  }
  scored.sort((a, b) => b.score - a.score || (a.code < b.code ? -1 : 1));
  return { scored, left };
}
