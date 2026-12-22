// D-1922: the placebo run (design 3.0): for every statistic, 20 sha256-seeded random rankings and 20 within-night
// shuffles in place of the measure; at least 17 of 20 within 0 +/- 2 SE and the mean seed z within +/- 0.6.
import { hashUnit } from "../in/engine";
import type { Section } from "./blocks";
import { MIN_BLOCKS, regimeBlocks, regimeFit, type Constants, type Stage1Proof } from "./engine";
import { SEEDS, seedRule, zOf, zRule, type SeedVerdict } from "./stats";
import {
  bandRates,
  basketPlacebo,
  drawBaskets,
  kpairsIndustry,
  kpairsRho,
  lexitValue,
  lfitPlacebo,
  m1Value,
  pairsOf,
  partialValue,
  t2Placebo,
  vstateValue,
  type Placebo,
} from "./values";

export type PlaceboRow = SeedVerdict & {
  readonly test: string;
  readonly kind: "random" | "shuffle";
  /** Too few usable blocks for the test itself (it will be INCONCLUSIVE), so no placebo can be read. */
  readonly skipped: boolean;
};
export type PlaceboRun = {
  readonly rows: readonly PlaceboRow[];
  /** M1's own placebo held; without it nothing may be read. */
  readonly pass: boolean;
  /** Other tests with a failed row: each reads INCONCLUSIVE and can never pass. */
  readonly voided: readonly string[];
};

const KINDS = ["random", "shuffle"] as const;
const SKIP: SeedVerdict = { seeds: 0, within: 0, meanZ: 0, pass: true };

export type PlaceboInput = {
  readonly secs: readonly Section[];
  /** The statistics to run, as test ids (K-pairs runs both of its statistics). */
  readonly tests: readonly string[];
  /** The W0 constants: S-move needs the band edges. */
  readonly constants?: Pick<Constants, "edges">;
  /** For R-regime only. */
  readonly pooled?: readonly Section[];
  readonly proof?: Stage1Proof;
  readonly seeds?: number;
  /** Usable blocks below which a test is INCONCLUSIVE; its placebo is then skipped. */
  readonly minBlocks?: number;
};

type Series = (p: Placebo) => number[];

const perBlock = <T>(items: readonly T[], f: (x: T, p: Placebo) => number | null): Series => {
  return (p) =>
    items.flatMap((x) => {
      const v = f(x, p);
      return v === null ? [] : [v];
    });
};

/** The block series of each statistic of a test. */
function seriesOf(test: string, i: PlaceboInput): [string, Series][] {
  const s = i.secs;
  switch (test) {
    case "M1":
      return [[test, perBlock(s, m1Value)]];
    case "T2":
      return [[test, perBlock(s, t2Placebo)]];
    case "P1b": {
      const drawn = s.map((x) => ({ d: x.d, baskets: drawBaskets(x) }));
      return [[test, perBlock(drawn, (x, p) => basketPlacebo(x.baskets, p, x.d))]];
    }
    case "S-move": {
      const edges = i.constants?.edges;
      if (!edges) throw new Error("S-move needs the W0 band edges");
      return [
        [
          test,
          perBlock(s, (x, p) => {
            const r = bandRates(x, edges, p);
            return r === null ? null : r[0] - r[2];
          }),
        ],
      ];
    }
    case "L-fit":
      return [[test, perBlock(s, lfitPlacebo)]];
    case "V-long":
      return [[test, perBlock(s, (x, p) => partialValue(x, p, "vLong"))]];
    case "V-range":
      return [[test, perBlock(s, (x, p) => partialValue(x, p, "vRange"))]];
    case "V-state":
      return [[test, perBlock(s, vstateValue)]];
    case "L-exit":
      return [[test, perBlock(s, lexitValue)]];
    case "K-pairs": {
      const built = s.map((x) => ({ x, pairs: pairsOf(x) }));
      return [
        ["K-pairs-rank", perBlock(built, (b, p) => kpairsRho(b.x, b.pairs, p))],
        ["K-pairs-industry", perBlock(built, (b, p) => kpairsIndustry(b.x, b.pairs, p))],
      ];
    }
    default:
      throw new Error(`no placebo for ${test}`);
  }
}

/** R-regime: the risk-off indicator shuffled over the blocks, or drawn at the same frequency. */
function regimeZ(i: PlaceboInput, kind: "random" | "shuffle", seed: string): number {
  const blocks = regimeBlocks(i.pooled ?? []);
  const share = blocks.filter((b) => b.off).length / Math.max(1, blocks.length);
  const order = blocks
    .map((b, k) => ({ k, u: hashUnit(`S|${seed}|R|${b.d}`) }))
    .sort((a, b) => a.u - b.u);
  const off = new Array<boolean>(blocks.length);
  if (kind === "random")
    blocks.forEach((b, k) => (off[k] = hashUnit(`R|${seed}|R|${b.d}`) < share));
  else order.forEach((x, pos) => (off[x.k] = blocks[pos]!.off));
  const fit = regimeFit(blocks.map((b, k) => ({ value: b.value, off: off[k]! })));
  return fit === null ? Number.POSITIVE_INFINITY : zOf(fit.diff, fit.se);
}

/** The test a placebo row belongs to (K-pairs has two statistics). */
const testOf = (row: string): string => (row.startsWith("K-pairs") ? "K-pairs" : row);

export function runPlacebo(i: PlaceboInput): PlaceboRun {
  const n = i.seeds ?? SEEDS;
  const seeds = Array.from({ length: n }, (_, k) => `pc-p${k + 1}`);
  const min = i.minBlocks ?? MIN_BLOCKS;
  const rows: PlaceboRow[] = [];
  for (const test of i.tests) {
    if (test === "R-regime") {
      if (i.proof?.kind !== "stage1-proof")
        throw new Error("refused: R-regime reads W0 outcomes only after the Stage 1 hash matches");
      const skipped = regimeBlocks(i.pooled ?? []).length < min;
      for (const kind of KINDS)
        rows.push({
          test,
          kind,
          skipped,
          ...(skipped ? SKIP : zRule(seeds.map((s) => regimeZ(i, kind, s)))),
        });
      continue;
    }
    for (const [name, series] of seriesOf(test, i)) {
      const skipped = series(null).length < min;
      for (const kind of KINDS)
        rows.push({
          test: name,
          kind,
          skipped,
          ...(skipped ? SKIP : seedRule(seeds.map((seed) => series({ kind, seed })))),
        });
    }
  }
  const failed = rows.filter((r) => !r.pass).map((r) => testOf(r.test));
  const m1 = rows.filter((r) => r.test === "M1");
  return {
    rows,
    pass: m1.length > 0 && m1.every((r) => r.pass && !r.skipped),
    voided: [...new Set(failed)].filter((t) => t !== "M1"),
  };
}
