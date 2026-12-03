// D-1878 offline report (a REPORT only; nothing live reads it): is a calendar flag (expected dividend month, expected
// report month) followed by a higher return? For each sample night t, every code with a bar on t and a complete label
// gets the 21-session forward return (open of the session after t to the close of the 21st session after t, the
// D-1868 convention, a re-base gives no row) minus the MEDIAN forward return of all such codes of that night. The report
// gives, per flag, the mean excess of flagged and unflagged code-days, their count and the difference. Flags at t use
// data known at t only (`calendarFlags`). Nights closer than 21 sessions overlap; the caller spaces them.
import type { CalendarRow } from "@/lib/data/calendar";
import { BREAK_RATIO } from "@/lib/data/adjustBars";
import { nthSessionAfter } from "@/lib/picks/generate";
import {
  calendarFlags,
  FLAG_WINDOW_SESSIONS,
  type CalendarHistory,
} from "@/lib/scores/calendarFlags";
import type { BarIndex, CodeBars } from "@/lib/scores/mlFeatures";

const PPM = 1_000_000; // threshold-ok: parts per million
const TWO = 2; // threshold-ok: middle pair of an even count

export const CALENDAR_FLAGS = ["divMonth", "reportMonth"] as const;
export type CalendarFlagName = (typeof CALENDAR_FLAGS)[number];

export type FlagPremium = {
  readonly flag: CalendarFlagName;
  readonly flagged: number;
  readonly unflagged: number;
  /** Mean excess over the night's median, ppm; 0 when the group is empty. */
  readonly flaggedMeanPpm: number;
  readonly unflaggedMeanPpm: number;
  /** flagged minus unflagged, ppm. */
  readonly diffPpm: number;
};

export type CalendarPremiumReport = {
  readonly nights: number;
  readonly codeDays: number;
  readonly flags: readonly FlagPremium[];
};

/** The 21-session forward return from the next open, or NaN (incomplete window or a re-base). */
export function forwardReturn21(cb: CodeBars, t: string, calendar: readonly CalendarRow[]): number {
  const a = cb.at.get(nthSessionAfter(t, 1, calendar));
  const b = cb.at.get(nthSessionAfter(t, FLAG_WINDOW_SESSIONS, calendar));
  if (a === undefined || b === undefined) return NaN;
  const open = Number(cb.bars[a]!.openMicro); // money-float-ok: statistic, never a price
  if (open <= 0) return NaN;
  const ratio = Number(cb.bars[b]!.closeMicro) / open; // money-float-ok: statistic, never a price
  if (ratio >= BREAK_RATIO || ratio <= 1 / BREAK_RATIO) return NaN;
  return ratio - 1;
}

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / TWO);
  return s.length % TWO === 1 ? s[m]! : (s[m - 1]! + s[m]!) / TWO;
};

export function calendarPremium(o: {
  readonly index: BarIndex;
  readonly codes: readonly string[];
  readonly history: CalendarHistory;
  readonly calendar: readonly CalendarRow[];
  readonly nights: readonly string[];
}): CalendarPremiumReport {
  const sums = CALENDAR_FLAGS.map(() => ({ fN: 0, fS: 0, uN: 0, uS: 0 }));
  let nights = 0;
  let codeDays = 0;
  for (const t of o.nights) {
    const rows: { code: string; ret: number }[] = [];
    for (const code of [...new Set(o.codes)].sort()) {
      const cb = o.index.get(code);
      if (cb === undefined || !cb.at.has(t)) continue;
      const ret = forwardReturn21(cb, t, o.calendar);
      if (!Number.isNaN(ret)) rows.push({ code, ret });
    }
    if (rows.length === 0) continue;
    nights += 1;
    const med = median(rows.map((r) => r.ret));
    for (const r of rows) {
      codeDays += 1;
      const flags = calendarFlags(o.history, r.code, t, o.calendar);
      const ex = r.ret - med;
      CALENDAR_FLAGS.forEach((name, k) => {
        if (flags[name] === 1) {
          sums[k]!.fN += 1;
          sums[k]!.fS += ex;
        } else {
          sums[k]!.uN += 1;
          sums[k]!.uS += ex;
        }
      });
    }
  }
  return {
    nights,
    codeDays,
    flags: CALENDAR_FLAGS.map((flag, k) => {
      const s = sums[k]!;
      const f = s.fN === 0 ? 0 : Math.round((s.fS / s.fN) * PPM);
      const u = s.uN === 0 ? 0 : Math.round((s.uS / s.uN) * PPM);
      return {
        flag,
        flagged: s.fN,
        unflagged: s.uN,
        flaggedMeanPpm: f,
        unflaggedMeanPpm: u,
        diffPpm: f - u,
      };
    }),
  };
}
