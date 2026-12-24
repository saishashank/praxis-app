// D-1922: the two pre-registration stages of the risk look (design 3.0). Stage 0 names every W0 statistic and every
// rule before any W0 value exists; Stage 1 adds the constants fitted on W0 before any W1 value exists. The commands
// write drafts only: the sha256 files are made and pushed by hand.
import {
  ADV_SESSIONS,
  LIQUIDITY_DAY_MULTIPLE,
  LIQUIDITY_PARCEL_AUD,
  LIQUIDITY_ADV_MULTIPLE,
  MIN_CODES,
  MIN_OUTCOME_BARS,
  SIGMA_BARS,
} from "./blocks";
import * as E from "./engine";
import { SEED_MEAN_Z, SEED_PASS_MIN, SEEDS } from "./stats";
import { BASKET_SIZE, BASKETS, MIN_BAND, MIN_SURVIVORS } from "./values";
import { BLOCK, ERAS, WINDOWS } from "./windows";

export const SOURCE_FILES = [
  "src/lib/research/risk/stats.ts",
  "src/lib/research/risk/windows.ts",
  "src/lib/research/risk/data.ts",
  "src/lib/research/risk/kit.ts",
  "src/lib/research/risk/blocks.ts",
  "src/lib/research/risk/values.ts",
  "src/lib/research/risk/engine.ts",
  "src/lib/research/risk/placebo.ts",
  "src/lib/research/risk/prereg.ts",
  "src/lib/research/risk/gate.ts",
  "src/lib/research/risk/cli.ts",
  "scripts/research/risk/appKit.ts",
  "scripts/research/risk/engine.mjs",
  "scripts/research/risk/run.mjs",
  "src/lib/picks/shortlist.ts",
  "src/lib/picks/volSizing.ts",
  "src/lib/data/universe/tiers.mjs",
  "src/lib/data/adjustBars.ts",
  "src/lib/agents/regime.ts",
  "src/lib/agents/params.ts",
  "src/lib/cortex/angles/d1.ts",
  "src/lib/cortex/angles/d2.ts",
  "src/lib/cortex/angles/d4.ts",
  "src/lib/stats/studentT.ts",
  "src/lib/research/in/engine.ts",
  "src/lib/research/lineages/cxa003.ts",
  "src/lib/research/lineages/sectorIc.ts",
] as const;

/** Definitions the design left open, fixed here before any value. */
export const CHOICES: readonly string[] = [
  "Prices are the extract's split-adjusted columns (not adjclose): dividends are not added back. Volume is as stored.",
  "A break is the app's D-1863 rule on split-adjusted closes and volume, with no listed split accepted as an explanation.",
  "A code with a break in the 60 sessions to D or in the outcome block is dropped for that block; A-D4-08 also needs no break in 252 sessions, A-D2-04 in 20; the SL.v1 selection leaves out codes with a break in the last 200 bars.",
  "Block phase: D = first W1 session + 20k, extended back over W0; a block counts in a window when D and D+20 are both in it. The pooled R-regime series also holds the one block that straddles the two.",
  "The 60-session estimate and its return count are bars of the code (dailyVol60 of the app). Basket and pair returns need a bar on every one of the 61 sessions.",
  "Realised volatility: sqrt(sum of squared close-to-close returns of the bars in D+1 to D+20 / 20), at least 18 bars.",
  "R20: open of the D+1 session to the last close at or before D+20; no D+1 bar with an open, or fewer than 18 bars, means no R20.",
  "Quantiles q and q_b: every W0 block has total weight 1; the value is the smallest one reaching 80 % of the weight.",
  "A block's statistic needs at least 10 names; every test needs at least 40 usable blocks, else INCONCLUSIVE (p = 1, still counted in m).",
  "Holm inside each tier; a test passes when its adjusted p is at or below the tier alpha and its point conditions hold. Bounds are printed at the test's own Holm level.",
  "HARM (T2, P1b): the upper bound of coverage at the test's Holm level is below 0.74; it overrides FAIL.",
  "T2 and P1b: the top-five coverage condition is part of PASS. T2 pools every (block, name) of the first five survivors.",
  "P1b: the pool is survivors with 60 complete returns and an R20; a block needs 10; seed = sha256(basket|D|index|k), drawn without replacement.",
  "S-move: bands are k <= first W0 tercile, <= second, above (terciles with blocks weighted equally); band rates are block means; high and low from the D+1 open through D+20.",
  "L-fit: ADV20 = mean close x volume of the 20 sessions to D (a missing bar is zero); the claim's 20-session average is used, not A-D2-03's 60-session median.",
  "R-regime: OLS on the risk-off indicator over the included blocks in order, residual lag-1 inflation, df = n - 2; regime = the app's AGT-101 state on the ASX 200 closes from 2000 (unknown until warmed up, about 2005).",
  "K-pairs: pair correlations are Pearson; next-20 needs 18 common returns; industry = the extract's static list, codes with no group left out of the difference.",
  "K-pairs link thirds: the W0 thirds of the mean trailing correlation among the night's first five survivors.",
  "V-state: fifths by the A-D1-06 value (lookback 252); L-exit: A-D2-10 at ratio 0.5 for 5 sessions, ADV60 = median of the last 60 bars, next-20 median over sessions (a missing bar is zero).",
  "Placebo z = mean / inflated se of the placebo's block series; random placebos for S-move and L-fit are cut at their own thirds; a random L-exit flag keeps the night's flag count.",
  "S-move is INCONCLUSIVE when fewer than 40 W0 blocks have 5 names in every band (the rates cannot be estimated).",
  "Change from design 3.5, made before any value existed: a block of S-move needs 5 names per band, not 20. A count of survivors alone (no outcome read) showed no night with 60 (W1: 7 to 51, median 32), so the test as written could never be read. Bars, alpha and conditions are unchanged; the block t carries the extra noise. The forward monitor uses the same floor.",
  "A statistic whose test has fewer than 40 usable blocks gets no placebo (marked skipped); a failed M1 row refuses the look.",
  "Change from design 3.0, made before any value existed: a failed placebo row of a test other than M1 (on W0 or W1) does not stop the look; that test reads INCONCLUSIVE with p = 1, still counts in m and can never pass. Reason: on a sound engine one row in about 40 fails by chance, so with some 22 rows the strict reading would stop a sound look about four times in ten. Seeds are never redrawn.",
  "Era means of M1 are by block night; the W0 leg of M1 has no era rule and is read at alpha 0.0025.",
];

export const RULES = {
  windows: WINDOWS,
  eras: ERAS,
  block: BLOCK,
  universe: { tiers: ["U1", "U2"], minCodes: MIN_CODES },
  estimate: { sigmaBars: SIGMA_BARS, minOutcomeBars: MIN_OUTCOME_BARS },
  m1: { alpha: E.M1_ALPHA, bound: E.M1_BOUND, eraMin: E.M1_ERA_MIN },
  tierA: {
    alpha: E.TIER_A_ALPHA,
    tests: E.TIER_A,
    coverage: [E.COVER_LO, E.COVER_HI],
    top5T2: E.TOP5_T2,
    top5Basket: E.TOP5_BASKET,
    baskets: { count: BASKETS, size: BASKET_SIZE, minSurvivors: MIN_SURVIVORS },
    smove: { bound: E.SMOVE_BOUND, stability: E.SMOVE_STABLE, minBand: MIN_BAND },
    lfit: {
      bound: E.LFIT_BOUND,
      advSessions: ADV_SESSIONS,
      parcelAud: LIQUIDITY_PARCEL_AUD,
      advMultiple: LIQUIDITY_ADV_MULTIPLE,
      dayMultiple: LIQUIDITY_DAY_MULTIPLE,
    },
  },
  tierB: {
    alpha: E.TIER_B_ALPHA,
    vBound: E.V_BOUND,
    regimeBound: E.REGIME_BOUND,
    rhoBound: E.RHO_BOUND,
    industryBound: E.INDUSTRY_BOUND,
    vstateBound: E.VSTATE_BOUND,
    lexitBound: E.LEXIT_BOUND,
  },
  minBlocks: E.MIN_BLOCKS,
  placebo: { seeds: SEEDS, minWithin: SEED_PASS_MIN, meanZ: SEED_MEAN_Z },
} as const;

export const W0_STATISTICS: readonly string[] = [
  "M1 W0 leg: mean block rank correlation, its error and lower bound",
  "q and q_b (the 0.80 quantiles of the range ratios)",
  "S-move band edges and the three band touch rates",
  "K-pairs link thirds",
  "block standard deviations of each statistic (never R-regime)",
  "W0 placebos of the tests above",
];

export type DataDigest = { readonly sha256: string; readonly files: number };

export type Stage0 = {
  readonly id: "PC-RISK-DEV";
  readonly stage: 0;
  readonly rules: typeof RULES;
  readonly choices: readonly string[];
  readonly w0Statistics: readonly string[];
  readonly tierB: readonly string[];
  readonly data: DataDigest;
  readonly sources: Readonly<Record<string, string>>;
};

export function buildStage0(i: {
  tierB: readonly string[];
  data: DataDigest;
  sources: Record<string, string>;
}): Stage0 {
  return {
    id: "PC-RISK-DEV",
    stage: 0,
    rules: RULES,
    choices: CHOICES,
    w0Statistics: W0_STATISTICS,
    tierB: i.tierB,
    data: i.data,
    sources: i.sources,
  };
}

/** What `dev` writes and Stage 1 is built from. */
export type DevResult = {
  readonly stage0Sha: string;
  readonly data: DataDigest;
  readonly m1: E.M1Result;
  readonly fit: E.FitResult | null;
  readonly placebo: {
    readonly pass: boolean;
    readonly rows: readonly unknown[];
    readonly voided: readonly string[];
  } | null;
};

export function buildStage1(i: {
  stage0: Stage0;
  dev: DevResult;
  cut: readonly string[];
  sources: Record<string, string>;
}) {
  const { dev, stage0 } = i;
  if (dev.m1.verdict !== "PASS" || dev.fit === null)
    throw new Error("refused: the W0 leg of M1 did not pass; fix the data pipeline first");
  if (dev.placebo?.pass !== true) throw new Error("refused: the W0 placebo of M1 did not pass");
  const unknown = i.cut.filter((t) => !stage0.tierB.includes(t));
  if (unknown.length > 0) throw new Error(`refused: cannot cut ${unknown.join(", ")}`);
  const tierB = stage0.tierB.filter((t) => !i.cut.includes(t));
  return {
    id: "PC-RISK" as const,
    stage: 1 as const,
    stage0Sha: dev.stage0Sha,
    rules: stage0.rules,
    choices: stage0.choices,
    tierA: E.TIER_A,
    tierB,
    familySizes: { tierA: E.TIER_A.length, tierB: tierB.length },
    constants: dev.fit.constants,
    /** Tests whose W0 placebo failed: INCONCLUSIVE whatever W1 shows. */
    voided: dev.placebo.voided.filter((t) => !i.cut.includes(t)),
    w0: {
      m1: dev.m1,
      blockSd: dev.fit.blockSd,
      usableBlocks: dev.fit.usableBlocks,
    },
    data: dev.data,
    sources: i.sources,
  };
}

export type Stage1 = ReturnType<typeof buildStage1>;
