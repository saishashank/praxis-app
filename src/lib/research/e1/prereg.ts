// D-1923: the E1 pre-registration (design 3.9). The `prereg` command writes the draft; its sha256 file is made and
// pushed by hand. Every choice the design left open is listed in CHOICES and travels with the hash.
import { ALIGNED_FROM, ALIGNED_TO, YEAR_FROM, YEAR_TO } from "@/lib/scores/calendarFlags";
import { SEED_MEAN_Z, SEED_PASS_MIN, SEEDS } from "../risk/stats";
import { ERAS, WINDOWS } from "../risk/windows";
import type { DataDigest } from "../risk/prereg";
import type { AuditResult } from "./audit";
import * as E from "./engine";

export const E1_SOURCE_FILES = [
  "src/lib/research/e1/data.ts",
  "src/lib/research/e1/audit.ts",
  "src/lib/research/e1/kit.ts",
  "src/lib/research/e1/engine.ts",
  "src/lib/research/e1/prereg.ts",
  "src/lib/research/e1/gate.ts",
  "src/lib/research/e1/cli.ts",
  "scripts/research/e1/appKit.ts",
  "scripts/research/e1/engine.mjs",
  "scripts/research/e1/run.mjs",
  "src/lib/scores/calendarFlags.ts",
  "src/lib/research/risk/stats.ts",
  "src/lib/research/risk/windows.ts",
  "src/lib/research/risk/data.ts",
  "src/lib/research/risk/blocks.ts",
  "src/lib/research/risk/gate.ts",
  "src/lib/research/in/engine.ts",
  "src/lib/research/lineages/cxa003.ts",
  "src/lib/research/costs.ts",
  "src/lib/picks/netCost.ts",
  "src/lib/cortex/economics/cost.ts",
  "src/lib/arena/costs.ts",
  "src/lib/arena/sqrtImpact.ts",
  "src/lib/data/universe/tiers.mjs",
  "src/lib/data/adjustBars.ts",
  "src/lib/agents/regime.ts",
  "src/lib/agents/params.ts",
  "src/lib/stats/studentT.ts",
] as const;

export const CLAIM =
  "Among liquid dividend payers, a share earns more in the 21 sessions that contain the anniversary of an ex-dividend date than payers outside such a window, before costs.";
export const PASS_LABEL =
  "Above chance on history, before costs. Not a stand-alone trade. Today's surviving companies only. Not tested on picks.";
export const OWNER_YES = 'Owner, Monday 21 December 2026: "Run it." One look.';

export const CHOICES: readonly string[] = [
  "Block night D = the first W1 session + 21k; the window is the 21 sessions after D and must end by 2026-05-19; the partial last block is dropped. The window start is the first index session after D.",
  "Flag: an ex-date known at D, 335 to 365 calendar days (both ends included) before the window start. The committed 350 to 395 day flag is computed beside it, report only.",
  "Payer: an ex-date on or before D and at most 800 calendar days before the window start. Ex-dates are the vendor's dividend events with a positive amount; a file without events is a non-payer.",
  "Universe at D: the app's U1 and U2 tiers on the split-adjusted bars up to D (the loader of the risk look).",
  "Total return: adjusted close (dividends included) at the last bar inside the window over the adjusted close at D. Entry is the close of D, not the next open. A name with no bar after D is left out; one that stops inside the window keeps its last close.",
  "A code with an unexplained price break (D-1863) from 60 bars before D to the end of the window is left out of that block; a name without an adjusted close at either end too.",
  "A block qualifies with at least 20 flagged and 20 unflagged names. Cut-offs: the 1/99 values of the night's payers together, applied to both groups.",
  "Block t: mean of the block values over its standard error, inflated when the lag-1 autocorrelation is positive (design 3.0); df = blocks - 1; PASS needs one-sided p <= 0.02.",
  "Eras and regimes are by the block night. Eras as the risk look (2022; 2023 to 2024; 2025 to 2026-05-19). An era counts with 8 blocks; PASS needs 2 counting eras with a mean above 0, so a short era cannot help.",
  "Regime: the app's AGT-101 state on the ASX 200 closes at D; 'unknown' nights belong to no regime; a counting regime with t <= -2 vetoes a PASS. A regime's t uses its own blocks in order.",
  "Order of the verdict: fewer than 24 qualifying blocks INCONCLUSIVE; else t <= -2 HARM; else PASS or FAIL. One test, so no Holm step.",
  "Net line: each name's model round trip on a 2,000 dollar parcel (app cost profile P6, tier spread floor, square-root impact with the tier placeholder volatility; ADV = 60-session median; price = raw close at D) is taken off every name, flagged or not, before the cut-offs. 2x is the stress line. Fees only is report only.",
  "The net line can only add a sentence to a PASS: it needs the same bar as the gross line. It never turns a FAIL into a PASS.",
  "Placebo pass rule: the shared rule of design 3.0 for each kind (at least 17 of 20 seeds with |z| <= 2 and mean z within 0.6). Section 3.9's 'each within 0 +/- 2 SE' read literally would refuse a sound machine about 5 times in 6 (0.954 to the power 40 = 0.15).",
  "Random placebo: the real flag's count on each night, names drawn by sha256. Shuffle placebo: one permutation per seed of the ex-date lists across the payers that are in the universe on any block night; universe and payer rule keep the code's own dates.",
  "Change made after a failed placebo run and before the hash (24 Dec 2026, the real flag never scored): the first run shuffled the lists across all 714 codes that ever paid, though only 387 are ever in the universe. That thinned the flags, so one of its 20 seeds had 23 qualifying blocks, under the floor of 24, and could not be scored (19 of 20 seeds within 2 SE, mean z not finite). The change was chosen on block counts alone (23 to 35 before, 34 to 40 after). The pass rule, the seeds and the random placebo are unchanged, and an unscorable seed still fails the run.",
  "Planted control: a 45 bp premium added to one random flag's names must be recovered within a tenth.",
  "Audit: seven large names' ex-dates written from public knowledge must all be stored exactly.",
  "Disclosed relative: A-D4-05 (dividend yield level across all stocks) was scored on W1 in D-1906. W0 is never scored.",
];

export const RULES = {
  window: WINDOWS.w1,
  eras: ERAS,
  blockSessions: E.E1_BLOCK,
  flagLagDays: [ALIGNED_FROM, ALIGNED_TO],
  reportOnlyLagDays: [YEAR_FROM, YEAR_TO],
  payerDays: E.PAYER_DAYS,
  minGroup: E.MIN_GROUP,
  minQualifying: E.MIN_QUALIFYING,
  winsorQ: E.WINSOR_Q,
  alpha: E.ALPHA,
  harmT: E.HARM_T,
  minSubsetBlocks: E.MIN_SUBSET,
  erasPositive: E.ERAS_POSITIVE,
  stress: E.STRESS,
  placebo: { seeds: SEEDS, minWithin: SEED_PASS_MIN, meanZ: SEED_MEAN_Z },
} as const;

/** What each preparation command leaves in --out: the result and what it was made from. */
export type Stamp = {
  readonly data: DataDigest;
  readonly sources: Readonly<Record<string, string>>;
};

export function buildPrereg(i: {
  stamp: Stamp;
  count: E.CountResult;
  audit: AuditResult;
  placebo: E.PlaceboResult;
}) {
  return {
    id: "PC-E1" as const,
    decision: "D-1923",
    claim: CLAIM,
    passLabel: PASS_LABEL,
    ownerYes: OWNER_YES,
    rules: RULES,
    choices: CHOICES,
    count: i.count,
    audit: i.audit,
    placebo: i.placebo,
    data: i.stamp.data,
    sources: i.stamp.sources,
  };
}

export type E1Prereg = ReturnType<typeof buildPrereg>;
