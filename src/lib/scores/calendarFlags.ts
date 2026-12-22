// D-1878: calendar flags, SHADOW ONLY (research feature for ML5 and an offline report; nothing live reads them).
// Evidence: Chai and Do (an Australian dividend-month premium), Ainsworth et al., Frazzini and Lamont (announcement
// months). For a code c on date t the window is the next 21 sessions after t (it starts on the first session after t):
//   divMonth    = 1 when c went ex-dividend roughly one year before the window: an ex-date 350 to 395 calendar days
//                 before the window start (365 - 15 .. 365 + 30);
//   reportMonth = 1 when c had a `results` event whose day 0 lies 167 to 212 calendar days (half-yearly cycle,
//                 182 - 15 .. 182 + 30) or 350 to 395 calendar days (yearly cycle) before the window start.
// Known at t only: a date after t is never used (the day counts already put every counted date long before t).
// Pure; the history (dividend ex-dates, results day 0s) is loaded by the caller (`mlResearchLoad.ts`, offline).
import type { CalendarRow } from "@/lib/data/calendar";
import { nthSessionAfter } from "@/lib/picks/generate";

export const FLAG_WINDOW_SESSIONS = 21; // threshold-ok: D-1878 the coming window, about one month
export const YEAR_FROM = 365 - 15; // threshold-ok: D-1878 yearly cycle: earliest lag (calendar days) before the window
export const YEAR_TO = 365 + 30; // threshold-ok: D-1878 yearly cycle: latest lag
export const HALF_FROM = 182 - 15; // threshold-ok: D-1878 half-yearly cycle: earliest lag
export const HALF_TO = 182 + 30; // threshold-ok: D-1878 half-yearly cycle: latest lag
const DAY_MS = 86_400_000; // threshold-ok: milliseconds in a day

/** Per code: ex-dividend dates and `results` day 0s, ascending, as YYYY-MM-DD. */
export type CalendarHistory = {
  readonly div: ReadonlyMap<string, readonly string[]>;
  readonly results: ReadonlyMap<string, readonly string[]>;
};

export type CalendarFlagValues = { readonly divMonth: 0 | 1; readonly reportMonth: 0 | 1 };

export const NO_HISTORY: CalendarHistory = { div: new Map(), results: new Map() };

const dayNumber = (d: string): number => {
  const [y, m, dd] = d.split("-").map(Number);
  return Date.UTC(y!, m! - 1, dd!) / DAY_MS;
};

/** Calendar days from `from` to `to` (positive when `to` is later). */
export function daysBetween(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from);
}

/** The first session of the window that follows date t. */
export function windowStart(t: string, calendar: readonly CalendarRow[]): string {
  return nthSessionAfter(t, 1, calendar);
}

function anyInLag(
  dates: readonly string[] | undefined,
  t: string,
  start: string,
  lo: number,
  hi: number,
): boolean {
  if (dates === undefined) return false;
  for (const e of dates) {
    if (e > t) break; // ascending: nothing later than t is known
    const lag = daysBetween(e, start);
    if (lag >= lo && lag <= hi) return true;
  }
  return false;
}

export function calendarFlags(
  history: CalendarHistory,
  code: string,
  t: string,
  calendar: readonly CalendarRow[],
): CalendarFlagValues {
  const start = windowStart(t, calendar);
  const div = anyInLag(history.div.get(code), t, start, YEAR_FROM, YEAR_TO);
  const res = history.results.get(code);
  const report =
    anyInLag(res, t, start, YEAR_FROM, YEAR_TO) || anyInLag(res, t, start, HALF_FROM, HALF_TO);
  return { divMonth: div ? 1 : 0, reportMonth: report ? 1 : 0 };
}

/** Build a history from unsorted per-code date lists (sorted ascending, duplicates dropped). */
export function buildHistory(o: {
  div?: ReadonlyMap<string, readonly string[]>;
  results?: ReadonlyMap<string, readonly string[]>;
}): CalendarHistory {
  const norm = (m: ReadonlyMap<string, readonly string[]> | undefined) => {
    const out = new Map<string, string[]>();
    for (const [code, list] of m ?? []) out.set(code, [...new Set(list)].sort());
    return out;
  };
  return { div: norm(o.div), results: norm(o.results) };
}

// D-1923: the aligned dividend-month flag of the E1 history test (shadow only, offline; nothing live reads it). The D-1878
// flag above (350 to 395 days) puts the expected ex-date before the window in about two thirds of its cases, so E1 asks
// for an ex-date 335 to 365 calendar days before the window start: its anniversary then falls inside the window. The
// change rests on calendar arithmetic alone and was made before any value existed.
export const ALIGNED_FROM = 365 - 30; // threshold-ok: D-1923 the anniversary is at most 30 days after the window start
export const ALIGNED_TO = 365; // threshold-ok: D-1923 the anniversary is not before the window start

/** True when an ex-date known at t lies `lo` to `hi` calendar days before the window start. Dates ascending. */
export function exDateInLag(
  dates: readonly string[] | undefined,
  t: string,
  start: string,
  lo: number,
  hi: number,
): boolean {
  return anyInLag(dates, t, start, lo, hi);
}

/** 1 when `code` has an ex-date 335 to 365 days before the start of the window that follows t. */
export function alignedDivMonth(
  history: CalendarHistory,
  code: string,
  t: string,
  calendar: readonly CalendarRow[],
): 0 | 1 {
  const start = windowStart(t, calendar);
  return anyInLag(history.div.get(code), t, start, ALIGNED_FROM, ALIGNED_TO) ? 1 : 0;
}
