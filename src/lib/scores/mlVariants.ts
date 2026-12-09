// D-1868: the registry of EVERY machine-learning variant ever tried. The deflated Sharpe ratio counts trials, so
// the registry only grows: a variant is never removed or edited, a new idea is a new row. ML1 is the only variant
// that runs nightly (in shadow); the others are evaluated offline by `walkForwardResearch`.
import type { GbtParams } from "./gbt";

export type MlVariant = GbtParams & {
  readonly id: string;
  readonly note: string;
  /** D-1879: "ext" = the six factors plus five more columns (offline only); absent = the six ML1 columns. */
  readonly features?: "base" | "ext";
  /** D-1879: "industry" = label is the within-t percentile of the industry-relative return; absent = "market". */
  readonly label?: "market" | "industry";
};

export const ML_VARIANTS: readonly MlVariant[] = [
  {
    id: "ML1",
    trees: 60,
    depth: 3,
    learningRate: 0.1,
    minLeaf: 50,
    note: "pre-registered live variant",
  }, // threshold-ok: D-1868
  { id: "ML2", trees: 60, depth: 2, learningRate: 0.1, minLeaf: 50, note: "shallower trees" }, // threshold-ok: D-1868
  { id: "ML3", trees: 60, depth: 4, learningRate: 0.1, minLeaf: 50, note: "deeper trees" }, // threshold-ok: D-1868
  { id: "ML4", trees: 120, depth: 3, learningRate: 0.05, minLeaf: 50, note: "more trees, slower" }, // threshold-ok: D-1868
  // D-1879 (research round 2, offline only): ML1's trees, depth, rate and leaf; the six factors plus residual
  // momentum, information discreteness, turnover x 5-session return and the two D-1878 calendar flags.
  {
    id: "ML5",
    trees: 60,
    depth: 3,
    learningRate: 0.1,
    minLeaf: 50,
    features: "ext",
    note: "ML1 plus residual momentum, frog in the pan, turnover x return, calendar flags",
  }, // threshold-ok: D-1879
  // D-1879: ML5's features; the label is the within-night percentile of the industry-relative forward return.
  {
    id: "ML6",
    trees: 60,
    depth: 3,
    learningRate: 0.1,
    minLeaf: 50,
    features: "ext",
    label: "industry",
    note: "ML5 features, industry-relative label",
  }, // threshold-ok: D-1879
];

/** The one variant that runs every night. */
export const ML_LIVE_ID = "ML1";
export const ML_LIVE: MlVariant = ML_VARIANTS.find((v) => v.id === ML_LIVE_ID)!;
/** The number of trials behind any claim about the model: the registry length. */
export const ML_TRIALS = ML_VARIANTS.length;
