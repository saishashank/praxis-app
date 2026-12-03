// D-1868: the offline walk-forward evaluation of every registered variant (never run nightly). For each night
// in a span the variant is trained on the dates before it (purge and embargo as the live ranker), ranks that
// night's companies, and the realised 5-session returns give the night's spread (top fifth minus bottom fifth).
// A variant's score is the mean spread, its Sharpe ratio (mean / sd of the nightly spreads, per night) and the
// deflated Sharpe ratio with nTrials = the registry length. Nights that sit less than 5 sessions apart overlap in
// their return windows, so the caller should space the nights (5 sessions apart is independent).
import type { CalendarRow } from "@/lib/data/calendar";
import type { DayBar } from "@/lib/picks/shortlist";
import { deflatedSharpe, seriesStats } from "./deflatedSharpe";
import { forwardReturn, indexBars } from "./mlFeatures";
import type { ExtraInputs } from "./mlFeaturesExt";
import { trainAndRank, type CrossCache } from "./mlRanker";
import { ML_VARIANTS, type MlVariant } from "./mlVariants";

const FIFTH = 5; // threshold-ok: D-1868 the top and bottom fifth
const MIN_POOL = 10; // threshold-ok: D-1868 companies a night needs (as D-1867)

export type VariantResearch = {
  readonly id: string;
  readonly nights: number;
  readonly meanSpread: number;
  readonly sharpe: number;
  readonly deflatedSharpe: number;
};

export type ResearchResult = {
  readonly nTrials: number;
  readonly varSharpe: number;
  readonly variants: readonly VariantResearch[];
};

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

export function walkForwardResearch(o: {
  codes: readonly string[];
  /** Adjusted bars, oldest first. The labels read bars after a night, so pass only nights that have finished. */
  bars: ReadonlyMap<string, readonly DayBar[]>;
  calendar: readonly CalendarRow[];
  nights: readonly string[];
  variants?: readonly MlVariant[];
  /** D-1879: inputs of ML5 and ML6 (index closes, calendar history, industries); required when one of them runs. */
  extra?: ExtraInputs;
}): ResearchResult {
  const variants = o.variants ?? ML_VARIANTS;
  const index = indexBars(o.bars);
  const cache: CrossCache = new Map();
  const series = variants.map((v) => {
    const spreads: number[] = [];
    for (const d of o.nights) {
      const r = trainAndRank({
        variant: v,
        d,
        codes: o.codes,
        index,
        calendar: o.calendar,
        cache,
        extra: o.extra,
      });
      if (r === null) continue;
      const rows: { code: string; rank: number; ret: number }[] = [];
      for (const [code, rank] of r.ranking.ranks) {
        const ret = forwardReturn(index.get(code)!, d, o.calendar);
        if (!Number.isNaN(ret)) rows.push({ code, rank, ret });
      }
      if (rows.length < MIN_POOL) continue;
      rows.sort((a, b) => b.rank - a.rank || (a.code < b.code ? -1 : 1));
      const k = Math.floor(rows.length / FIFTH);
      spreads.push(
        mean(rows.slice(0, k).map((x) => x.ret)) - mean(rows.slice(-k).map((x) => x.ret)),
      );
    }
    return { id: v.id, spreads, stats: seriesStats(spreads) };
  });
  const sharpes = series.map((s) => s.stats.sharpe);
  const m = sharpes.length > 0 ? mean(sharpes) : 0;
  const varSharpe =
    sharpes.length > 1 ? sharpes.reduce((a, b) => a + (b - m) ** 2, 0) / (sharpes.length - 1) : 0;
  const nTrials = ML_VARIANTS.length;
  return {
    nTrials,
    varSharpe,
    variants: series.map((s) => ({
      id: s.id,
      nights: s.stats.n,
      meanSpread: s.stats.mean,
      sharpe: s.stats.sharpe,
      deflatedSharpe: deflatedSharpe({
        sharpe: s.stats.sharpe,
        n: s.stats.n,
        skew: s.stats.skew,
        kurt: s.stats.kurt,
        nTrials,
        varSharpe,
      }),
    })),
  };
}
