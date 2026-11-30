// D-1868: point-in-time feature rows for the machine-learning ranker. For a code c on date t the six D-1867
// factors are computed on the (adjusted) bars up to and including t only, then turned into cross-sectional
// percentile ranks within t (0..1, a tie goes by code, the earlier code ranks lower). The training target is the
// 5-session forward return (open of the session after t to the close of the 5th session after t, the
// `scoreReturn` convention) ranked the same way within t. Pure.
import { BREAK_RATIO } from "@/lib/data/adjustBars";
import { addDays, isTradingDay, type CalendarRow } from "@/lib/data/calendar";
import { nthSessionAfter } from "@/lib/picks/generate";
import type { DayBar } from "@/lib/picks/shortlist";
import { FACTORS, rawFactors, type Factor } from "./universeScore";

export const ML_HOLD = 5; // threshold-ok: D-1868 label = the 5-session forward return
const MIN_FACTORS = 4; // threshold-ok: D-1868 factors a row needs (as D-1867)
const HISTORY = 260; // threshold-ok: D-1868 bars rawFactors can use (252 + margin); a longer tail changes nothing
const MID = 0.5; // threshold-ok: D-1868 the neutral rank

/** A code's bars with a date index, so a slice up to any date is cheap. */
export type CodeBars = {
  readonly bars: readonly DayBar[];
  readonly at: ReadonlyMap<string, number>;
};
export type BarIndex = ReadonlyMap<string, CodeBars>;

export function indexBars(bars: ReadonlyMap<string, readonly DayBar[]>): BarIndex {
  const out = new Map<string, CodeBars>();
  for (const [code, list] of bars) {
    const at = new Map<string, number>();
    list.forEach((b, i) => at.set(b.d, i));
    out.set(code, { bars: list, at });
  }
  return out;
}

/** The earliest bar date over all codes, or null when there are no bars. */
export function firstBarDate(index: BarIndex): string | null {
  let first: string | null = null;
  for (const cb of index.values()) {
    const d = cb.bars[0]?.d;
    if (d !== undefined && (first === null || d < first)) first = d;
  }
  return first;
}

/** The trading sessions from `from` to `to` inclusive, by the calendar. */
export function sessionsBetween(
  from: string,
  to: string,
  calendar: readonly CalendarRow[],
): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (isTradingDay(d, calendar)) out.push(d);
  return out;
}

export type CrossSection = {
  readonly d: string;
  readonly codes: readonly string[];
  /** One row per code: the six factor ranks 0..1 in FACTORS order, NaN = the factor is missing. */
  readonly x: readonly (readonly number[])[];
  /** Forward-return percentile 0..1 per code, NaN when the label window is incomplete or has a re-base. */
  readonly y: readonly number[];
};

/** Percentile ranks 0..1 of values (same order in and out); a tie goes by key (the earlier key ranks lower). */
export function percentiles(keys: readonly string[], values: readonly number[]): number[] {
  const order = keys
    .map((_, i) => i)
    .sort((a, b) => values[a]! - values[b]! || (keys[a]! < keys[b]! ? -1 : 1));
  const out = new Array<number>(keys.length).fill(MID);
  order.forEach((i, r) => {
    out[i] = order.length === 1 ? MID : r / (order.length - 1);
  });
  return out;
}

/** The label of one code at t: the 5-session return from the next open, or NaN (incomplete or a re-base). */
export function forwardReturn(cb: CodeBars, t: string, calendar: readonly CalendarRow[]): number {
  const a = cb.at.get(nthSessionAfter(t, 1, calendar));
  const b = cb.at.get(nthSessionAfter(t, ML_HOLD, calendar));
  if (a === undefined || b === undefined) return NaN;
  const open = Number(cb.bars[a]!.openMicro); // money-float-ok: statistic, never a price
  if (open <= 0) return NaN;
  const ratio = Number(cb.bars[b]!.closeMicro) / open; // money-float-ok: statistic, never a price
  if (ratio >= BREAK_RATIO || ratio <= 1 / BREAK_RATIO) return NaN;
  return ratio - 1;
}

/**
 * The cross-section of date t over `codes`. Features use bars up to t only. `withLabel` also fills the label
 * (it reads bars after t, so it is used only for training dates that finished before the scoring night).
 */
export function crossSection(
  index: BarIndex,
  codes: readonly string[],
  t: string,
  calendar: readonly CalendarRow[],
  withLabel: boolean,
): CrossSection {
  const kept: string[] = [];
  const raws: Partial<Record<Factor, number>>[] = [];
  for (const code of [...new Set(codes)].sort()) {
    const cb = index.get(code);
    const i = cb?.at.get(t);
    if (cb === undefined || i === undefined) continue;
    const f = rawFactors(cb.bars.slice(Math.max(0, i + 1 - HISTORY), i + 1), t);
    if (Object.keys(f).length < MIN_FACTORS) continue;
    kept.push(code);
    raws.push(f);
  }
  const x: number[][] = kept.map(() => new Array<number>(FACTORS.length).fill(NaN));
  FACTORS.forEach((f, j) => {
    const idx: number[] = [];
    raws.forEach((r, i) => {
      if (r[f] !== undefined) idx.push(i);
    });
    const p = percentiles(
      idx.map((i) => kept[i]!),
      idx.map((i) => raws[i]![f]!),
    );
    idx.forEach((i, k) => {
      x[i]![j] = p[k]!;
    });
  });
  const y = new Array<number>(kept.length).fill(NaN);
  if (withLabel) {
    const idx: number[] = [];
    const rets: number[] = [];
    kept.forEach((code, i) => {
      const r = forwardReturn(index.get(code)!, t, calendar);
      if (!Number.isNaN(r)) {
        idx.push(i);
        rets.push(r);
      }
    });
    const p = percentiles(
      idx.map((i) => kept[i]!),
      rets,
    );
    idx.forEach((i, k) => {
      y[i] = p[k]!;
    });
  }
  return { d: t, codes: kept, x, y };
}
