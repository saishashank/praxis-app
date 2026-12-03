// D-1868: the walk-forward machine-learning ranker. SHADOW ONLY: nothing that trades, sizes, stops, alerts,
// publishes picks or feeds My portfolio reads its output.
//
// At night D the model is trained on past dates only, with a purge and an embargo so no label can overlap the
// scoring date: the last training date is D minus 10 sessions (its label ends on D minus 5, the embargo is 5 more
// sessions), and at most the last 120 training dates are used. Each U1/U2 company scored by D-1867 (not a price
// break) then gets a predicted forward-return percentile and a rank 0..100 among the night's scored companies.
import type { CalendarRow } from "@/lib/data/calendar";
import { fitGbt, predictGbt, type GbtModel } from "./gbt";
import {
  crossSection,
  firstBarDate,
  percentiles,
  sessionsBetween,
  type BarIndex,
  type CrossSection,
} from "./mlFeatures";
import { crossSectionExt, type ExtraInputs } from "./mlFeaturesExt";
import { ML_LIVE, type MlVariant } from "./mlVariants";

export const ML_MODEL_VERSION = "ML.v1"; // threshold-ok: D-1868 version of the feature set and the training rule
export const ML_TRAIN_DATES = 120; // threshold-ok: D-1868 at most this many training dates
export const ML_EMBARGO = 5; // threshold-ok: D-1868 sessions kept clear after the label window
export const ML_PURGE = 5; // threshold-ok: D-1868 the label window (5 sessions) of a training date never reaches D
const MIN_TRAIN_DATES = 20; // threshold-ok: D-1868 fewer training dates: no model tonight
const MIN_TRAIN_ROWS = 500; // threshold-ok: D-1868 fewer labelled rows: no model tonight
const MIN_SCORED = 10; // threshold-ok: D-1868 fewer companies to score: no ranking tonight
const FULL = 100; // threshold-ok: percent base

export type MlRanking = {
  readonly variant: string;
  readonly version: string;
  readonly trainDates: number;
  readonly trainRows: number;
  /** Rank 0..100 per code (100 = best predicted), rounded. */
  readonly ranks: ReadonlyMap<string, number>;
};

/** The training dates for night D among the sessions up to D: D - 10 sessions and earlier, the newest 120. */
export function trainingDates(sessions: readonly string[], d: string): string[] {
  const upto = sessions.filter((s) => s <= d);
  const lastIdx = upto.length - 1 - ML_PURGE - ML_EMBARGO;
  if (lastIdx < 0) return [];
  return upto.slice(Math.max(0, lastIdx - ML_TRAIN_DATES + 1), lastIdx + 1);
}

export type CrossCache = Map<string, CrossSection>;

/** Train on the dates before D and rank D's companies; null when there is too little history. */
export function trainAndRank(o: {
  variant?: MlVariant;
  d: string;
  codes: readonly string[];
  index: BarIndex;
  calendar: readonly CalendarRow[];
  /** Re-use of cross-sections between nights and variants (a date's features never depend on later bars). */
  cache?: CrossCache;
  /** D-1879: inputs of the extended features (ML5, ML6); loaded by the OFFLINE runner only, never the nightly path. */
  extra?: ExtraInputs;
}): { ranking: MlRanking; model: GbtModel } | null {
  const variant = o.variant ?? ML_LIVE;
  const first = firstBarDate(o.index);
  if (first === null) return null;
  const dates = trainingDates(sessionsBetween(first, o.d, o.calendar), o.d);
  if (dates.length < MIN_TRAIN_DATES) return null;
  const ext = variant.features === "ext";
  if (ext && o.extra === undefined) throw new Error(`${variant.id} needs the extra inputs`);
  const labelKind = variant.label ?? "market";
  const get = (t: string, label: boolean): CrossSection => {
    const k = `${t}|${label ? 1 : 0}${ext ? `|ext|${labelKind}` : ""}`;
    const hit = o.cache?.get(k);
    if (hit !== undefined) return hit;
    const cs = ext
      ? crossSectionExt(o.index, o.codes, t, o.calendar, label, o.extra!, labelKind)
      : crossSection(o.index, o.codes, t, o.calendar, label);
    o.cache?.set(k, cs);
    return cs;
  };
  const x: (readonly number[])[] = [];
  const y: number[] = [];
  for (const t of dates) {
    const cs = get(t, true);
    cs.x.forEach((row, i) => {
      if (!Number.isNaN(cs.y[i]!)) {
        x.push(row);
        y.push(cs.y[i]!);
      }
    });
  }
  if (x.length < MIN_TRAIN_ROWS) return null;
  const model = fitGbt(x, y, variant);
  const today = get(o.d, false);
  if (today.codes.length < MIN_SCORED) return null;
  const pct = percentiles(
    today.codes,
    today.x.map((row) => predictGbt(model, row)),
  );
  const ranks = new Map<string, number>();
  today.codes.forEach((c, i) => ranks.set(c, Math.round(pct[i]! * FULL)));
  return {
    model,
    ranking: {
      variant: variant.id,
      version: ML_MODEL_VERSION,
      trainDates: dates.length,
      trainRows: x.length,
      ranks,
    },
  };
}
