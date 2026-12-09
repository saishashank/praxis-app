// D-1880: the take-or-skip model on published picks (meta-labelling: Chalkidis and Savani 2021, Lopez de Prado). SHADOW
// ONLY: nothing live reads the probability, no pick is skipped, resized or hidden. Pure functions; the thin loader and
// the nightly step are in ./metaLabelNight.ts.
//  - features of a pick at ITS night (stored values only, no later data): family (one-hot), rule version (index in the
//    sorted list of versions), regime label (one-hot), aim distance and stop distance as a share of the reference price
//    (the aim is volatility-scaled, so it stands in for the ATR % that is not stored on a pick), n_similar, the D-1876
//    relative 5-session return and turnover ratio, the ML1 percentile and the D-1882 US move when stored. A value that
//    was not stored for that night is missing (NaN), never filled from later data.
//  - label: the pick's closed result after costs is above zero.
//  - model: ./../scores/gbt.ts, 30 trees, depth 2, rate 0.1, minimum leaf 10, trained only on picks CLOSED before D
//    (exit date strictly before D). Fewer than 100 such picks: "waiting: N closed", no model.
import { FAMILIES } from "@/lib/agents/schema";
import { fitGbt, predictGbt, type GbtParams } from "@/lib/scores/gbt";

export const META_LABEL_JOB = "meta-label";
export const META_LABEL_VERSION = "META.v1";
export const META_MIN_CLOSED = 100; // threshold-ok: D-1880 closed picks needed before the model trains
export const META_TAKE_P = 0.5; // threshold-ok: D-1880 a pick is "taken" at p(take) of one half or more
export const META_PARAMS: GbtParams = { trees: 30, depth: 2, learningRate: 0.1, minLeaf: 10 }; // threshold-ok: D-1880
export const META_REGIMES = ["SHOCK", "RISK-OFF", "RISK-ON", "NEUTRAL"] as const; // threshold-ok: D-1866 regime labels
const PPM = 1_000_000; // threshold-ok: parts per million
const FULL = 100; // threshold-ok: percent base

/** A published pick at its night with everything the model may know about it. Missing values are null. */
export type MetaPick = {
  readonly d: string;
  readonly profile: string;
  readonly rank: number;
  readonly code: string;
  readonly family: string;
  readonly ruleVersion: string;
  readonly referenceMicro: bigint;
  readonly stopMicro: bigint;
  readonly aimMicro: bigint;
  readonly nSimilar: number;
  /** The regime label known at the pick's night (the row for that date or the latest before). */
  readonly regime: string | null;
  /** D-1876 relReturn(5) as a fraction, when stored for that night (not stored today: null). */
  readonly relReturn5: number | null;
  /** D-1876 turnoverRatio, when stored for that night (not stored today: null). */
  readonly turnover: number | null;
  /** ML1's percentile 0..100 of the code at that night, when the ml-shadow row exists. */
  readonly ml1: number | null;
  /** D-1882 US move in parts per million, when the overnight-gate row exists. */
  readonly usMovePpm: number | null;
};

export type ClosedMetaPick = MetaPick & {
  readonly exitD: string;
  /** The closed result after costs, micro units (the sign is the label). */
  readonly netMicro: bigint;
};

const dist = (a: bigint, b: bigint, ref: bigint): number =>
  ref > 0n ? Math.abs(Number(a - b)) / Number(ref) : NaN; // money-float-ok: a ratio feature, never a price
const orNaN = (v: number | null): number => (v === null ? NaN : v);

/** The sorted distinct rule versions (the ordinal of a version is its index here). */
export function ruleVersionsOf(picks: readonly { readonly ruleVersion: string }[]): string[] {
  return [...new Set(picks.map((p) => p.ruleVersion))].sort();
}

/** The feature row of a pick; the order is fixed (families, rule version, regimes, then the numbers). */
export function metaFeatures(p: MetaPick, ruleVersions: readonly string[]): number[] {
  const rv = ruleVersions.indexOf(p.ruleVersion);
  return [
    ...FAMILIES.map((f) => (p.family === f ? 1 : 0)),
    rv < 0 ? NaN : rv,
    ...META_REGIMES.map((g) => (p.regime === null ? NaN : p.regime === g ? 1 : 0)),
    dist(p.aimMicro, p.referenceMicro, p.referenceMicro),
    dist(p.referenceMicro, p.stopMicro, p.referenceMicro),
    p.nSimilar,
    orNaN(p.relReturn5),
    orNaN(p.turnover),
    orNaN(p.ml1),
    orNaN(p.usMovePpm),
  ];
}

/** The picks usable for training at night d: closed with an exit date strictly before d. */
export function closedBefore(closed: readonly ClosedMetaPick[], d: string): ClosedMetaPick[] {
  return closed.filter((p) => p.exitD < d);
}

export type MetaScoring =
  | { readonly status: "waiting"; readonly closed: number }
  | {
      readonly status: "scored";
      readonly closed: number;
      /** p(take) per new pick (0..1), in the order of `picks`. */
      readonly p: readonly number[];
    };

/** Train on the picks closed before d and score `picks`; "waiting: N closed" under 100 closed picks. Deterministic. */
export function scoreMeta(
  closed: readonly ClosedMetaPick[],
  picks: readonly MetaPick[],
  d: string,
): MetaScoring {
  const past = closedBefore(closed, d);
  if (past.length < META_MIN_CLOSED) return { status: "waiting", closed: past.length };
  const ordered = [...past].sort((a, b) =>
    a.d + a.profile + a.rank + a.code < b.d + b.profile + b.rank + b.code ? -1 : 1,
  );
  const versions = ruleVersionsOf(ordered);
  const model = fitGbt(
    ordered.map((p) => metaFeatures(p, versions)),
    ordered.map((p) => (p.netMicro > 0n ? 1 : 0)),
    META_PARAMS,
  );
  return {
    status: "scored",
    closed: past.length,
    p: picks.map((p) => Math.min(1, Math.max(0, predictGbt(model, metaFeatures(p, versions))))),
  };
}

/** "waiting: 37 closed" or "scored: 12 picks, 80 closed" (the night's one line). */
export function metaLine(s: MetaScoring, picks: number): string {
  return s.status === "waiting"
    ? `waiting: ${s.closed} closed`
    : `scored: ${picks} picks, ${s.closed} closed`;
}

/** The ppm integer stored for a probability (no float in the row). */
export const pToPpm = (p: number): number => Math.round(p * PPM);

// ---- report (pure, offline) ----

export type MetaOutcome = {
  /** The stored p(take) of the pick, 0..1. */
  readonly p: number;
  /** The pick's closed result after costs was above zero. */
  readonly win: boolean;
  readonly regime: string | null;
};

export type MetaBucket = {
  readonly n: number;
  readonly taken: number;
  /** Share of picks with p >= 0.5, whole percent (0 with no picks). */
  readonly coveragePct: number;
  /** Hit rate of all picks, whole percent; null with no picks. */
  readonly hitAllPct: number | null;
  /** Hit rate of the taken picks, whole percent; null when none was taken. */
  readonly hitTakenPct: number | null;
};

const pct = (k: number, n: number): number | null => (n === 0 ? null : Math.round((FULL * k) / n));

function bucket(rows: readonly MetaOutcome[]): MetaBucket {
  const took = rows.filter((r) => r.p >= META_TAKE_P);
  return {
    n: rows.length,
    taken: took.length,
    coveragePct: pct(took.length, rows.length) ?? 0,
    hitAllPct: pct(rows.filter((r) => r.win).length, rows.length),
    hitTakenPct: pct(took.filter((r) => r.win).length, took.length),
  };
}

/** Coverage against hit rate of taken vs all picks, overall and per regime (an unknown regime is "unknown"). */
export function metaLabelReport(rows: readonly MetaOutcome[]): {
  readonly all: MetaBucket;
  readonly byRegime: ReadonlyMap<string, MetaBucket>;
} {
  const groups = new Map<string, MetaOutcome[]>();
  for (const r of rows) {
    const k = r.regime ?? "unknown";
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return {
    all: bucket(rows),
    byRegime: new Map([...groups.keys()].sort().map((k) => [k, bucket(groups.get(k)!)])),
  };
}
