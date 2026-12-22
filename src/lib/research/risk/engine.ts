// D-1922: the ASX risk look engine (design 3.4 to 3.6). M1 (the machine check), Tier A (T2, P1b, S-move, L-fit), Tier B
// (V-long, V-range, R-regime, K-pairs, V-state, L-exit), the W0 fit and the Holm families. Unsigned outcomes only: no
// output carries a mean of signed returns, only rank correlations, coverage and touch shares, counts and differences of
// those or of volatility and traded-value ratios. Pure over the cross-sections of blocks.ts.
import type { Section } from "./blocks";
import { ERAS, WINDOWS } from "./windows";
import {
  benjaminiHochberg,
  holm,
  lowerBound,
  meanOf,
  pAbove,
  pBelow,
  summarise,
  upperBound,
  weightedQuantile,
  type BlockSummary,
} from "./stats";
import {
  bandRates,
  basketInside,
  drawBaskets,
  kpairsIndustry,
  kpairsRho,
  lexitValue,
  lfitValue,
  m1Value,
  pairsOf,
  partialValue,
  rangeWidth,
  smoveRows,
  t2Ratios,
  t2Value,
  topFiveBasket,
  vstateValue,
  BASKET_SIZE,
} from "./values";

export { rangeWidth as riskRange };

export const M1_ALPHA = 0.0025; // threshold-ok: design 3.4
export const M1_BOUND = 0.4; // threshold-ok: design 3.4
export const M1_ERA_MIN = 0.3; // threshold-ok: design 3.4
export const TIER_A_ALPHA = 0.025; // threshold-ok: design 3.5
export const TIER_B_ALPHA = 0.015; // threshold-ok: design 3.6
export const COVER_LO = 0.74; // threshold-ok: design 3.5
export const COVER_HI = 0.86; // threshold-ok: design 3.5
export const TOP5_T2 = [0.7, 0.9] as const; // threshold-ok: design 3.5 T2
export const TOP5_BASKET = [0.65, 0.95] as const; // threshold-ok: design 3.5 P1b
export const SMOVE_BOUND = 0.1; // threshold-ok: design 3.5 S-move
export const SMOVE_STABLE = 0.1; // threshold-ok: design 3.5 S-move
export const LFIT_BOUND = 0.95; // threshold-ok: design 3.5 L-fit
export const V_BOUND = 0.05; // threshold-ok: design 3.6
export const REGIME_BOUND = Math.log(1.15); // threshold-ok: design 3.6 R-regime
export const RHO_BOUND = 0.15; // threshold-ok: design 3.6 K-pairs
export const INDUSTRY_BOUND = 0.05; // threshold-ok: design 3.6 K-pairs
export const VSTATE_BOUND = 0.05; // threshold-ok: design 3.6 V-state
export const LEXIT_BOUND = -0.1; // threshold-ok: design 3.6 L-exit
export const MIN_BLOCKS = 40; // threshold-ok: design 3.5 S-move, applied to every test
export const QUANTILE = 0.8; // threshold-ok: design 3.5, the 0.80 quantile

export const TIER_A = ["T2", "P1b", "S-move", "L-fit"] as const;
export const TIER_B_CORE = ["V-long", "V-range", "R-regime", "K-pairs"] as const;
export const TIER_B_EXTRA = ["V-state", "L-exit"] as const;

export type Verdict = "PASS" | "FAIL" | "HARM" | "INCONCLUSIVE";

/** What a test prints. No field can hold a mean return. */
export type TestResult = {
  readonly id: string;
  readonly blocks: number;
  readonly names: number;
  /** The block mean of the test's statistic (a correlation, a share, or a difference of these or of log ratios). */
  readonly statistic: number | null;
  readonly se: number | null;
  readonly lag1: number | null;
  /** One-sided p against the design's bar; Holm and BH adjusted inside the tier. */
  readonly p: number;
  readonly pHolm: number;
  readonly pBH: number;
  /** One-sided bounds at the Holm level of the test. */
  readonly lower: number | null;
  readonly upper: number | null;
  readonly verdict: Verdict;
  readonly checks: Readonly<Record<string, number | boolean | string | readonly number[] | null>>;
};

type Draft = {
  id: string;
  summary: BlockSummary;
  /** Blocks to print when the summary's count is not it (R-regime: df + 1). */
  blocks?: number;
  names: number;
  p: number;
  minBlocks: number;
  /** Point conditions beside the test; all must hold. */
  conditions: boolean;
  harm?: (alpha: number) => boolean;
  checks: TestResult["checks"];
  /** The bounds, when the test is not about the block mean alone. */
  bounds?: (alpha: number) => { lower: number | null; upper: number | null };
};

/** `voided`: tests whose placebo failed; they read INCONCLUSIVE with p = 1 and still count in m. */
export function decide(
  drafts: readonly Draft[],
  alpha: number,
  voided: readonly string[] = [],
): TestResult[] {
  const inconclusive = drafts.map((d) => d.summary.blocks < d.minBlocks || voided.includes(d.id));
  const ps = drafts.map((d, i) => (inconclusive[i] ? 1 : d.p));
  const { adjusted, level } = holm(ps, alpha);
  const bh = benjaminiHochberg(ps);
  return drafts.map((d, i) => {
    const a = level[i]!;
    const passed = adjusted[i]! <= alpha && d.conditions;
    const b = d.bounds?.(a) ?? {
      lower: lowerBound(d.summary, a),
      upper: upperBound(d.summary, a),
    };
    const none = inconclusive[i]!;
    const finite = (x: number | null): number | null =>
      x !== null && Number.isFinite(x) ? x : null;
    return {
      id: d.id,
      blocks: d.blocks ?? d.summary.blocks,
      names: d.names,
      statistic: d.summary.blocks === 0 ? null : d.summary.mean,
      se: d.summary.blocks < 2 ? null : d.summary.se,
      lag1: d.summary.blocks < 2 ? null : d.summary.lag1,
      p: ps[i]!,
      pHolm: adjusted[i]!,
      pBH: bh[i]!,
      lower: none ? null : finite(b.lower),
      upper: none ? null : finite(b.upper),
      verdict: none ? "INCONCLUSIVE" : d.harm?.(a) ? "HARM" : passed ? "PASS" : "FAIL",
      checks: d.checks,
    };
  });
}

const values = (
  secs: readonly Section[],
  f: (s: Section) => number | null,
): { xs: number[]; secs: Section[] } => {
  const xs: number[] = [];
  const used: Section[] = [];
  for (const s of secs) {
    const v = f(s);
    if (v !== null) {
      xs.push(v);
      used.push(s);
    }
  }
  return { xs, secs: used };
};

const namesIn = (secs: readonly Section[]): number => secs.reduce((a, s) => a + s.rows.length, 0);

// ---- M1 ---------------------------------------------------------------------------------------------------------

export type M1Result = TestResult & {
  readonly eraMeans: Readonly<Record<string, number | null>>;
};

/** `eras` is on for the W1 verdict; the W0 development leg has no era rule. */
export function runM1(
  secs: readonly Section[],
  o: { eras: boolean; minBlocks?: number },
): M1Result {
  const v = values(secs, (s) => m1Value(s, null));
  const summary = summarise(v.xs);
  const eraMeans: Record<string, number | null> = {};
  for (const e of ERAS) {
    const xs = v.xs.filter((_, i) => v.secs[i]!.d >= e.from && v.secs[i]!.d <= e.to);
    eraMeans[e.id] = xs.length === 0 ? null : meanOf(xs);
  }
  const erasOk = !o.eras || Object.values(eraMeans).every((m) => m !== null && m >= M1_ERA_MIN);
  const p = pAbove(summary.mean, summary.se, summary.blocks - 1, M1_BOUND);
  const [r] = decide(
    [
      {
        id: "M1",
        summary,
        names: namesIn(v.secs),
        p,
        minBlocks: o.minBlocks ?? MIN_BLOCKS,
        conditions: erasOk,
        checks: { erasOk },
      },
    ],
    M1_ALPHA,
  );
  return { ...r!, eraMeans };
}

// ---- Tier A -----------------------------------------------------------------------------------------------------

export type Constants = {
  /** T2: the 0.80 quantile of |R20| / (sigma60 sqrt 20) on W0. */
  readonly q: number;
  /** P1b: the same for the seeded five-name baskets. */
  readonly qBasket: number;
  /** S-move: the W0 terciles of k and the three bands' W0 touch rates (lowest k first). */
  readonly edges: readonly [number, number];
  readonly rates: readonly [number, number, number];
  /** W0 blocks with 20 names in every band; the rates are not readable below the block floor. */
  readonly smoveBlocks: number;
  /** K-pairs: the W0 thirds of the night's-five mean trailing correlation. */
  readonly linkThirds: readonly [number, number];
};

const equivalence = (s: BlockSummary): number =>
  Math.max(
    pAbove(s.mean, s.se, s.blocks - 1, COVER_LO),
    pBelow(s.mean, s.se, s.blocks - 1, COVER_HI),
  );

const narrow = (s: BlockSummary) => (alpha: number) => upperBound(s, alpha) < COVER_LO;

const within = (x: number | null, range: readonly [number, number]): boolean =>
  x !== null && x >= range[0] && x <= range[1];

function t2Draft(secs: readonly Section[], q: number, minBlocks: number): Draft {
  const v = values(secs, (s) => t2Value(s, q));
  const summary = summarise(v.xs);
  let inside = 0;
  let n = 0;
  for (const s of v.secs)
    for (const sv of s.survivors.filter((x) => x.rank < BASKET_SIZE)) {
      const r = sv.row;
      if (r?.sigma60 == null || r.absR20 === null) continue;
      n += 1;
      if (r.absR20 <= rangeWidth(q, r.sigma60)) inside += 1;
    }
  const top5 = n === 0 ? null : inside / n;
  return {
    id: "T2",
    summary,
    names: namesIn(v.secs),
    p: equivalence(summary),
    minBlocks,
    conditions: within(top5, TOP5_T2),
    harm: narrow(summary),
    checks: { q, top5Coverage: top5, top5Names: n },
  };
}

function basketDraft(secs: readonly Section[], q: number, minBlocks: number): Draft {
  const xs: number[] = [];
  const top: boolean[] = [];
  let n = 0;
  for (const s of secs) {
    const b = drawBaskets(s);
    if (b.length === 0) continue;
    xs.push(b.filter((x) => basketInside(x, q)).length / b.length);
    n += b.length;
    const five = topFiveBasket(s);
    if (five !== null) top.push(basketInside(five, q));
  }
  const summary = summarise(xs);
  const top5 = top.length === 0 ? null : top.filter(Boolean).length / top.length;
  return {
    id: "P1b",
    summary,
    names: n,
    p: equivalence(summary),
    minBlocks,
    conditions: within(top5, TOP5_BASKET),
    harm: narrow(summary),
    checks: { qBasket: q, top5Coverage: top5, top5Baskets: top.length },
  };
}

function smoveDraft(secs: readonly Section[], c: Constants, minBlocks: number): Draft {
  const rates: [number, number, number][] = [];
  let n = 0;
  for (const s of secs) {
    const r = bandRates(s, c.edges, null);
    if (r === null) continue;
    rates.push(r);
    n += smoveRows(s).length;
  }
  const summary = summarise(rates.map((r) => r[0] - r[2]));
  const band = [0, 1, 2].map((i) => meanOf(rates.map((r) => r[i]!)));
  const ordered = rates.length > 0 && band[0]! > band[1]! && band[1]! > band[2]!;
  const stable =
    rates.length > 0 && band.every((x, i) => Math.abs(x - c.rates[i]!) <= SMOVE_STABLE);
  return {
    id: "S-move",
    summary,
    names: n,
    p: pAbove(summary.mean, summary.se, summary.blocks - 1, SMOVE_BOUND),
    // too few W0 blocks to have estimated the band rates: no reading
    minBlocks: c.smoveBlocks < minBlocks ? Number.POSITIVE_INFINITY : minBlocks,
    conditions: ordered && stable,
    checks: { bandRates: rates.length === 0 ? null : band, ordered, stable },
  };
}

function lfitDraft(secs: readonly Section[], minBlocks: number): Draft {
  const v = values(secs, lfitValue);
  const summary = summarise(v.xs);
  return {
    id: "L-fit",
    summary,
    names: namesIn(v.secs),
    p: pAbove(summary.mean, summary.se, summary.blocks - 1, LFIT_BOUND),
    minBlocks,
    conditions: true,
    checks: {},
  };
}

export function runTierA(
  secs: readonly Section[],
  c: Constants,
  o: { minBlocks?: number; voided?: readonly string[] } = {},
): TestResult[] {
  const min = o.minBlocks ?? MIN_BLOCKS;
  return decide(
    [
      t2Draft(secs, c.q, min),
      basketDraft(secs, c.qBasket, min),
      smoveDraft(secs, c, min),
      lfitDraft(secs, min),
    ],
    TIER_A_ALPHA,
    o.voided,
  );
}

// ---- Tier B -----------------------------------------------------------------------------------------------------

/** Proof that the Stage 1 hash matched: only the gate makes it. R-regime reads W0 outcomes and refuses without it. */
export type Stage1Proof = { readonly kind: "stage1-proof"; readonly sha: string };

const meanDraft = (
  id: string,
  secs: readonly Section[],
  f: (s: Section) => number | null,
  bound: number,
  minBlocks: number,
  above = true,
): Draft => {
  const v = values(secs, f);
  const summary = summarise(v.xs);
  const p = above ? pAbove : pBelow;
  return {
    id,
    summary,
    names: namesIn(v.secs),
    p: p(summary.mean, summary.se, summary.blocks - 1, bound),
    minBlocks,
    conditions: true,
    checks: {},
  };
};

/** The block values of R-regime: ln of the cross-sectional mean next-20 volatility, and the risk-off indicator. */
export function regimeBlocks(
  secs: readonly Section[],
): { readonly d: string; readonly value: number; readonly off: boolean }[] {
  const out: { d: string; value: number; off: boolean }[] = [];
  for (const s of secs) {
    const off = s.regime === "RISK-OFF" || s.regime === "SHOCK";
    if (!off && s.regime !== "RISK-ON") continue;
    const vols = s.rows.filter((r) => r.realised !== null).map((r) => r.realised!);
    const m = meanOf(vols);
    if (vols.length > 0 && m > 0) out.push({ d: s.d, value: Math.log(m), off });
  }
  return out;
}

/** OLS of the block value on the risk-off indicator over the ordered series, residual lag-1 inflation, df n - 2. */
export function regimeFit(blocks: readonly { value: number; off: boolean }[]): {
  diff: number;
  se: number;
  df: number;
  lag1: number;
} | null {
  const on = blocks.filter((b) => b.off).map((b) => b.value);
  const rest = blocks.filter((b) => !b.off).map((b) => b.value);
  if (on.length < 2 || rest.length < 2) return null;
  const [m1, m0] = [meanOf(on), meanOf(rest)];
  const resid = blocks.map((b) => b.value - (b.off ? m1 : m0));
  const s = summarise(resid);
  const df = blocks.length - 2;
  const s2 = resid.reduce((a, r) => a + r * r, 0) / df;
  const factor =
    s.lag1 > 0 ? Math.sqrt((1 + Math.min(s.lag1, 0.99)) / (1 - Math.min(s.lag1, 0.99))) : 1; // threshold-ok: as stats.inflation
  return {
    diff: m1 - m0,
    se: Math.sqrt(s2 * (1 / on.length + 1 / rest.length)) * factor,
    df,
    lag1: s.lag1,
  };
}

function regimeDraft(pooled: readonly Section[], proof: Stage1Proof, minBlocks: number): Draft {
  if (proof?.kind !== "stage1-proof" || !proof.sha)
    throw new Error("refused: R-regime reads W0 outcomes only after the Stage 1 hash matches");
  const blocks = regimeBlocks(pooled);
  const fit = regimeFit(blocks);
  const recent = regimeFit(blocks.filter((b) => b.d >= WINDOWS.w1.from));
  const df = fit?.df ?? 0;
  const summary: BlockSummary = {
    blocks: fit === null || recent === null ? 0 : df + 1,
    mean: fit?.diff ?? 0,
    sd: 0,
    lag1: fit?.lag1 ?? 0,
    se: fit?.se ?? 0,
  };
  const agrees = recent !== null && recent.diff > 0;
  return {
    id: "R-regime",
    summary,
    blocks: blocks.length,
    names: blocks.length,
    p: fit === null ? 1 : pAbove(fit.diff, fit.se, fit.df, REGIME_BOUND),
    minBlocks,
    conditions: agrees,
    checks: {
      riskOffBlocks: blocks.filter((b) => b.off).length,
      riskOnBlocks: blocks.filter((b) => !b.off).length,
      recentDifference: recent?.diff ?? null,
      recentAgrees: agrees,
    },
  };
}

function kpairsDraft(secs: readonly Section[], minBlocks: number): Draft {
  const rho: number[] = [];
  const diff: number[] = [];
  let n = 0;
  for (const s of secs) {
    const pairs = pairsOf(s);
    const r = kpairsRho(s, pairs, null);
    const d = kpairsIndustry(s, pairs, null);
    if (r === null || d === null) continue;
    rho.push(r);
    diff.push(d);
    n += pairs.next.length;
  }
  const a = summarise(rho);
  const b = summarise(diff);
  return {
    id: "K-pairs",
    summary: a,
    names: n,
    p: Math.max(
      pAbove(a.mean, a.se, a.blocks - 1, RHO_BOUND),
      pAbove(b.mean, b.se, b.blocks - 1, INDUSTRY_BOUND),
    ),
    minBlocks,
    conditions: true,
    checks: { industryDifference: diff.length === 0 ? null : b.mean, industrySe: b.se },
  };
}

export type TierBInput = {
  /** W1 blocks. */
  readonly secs: readonly Section[];
  /** W0 and W1 blocks, for R-regime only. */
  readonly pooled: readonly Section[];
  readonly proof: Stage1Proof;
  /** The tests hashed into Stage 1, in order; m is their number. */
  readonly tests: readonly string[];
  readonly minBlocks?: number;
  readonly voided?: readonly string[];
};

export function runTierB(i: TierBInput): TestResult[] {
  const min = i.minBlocks ?? MIN_BLOCKS;
  const make: Record<string, () => Draft> = {
    "V-long": () =>
      meanDraft("V-long", i.secs, (s) => partialValue(s, null, "vLong"), V_BOUND, min),
    "V-range": () =>
      meanDraft("V-range", i.secs, (s) => partialValue(s, null, "vRange"), V_BOUND, min),
    "R-regime": () => regimeDraft(i.pooled, i.proof, min),
    "K-pairs": () => kpairsDraft(i.secs, min),
    "V-state": () => meanDraft("V-state", i.secs, (s) => vstateValue(s, null), VSTATE_BOUND, min),
    "L-exit": () =>
      meanDraft("L-exit", i.secs, (s) => lexitValue(s, null), LEXIT_BOUND, min, false),
  };
  return decide(
    i.tests.map((id) => {
      const f = make[id];
      if (f === undefined) throw new Error(`unknown Tier B test ${id}`);
      return f();
    }),
    TIER_B_ALPHA,
    i.voided,
  );
}

// ---- the W0 fit --------------------------------------------------------------------------------------------------

/** Quantile with every block given equal total weight. */
function blockQuantile(groups: readonly (readonly number[])[], q: number): number {
  const values_: number[] = [];
  const weights: number[] = [];
  for (const g of groups)
    for (const v of g) {
      values_.push(v);
      weights.push(1 / g.length);
    }
  return weightedQuantile(values_, weights, q);
}

export type FitResult = {
  readonly constants: Constants;
  /** Block standard deviations of the statistics on W0; no means of Tier B. */
  readonly blockSd: Readonly<Record<string, number | null>>;
  readonly usableBlocks: Readonly<Record<string, number>>;
};

/**
 * The W0 constants and block standard deviations (never R-regime). `extra` adds V-state and L-exit.
 */
export function fitW0(secs: readonly Section[], o: { extra: boolean }): FitResult {
  const q = blockQuantile(
    secs.map(t2Ratios).filter((g) => g.length > 0),
    QUANTILE,
  );
  const basketGroups = secs
    .map((s) =>
      drawBaskets(s)
        .filter((b) => b.sigma > 0)
        .map((b) => b.absR20 / rangeWidth(1, b.sigma)),
    )
    .filter((g) => g.length > 0);
  const qBasket = blockQuantile(basketGroups, QUANTILE);
  const kGroups = secs.map((s) => smoveRows(s).map((x) => x.k!)).filter((g) => g.length > 0);
  const edges: [number, number] = [blockQuantile(kGroups, 1 / 3), blockQuantile(kGroups, 2 / 3)];
  const bands = secs.flatMap((s) => {
    const r = bandRates(s, edges, null);
    return r === null ? [] : [r];
  });
  const link = secs.flatMap((s) => {
    const top = s.survivors.filter((x) => x.rank < BASKET_SIZE && x.trailing !== null);
    const corr = pairsOf({ ...s, survivors: top }).trailing;
    return corr.length === 0 ? [] : [meanOf(corr)];
  });
  const linkThirds: [number, number] = [
    weightedQuantile(
      link,
      link.map(() => 1),
      1 / 3,
    ),
    weightedQuantile(
      link,
      link.map(() => 1),
      2 / 3,
    ),
  ];
  const constants: Constants = {
    q,
    qBasket,
    edges,
    rates: [0, 1, 2].map((i) => meanOf(bands.map((r) => r[i]!))) as [number, number, number],
    smoveBlocks: bands.length,
    linkThirds,
  };
  const series: Record<string, number[]> = {
    M1: values(secs, (s) => m1Value(s, null)).xs,
    T2: values(secs, (s) => t2Value(s, q)).xs,
    P1b: secs.flatMap((s) => {
      const b = drawBaskets(s);
      return b.length === 0 ? [] : [b.filter((x) => basketInside(x, qBasket)).length / b.length];
    }),
    "S-move": bands.map((r) => r[0] - r[2]),
    "L-fit": values(secs, lfitValue).xs,
    "V-long": values(secs, (s) => partialValue(s, null, "vLong")).xs,
    "V-range": values(secs, (s) => partialValue(s, null, "vRange")).xs,
    "K-pairs-rank": values(secs, (s) => kpairsRho(s, pairsOf(s), null)).xs,
    "K-pairs-industry": values(secs, (s) => kpairsIndustry(s, pairsOf(s), null)).xs,
  };
  if (o.extra) {
    series["V-state"] = values(secs, (s) => vstateValue(s, null)).xs;
    series["L-exit"] = values(secs, (s) => lexitValue(s, null)).xs;
  }
  const blockSd: Record<string, number | null> = {};
  const usableBlocks: Record<string, number> = {};
  for (const [k, xs] of Object.entries(series)) {
    blockSd[k] = xs.length < 2 ? null : summarise(xs).sd;
    usableBlocks[k] = xs.length;
  }
  return { constants, blockSd, usableBlocks };
}
