// D-1868: the registry of EVERY machine-learning variant ever tried. The deflated Sharpe ratio counts trials, so
// the registry only grows: a variant is never removed or edited, a new idea is a new row. ML1 is the only variant
// that runs nightly (in shadow); the others are evaluated offline by `walkForwardResearch`.
import type { GbtParams } from "./gbt";

export type MlVariant = GbtParams & { readonly id: string; readonly note: string };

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
];

/** The one variant that runs every night. */
export const ML_LIVE_ID = "ML1";
export const ML_LIVE: MlVariant = ML_VARIANTS.find((v) => v.id === ML_LIVE_ID)!;
/** The number of trials behind any claim about the model: the registry length. */
export const ML_TRIALS = ML_VARIANTS.length;
