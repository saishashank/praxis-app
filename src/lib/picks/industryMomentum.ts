// D-1893: ASX industry momentum (Chai and Do 2016; Tan and Cheng 2019: on the ASX, industry momentum dominates stock
// momentum). Pure functions over the stored daily industry composite (`sector_composite_daily`: the equal-weight return of
// each industry per session, from the sector map of that night, labelled `map_as_of`) and the point-in-time map of code to
// industry (`instrument_class`, the latest row with `as_of` on or before the night). SHADOW: nothing live reads any of it.
//
// Rule, fixed before any result (never tuned afterwards):
//  - industry return = the compounded daily returns of the 21 sessions before the latest session (the latest session is
//    skipped: the one-month lag of the literature, which removes short-term reversal); an industry needs all 21 sessions;
//  - industries are ranked by that return (ties by name); winners = the top 3, losers = the bottom 3, worst first (fewer when fewer than
//    6 industries are ranked: half each, rounded down);
//  - trial candidates = the top 5 U1/U2 stocks by 63-session return (adjusted closes, up to and including D) among the
//    winner industries.
import type { DayBar } from "./shortlist";
import type { Tier } from "./types";

export const INDUSTRY_JOB = "industry-mom";
export const INDUSTRY_VERSION = "IM.v1";
export const INDUSTRY_LOOKBACK = 21; // threshold-ok: D-1893 sessions of the industry return (one month)
export const INDUSTRY_SKIP = 1; // threshold-ok: D-1893 latest sessions skipped (the one-month lag)
export const INDUSTRY_SIDE = 3; // threshold-ok: D-1893 winners and losers: the top and bottom 3 industries
export const CANDIDATES_PER_NIGHT = 5; // threshold-ok: D-1893 top stocks of the winner industries per night
export const STOCK_LOOKBACK = 63; // threshold-ok: D-1893 stock return window, sessions
const PPM = 1_000_000; // threshold-ok: parts per million

export type CompositeRow = {
  readonly d: string;
  readonly industry: string;
  readonly retPpm: number;
};
export type ClassRow = { readonly code: string; readonly industry: string; readonly asOf: string };

export type IndustryRank = {
  readonly industry: string;
  /** Compounded return of the window, ppm. */
  readonly retPpm: number;
  /** 1 = the strongest. */
  readonly rank: number;
};

export type IndustryMomentum = {
  /** First and last session of the 21-session window. */
  readonly from: string;
  readonly to: string;
  /** The skipped latest session. */
  readonly skipped: string;
  readonly ranks: readonly IndustryRank[];
  readonly winners: readonly string[];
  readonly losers: readonly string[];
};

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Ranks the industries as of the latest session in `rows`. Null when fewer than 22 sessions are present or no industry
 * has a complete window. No look-ahead: only the rows given are read, and the latest session is skipped.
 */
export function industryMomentum(rows: readonly CompositeRow[]): IndustryMomentum | null {
  const sessions = [...new Set(rows.map((r) => r.d))].sort(cmp);
  const need = INDUSTRY_LOOKBACK + INDUSTRY_SKIP;
  if (sessions.length < need) return null;
  const window = sessions.slice(sessions.length - need, sessions.length - INDUSTRY_SKIP);
  const inWindow = new Set(window);
  const growth = new Map<string, { value: number; n: number }>();
  for (const r of rows) {
    if (!inWindow.has(r.d)) continue;
    const g = growth.get(r.industry) ?? { value: 1, n: 0 };
    g.value *= 1 + r.retPpm / PPM;
    g.n += 1;
    growth.set(r.industry, g);
  }
  const ranked = [...growth.entries()]
    .filter(([, g]) => g.n === INDUSTRY_LOOKBACK)
    .map(([industry, g]) => ({ industry, retPpm: Math.round((g.value - 1) * PPM) }))
    .sort((a, b) => b.retPpm - a.retPpm || cmp(a.industry, b.industry));
  if (ranked.length === 0) return null;
  const ranks = ranked.map((r, i) => ({ ...r, rank: i + 1 }));
  const side = Math.min(INDUSTRY_SIDE, Math.floor(ranks.length / 2));
  return {
    from: window[0]!,
    to: window[window.length - 1]!,
    skipped: sessions[sessions.length - 1]!,
    ranks,
    winners: ranks.slice(0, side).map((r) => r.industry),
    losers: ranks
      .slice(ranks.length - side)
      .reverse()
      .map((r) => r.industry), // worst first
  };
}

/** The point-in-time industry of each code: its latest classification with `asOf` on or before `d`. */
export function industryOfCodes(rows: readonly ClassRow[], d: string): Map<string, string> {
  const best = new Map<string, ClassRow>();
  for (const r of rows) {
    if (r.asOf > d) continue;
    const cur = best.get(r.code);
    if (cur === undefined || r.asOf > cur.asOf) best.set(r.code, r);
  }
  return new Map([...best].map(([code, r]) => [code, r.industry]));
}

export type PickSide = "winner" | "loser" | "middle" | "unknown";

/** Which of tonight's pick codes sit in a winner or a loser industry ("unknown" = no industry on file). */
export function sideOfPicks(
  codes: readonly string[],
  industryOf: ReadonlyMap<string, string>,
  m: Pick<IndustryMomentum, "winners" | "losers">,
): { readonly code: string; readonly industry: string | null; readonly side: PickSide }[] {
  return [...new Set(codes)].sort(cmp).map((code) => {
    const industry = industryOf.get(code) ?? null;
    const side: PickSide =
      industry === null
        ? "unknown"
        : m.winners.includes(industry)
          ? "winner"
          : m.losers.includes(industry)
            ? "loser"
            : "middle";
    return { code, industry, side };
  });
}

export type MomCandidate = {
  readonly code: string;
  readonly industry: string;
  readonly retPpm: number;
};

/** The 63-session return of a code up to and including `d`, ppm; null with too few bars or a last bar not dated `d`. */
export function stockReturnPpm(bars: readonly DayBar[], d: string): number | null {
  const last = bars[bars.length - 1];
  if (last === undefined || last.d !== d || bars.length <= STOCK_LOOKBACK) return null;
  const first = bars[bars.length - 1 - STOCK_LOOKBACK]!;
  if (first.closeMicro <= 0n) return null;
  return Math.round((Number(last.closeMicro) / Number(first.closeMicro) - 1) * PPM); // money-float-ok: statistic, never a price
}

/**
 * The trial candidates of night `d`: the top 5 U1/U2 codes by 63-session return among the winner industries (ties by
 * code). Only codes with an industry on file and a full window of bars count.
 */
export function winnerCandidates(
  codes: readonly string[],
  bars: ReadonlyMap<string, readonly DayBar[]>,
  tierOf: ReadonlyMap<string, Tier>,
  industryOf: ReadonlyMap<string, string>,
  winners: readonly string[],
  d: string,
): MomCandidate[] {
  const out: MomCandidate[] = [];
  for (const code of [...codes].sort(cmp)) {
    const tier = tierOf.get(code) ?? "U2";
    if (tier !== "U1" && tier !== "U2") continue;
    const industry = industryOf.get(code);
    if (industry === undefined || !winners.includes(industry)) continue;
    const ret = stockReturnPpm(bars.get(code) ?? [], d);
    if (ret !== null) out.push({ code, industry, retPpm: ret });
  }
  return out
    .sort((a, b) => b.retPpm - a.retPpm || cmp(a.code, b.code))
    .slice(0, CANDIDATES_PER_NIGHT);
}
