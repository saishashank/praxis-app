// D-1879: the extended feature rows of ML5 and ML6, SHADOW ONLY and OFFLINE (the nightly ML1 never calls this file).
// Columns = the six D-1867 factor ranks (exactly the ML1 row, `crossSection`) plus five more:
//   resMom   residual momentum (D-1877): the 63-session residual return against the ASX 200 (`residualMeasure`),
//            as a within-t percentile;
//   frog     information discreteness, "frog in the pan" (Da, Gurun and Warachka): sign(return over 252 sessions) x
//            (share of negative days - share of positive days) over the 252 daily returns, as a within-t percentile;
//   turnRet  turnover x 5-session return: `turnoverRatio` (D-1876) x the 5-session return, as a within-t percentile;
//   divMonth, reportMonth  the D-1878 calendar flags, 0 or 1 (not ranked).
// A column that cannot be computed for a code is NaN (the model treats it as missing). Label: ML5 = the ML1 label
// (within-t percentile of the 5-session forward return); ML6 = within-t percentile of the INDUSTRY-relative forward
// return (the return minus the median of the code's industry among the night's labelled codes when that industry has
// at least 5 of them, else minus the median of all; an unknown industry uses the median of all: the D-1876 rule).
// Every feature uses bars up to t and history known at t. Pure.
import type { CalendarRow } from "@/lib/data/calendar";
import type { ViewBar } from "@/lib/agents/decisionView";
import { MIN_INDUSTRY_PEERS, turnoverRatio } from "@/lib/agents/families/relative";
import { residualMeasure, type IndexCloses } from "@/lib/picks/residualMomentum";
import type { DayBar } from "@/lib/picks/shortlist";
import { calendarFlags, type CalendarHistory } from "./calendarFlags";
import {
  crossSection,
  forwardReturn,
  percentiles,
  type BarIndex,
  type CrossSection,
} from "./mlFeatures";
import { FACTORS } from "./universeScore";

const HISTORY = 260; // threshold-ok: D-1879 bars the extra features can use (252 + margin)
const FROG_N = 252; // threshold-ok: D-1879 sessions of the information-discreteness score
const RET_SHORT = 5; // threshold-ok: D-1879 sessions of the short return in turnover x return
const TURNOVER_BARS = 65; // threshold-ok: D-1879 bars turnoverRatio needs (5 + 60, D-1876)
const TWO = 2; // threshold-ok: middle pair of an even count

/** The extra columns after the six factor ranks. */
export const EXT_COLUMNS = ["resMom", "frog", "turnRet", "divMonth", "reportMonth"] as const;
export const EXT_WIDTH = FACTORS.length + EXT_COLUMNS.length;

/** Data the offline runner loads for ML5 and ML6 (never the nightly path). */
export type ExtraInputs = {
  /** ASX 200 closes by date (index points). */
  readonly indexCloses: IndexCloses;
  readonly history: CalendarHistory;
  /** Industry per code (instrument.industry); a code missing here has an unknown industry. */
  readonly industry: ReadonlyMap<string, string>;
};

export type LabelKind = "market" | "industry";

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / TWO);
  return s.length % TWO === 1 ? s[m]! : (s[m - 1]! + s[m]!) / TWO;
};

const c = (b: DayBar): number => Number(b.closeMicro); // money-float-ok: indicator only

/** sign(ret over 252 sessions) x (share of negative days - share of positive days); undefined with too few bars. */
export function frogInThePan(bars: readonly DayBar[]): number | undefined {
  const n = bars.length;
  if (n <= FROG_N || c(bars[n - 1 - FROG_N]!) <= 0) return undefined;
  const ret = c(bars[n - 1]!) / c(bars[n - 1 - FROG_N]!) - 1;
  let neg = 0;
  let pos = 0;
  for (let i = n - FROG_N; i < n; i += 1) {
    const prev = c(bars[i - 1]!);
    if (prev <= 0) return undefined;
    const r = c(bars[i]!) / prev - 1;
    if (r < 0) neg += 1;
    else if (r > 0) pos += 1;
  }
  return Math.sign(ret) * ((neg - pos) / FROG_N);
}

/** turnoverRatio (D-1876) x the 5-session return; undefined when either is missing. */
export function turnoverTimesReturn(bars: readonly DayBar[]): number | undefined {
  const n = bars.length;
  if (n < TURNOVER_BARS || n <= RET_SHORT || c(bars[n - 1 - RET_SHORT]!) <= 0) return undefined;
  const view: ViewBar[] = bars.slice(-TURNOVER_BARS).map((b) => ({
    d: b.d,
    open: b.openMicro,
    high: b.highMicro,
    low: b.lowMicro,
    close: b.closeMicro,
    volume: BigInt(Math.round(b.volume)),
  }));
  const ratio = turnoverRatio(view);
  if (ratio === null) return undefined;
  const ret = c(bars[n - 1]!) / c(bars[n - 1 - RET_SHORT]!) - 1;
  return (Number(ratio.num) / Number(ratio.den)) * ret;
}

function rankColumn(codes: readonly string[], raw: readonly (number | undefined)[]): number[] {
  const out = new Array<number>(codes.length).fill(NaN);
  const idx: number[] = [];
  raw.forEach((v, i) => {
    if (v !== undefined && Number.isFinite(v)) idx.push(i);
  });
  const p = percentiles(
    idx.map((i) => codes[i]!),
    idx.map((i) => raw[i]!),
  );
  idx.forEach((i, k) => {
    out[i] = p[k]!;
  });
  return out;
}

/** The industry-relative forward returns of the labelled codes (NaN stays NaN). */
export function industryRelative(
  codes: readonly string[],
  rets: readonly number[],
  industry: ReadonlyMap<string, string>,
): number[] {
  const labelled = rets.map((_, i) => i).filter((i) => !Number.isNaN(rets[i]!));
  if (labelled.length === 0) return rets.map(() => NaN);
  const broad = median(labelled.map((i) => rets[i]!));
  const groups = new Map<string, number[]>();
  for (const i of labelled) {
    const ind = industry.get(codes[i]!);
    if (ind === undefined || ind === "") continue;
    const list = groups.get(ind) ?? [];
    list.push(rets[i]!);
    groups.set(ind, list);
  }
  return rets.map((r, i) => {
    if (Number.isNaN(r)) return NaN;
    const ind = industry.get(codes[i]!);
    const list = ind === undefined || ind === "" ? undefined : groups.get(ind);
    const med = list !== undefined && list.length >= MIN_INDUSTRY_PEERS ? median(list) : broad;
    return r - med;
  });
}

/**
 * The cross-section of date t with the extended columns. The kept codes, the six factor columns and (for the market
 * label) the label equal `crossSection`; only columns are added, and for `labelKind` "industry" the label changes.
 */
export function crossSectionExt(
  index: BarIndex,
  codes: readonly string[],
  t: string,
  calendar: readonly CalendarRow[],
  withLabel: boolean,
  extra: ExtraInputs,
  labelKind: LabelKind,
): CrossSection {
  const base = crossSection(index, codes, t, calendar, withLabel && labelKind === "market");
  const res: (number | undefined)[] = [];
  const frog: (number | undefined)[] = [];
  const turn: (number | undefined)[] = [];
  const flags: { divMonth: number; reportMonth: number }[] = [];
  for (const code of base.codes) {
    const cb = index.get(code)!;
    const i = cb.at.get(t)!;
    const bars = cb.bars.slice(Math.max(0, i + 1 - HISTORY), i + 1);
    res.push(residualMeasure(bars, bars.length - 1, extra.indexCloses)?.rise);
    frog.push(frogInThePan(bars));
    turn.push(turnoverTimesReturn(bars));
    flags.push(calendarFlags(extra.history, code, t, calendar));
  }
  const rRes = rankColumn(base.codes, res);
  const rFrog = rankColumn(base.codes, frog);
  const rTurn = rankColumn(base.codes, turn);
  const x = base.x.map((row, i) => [
    ...row,
    rRes[i]!,
    rFrog[i]!,
    rTurn[i]!,
    flags[i]!.divMonth,
    flags[i]!.reportMonth,
  ]);
  let y: readonly number[] = base.y;
  if (withLabel && labelKind === "industry") {
    const rets = base.codes.map((code) => forwardReturn(index.get(code)!, t, calendar));
    const rel = industryRelative(base.codes, rets, extra.industry);
    const out = new Array<number>(base.codes.length).fill(NaN);
    const idx: number[] = [];
    rel.forEach((v, i) => {
      if (!Number.isNaN(v)) idx.push(i);
    });
    const p = percentiles(
      idx.map((i) => base.codes[i]!),
      idx.map((i) => rel[i]!),
    );
    idx.forEach((i, k) => {
      out[i] = p[k]!;
    });
    y = out;
  }
  return { d: t, codes: base.codes, x, y };
}
