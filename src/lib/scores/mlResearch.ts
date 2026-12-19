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
import { probabilityOfBacktestOverfitting, type PboResult } from "@/lib/stats/pbo";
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

// D-1887: the label-horizon sweep. The same walk-forward is run for each label horizon (sessions the label looks
// ahead) with purge and embargo set to at least the horizon, so a longer label never leaks into its own training
// window. The sweep reports the deflated Sharpe ratio per horizon and, across the horizons, the probability of
// backtest overfitting (Bailey, Borwein, Lopez de Prado, Zhu 2015). The real harness takes its label horizon from
// `forwardReturn` (5 sessions); the sweep therefore works through an injected `evaluate(spec)` so a caller can wire
// the harness (or a stub) without this file changing `walkForwardResearch`. Offline, shadow, adds nothing live.
export const LABEL_HORIZONS = [3, 5, 10, 20] as const; // threshold-ok: D-1887 sessions
const SWEEP_PBO_MIN_VARIANTS = 2; // threshold-ok: D-1887 four horizons are fewer than the default five variants

export type HorizonSpec = {
  readonly horizon: number;
  /** Sessions purged before each night's training window: at least the horizon. */
  readonly purge: number;
  /** Sessions embargoed after a validation night: at least the horizon. */
  readonly embargo: number;
};

export type HorizonEvaluation = {
  readonly sharpe: number;
  readonly deflatedSharpe: number;
  /** The night-by-night spreads of the run, aligned across horizons by night. */
  readonly series: readonly number[];
};

export type HorizonSweepResult = {
  readonly horizons: readonly (HorizonSpec & {
    readonly nights: number;
    readonly sharpe: number;
    readonly deflatedSharpe: number;
  })[];
  /** PBO over the per-night series of the horizons (cut to the shortest series). */
  readonly pbo: PboResult;
};

export function horizonSweep(o: {
  evaluate: (spec: HorizonSpec) => HorizonEvaluation;
  horizons?: readonly number[];
  /** Blocks of the PBO split (even; default as `pbo.ts`). */
  pboBlocks?: number;
}): HorizonSweepResult {
  const hs = o.horizons ?? LABEL_HORIZONS;
  const runs = hs.map((horizon) => {
    const spec: HorizonSpec = { horizon, purge: horizon, embargo: horizon };
    return { spec, ev: o.evaluate(spec) };
  });
  const T = runs.length === 0 ? 0 : Math.min(...runs.map((r) => r.ev.series.length));
  const matrix: number[][] = [];
  for (let t = 0; t < T; t += 1) matrix.push(runs.map((r) => r.ev.series[t]!));
  return {
    horizons: runs.map((r) => ({
      ...r.spec,
      nights: r.ev.series.length,
      sharpe: r.ev.sharpe,
      deflatedSharpe: r.ev.deflatedSharpe,
    })),
    pbo: probabilityOfBacktestOverfitting(matrix, {
      blocks: o.pboBlocks,
      minVariants: SWEEP_PBO_MIN_VARIANTS,
    }),
  };
}
