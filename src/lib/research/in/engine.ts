// D-1912 Stage A engine (pure; tested on synthetic data and on placebo rankings only). The engine takes a score function
// and never knows which measure it is: Stage 0 feeds it the two placebo rankings (random draws that read no price);
// the one look (Stage A) feeds it A-D1-02 from `lookScore.ts`, which only the gated look command may load.
//
// Rule family (m = 3, fixed before any value): equal weight; review every 20 sessions on the fixed phase; enter at a
// universe percentile >= ENTER_PCT; V1 exits below 0.70, V2 below 0.50, V3 = V2 plus a 120-session minimum hold. Orders
// fill at the OPEN of the next session (up to FILL_DEFER_MAX sessions later when that day is a lock-limit day); the block
// return of a name runs from the block-start fill to the next block-start open (a leaving name: its exit fill).
// Per block: portfolio mean (each name clipped to the universe's 1/99 cut-offs) minus the winsorised (1/99) equal-weight mean of the review's eligible universe, price return
// only. A name whose block spans an unexplained (residual) break keeps its raw adjusted price path, on both sides: a crash is a loss and a demerger shows as one (conservative); the break only bars NEW entries and benchmark membership afterwards (the eligible flag).
// Cost per block = ROUND_TRIP_COST x one-way turnover, turnover = names bought in the block / names held in the block
// (the first block buys everything: turnover 1, charged). A name that leaves the eligible universe is sold at the next
// review regardless of the minimum hold; a name that stops trading is closed at its last adjusted close (no loss modelled
// beyond it, flagged in the report).
import { createHash } from "node:crypto";
import { winsorise } from "@/lib/cortex/learn/outcomeBars";
import { benjaminiHochberg } from "@/lib/stats/multiplicity";
import { normalCdf, normalQuantile } from "@/lib/stats/normal";
import { averageRanks, spearman } from "@/lib/stats/rankIc";
import { rowAt, rowAtOrBefore, type CleanPanel } from "./clean";
import {
  eraOf,
  RETURN_WINSOR_Q,
  REGIMES,
  REGIME_MIN_BLOCKS,
  regimeSeries,
  reviewSessions,
  universeReturns,
  type Regime,
} from "./schedule";

export type VariantId = "V1" | "V2" | "V3";
export type Variant = {
  readonly id: VariantId;
  readonly exitBelow: number;
  readonly minHold: number;
};
export const ENTER_PCT = 0.9; // threshold-ok: D-1912 entry percentile
export const VARIANTS: readonly Variant[] = [
  { id: "V1", exitBelow: 0.7, minHold: 0 }, // threshold-ok: D-1912 V1 exit
  { id: "V2", exitBelow: 0.5, minHold: 0 }, // threshold-ok: D-1912 V2 exit
  { id: "V3", exitBelow: 0.5, minHold: 120 }, // threshold-ok: D-1912 V3 = V2 + 120-session minimum hold
];
/** The D-1906 AU basis, kept deliberately conservative: no cheaper basis may be picked later. */
export const ROUND_TRIP_COST = 0.016; // threshold-ok: D-1912 round-trip cost (1.6 %)
/** IN cost (0.25 % a side) and the A$ parcels for the AU P6 report-only lines. */
export const IN_ROUND_TRIP = 0.005; // threshold-ok: D-1912 report-only IN cost, 0.25 % a side
export const MIN_UNIVERSE = 30; // threshold-ok: D-1912 fewest scored names for a review to trade
export const FILL_DEFER_MAX = 5; // threshold-ok: D-1912 sessions a lock-limit day may defer a fill
/** Newey-West lag in blocks: the longest minimum hold (120 sessions) is 6 blocks. */
export const NW_LAG = 6; // threshold-ok: D-1912 NW lag in blocks
export const PASS_T = 1.65; // threshold-ok: D-1912 one-sided t
export const BH_Q = 0.05; // threshold-ok: D-1912 BH q across the 3 variants
export const REGIME_VETO_T = -2; // threshold-ok: D-1912 regime veto
export const ERAS_POSITIVE_MIN = 2; // threshold-ok: D-1912 eras with net > 0
export const PLACEBO_SE = 2; // threshold-ok: D-1912 placebo band in standard errors
export const LOWER_BOUND_LEVEL = 0.9; // threshold-ok: D-1912 lower bound of c*

// ---- stats ------------------------------------------------------------------------------------------------------

/** The q / 1-q cut-offs winsorise() uses for xs (same index rule); null for an empty list. */
export function winsorBounds(xs: readonly number[], q: number): { lo: number; hi: number } | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const at = (p: number): number =>
    s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))]!;
  return { lo: at(q), hi: at(1 - q) };
}

/** Mean, Newey-West (Bartlett) standard error and t of a series; null when too short or degenerate. */
export function nw(
  xs: readonly number[],
  lag: number,
): { n: number; mean: number; se: number; t: number } | null {
  const n = xs.length;
  if (n < 3) return null; // threshold-ok: a mean and a variance need three points
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  const e = xs.map((x) => x - mean);
  const gamma = (j: number): number => {
    let s = 0;
    for (let i = j; i < n; i++) s += e[i]! * e[i - j]!;
    return s / n;
  };
  let lrv = gamma(0);
  const L = Math.min(Math.max(0, lag), n - 1);
  for (let j = 1; j <= L; j++) lrv += 2 * (1 - j / (L + 1)) * gamma(j);
  if (!(lrv > 0)) return null;
  const se = Math.sqrt(lrv / n);
  return { n, mean, se, t: mean / se };
}

const mean = (xs: readonly number[]): number =>
  xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;

// ---- the holding rule (shared by the price engine and the rank-only turnover) -------------------------------------

/** Universe percentile in [0, 1] of each scored name (average ranks for ties). */
export function percentiles(scores: ReadonlyMap<number, number>): Map<number, number> {
  const ids: number[] = [];
  const vals: number[] = [];
  for (const [id, v] of scores) {
    if (Number.isFinite(v)) {
      ids.push(id);
      vals.push(v);
    }
  }
  const out = new Map<number, number>();
  if (ids.length < 2) {
    for (const id of ids) out.set(id, 0.5); // threshold-ok: a lone name has no rank
    return out;
  }
  const ranks = averageRanks(vals);
  for (let i = 0; i < ids.length; i++) out.set(ids[i]!, (ranks[i]! - 1) / (ids.length - 1));
  return out;
}

export type Position = { readonly entryS: number };

export type Trades = {
  /** Held names to sell: the rule's exits (`rule`) and the forced ones (`forced`: left the eligible universe). */
  readonly rule: number[];
  readonly forced: number[];
  readonly entries: number[];
};

/** What the variant does at review `t`, given what is held, the scored percentiles and the eligible set. */
export function decideTrades(
  held: ReadonlyMap<number, Position>,
  pct: ReadonlyMap<number, number>,
  eligible: ReadonlySet<number>,
  t: number,
  v: Variant,
): Trades {
  const rule: number[] = [];
  const forced: number[] = [];
  const trade = pct.size >= MIN_UNIVERSE;
  for (const [id, pos] of held) {
    if (!eligible.has(id)) forced.push(id);
    else if (trade) {
      const p = pct.get(id);
      if (p !== undefined && p < v.exitBelow && t - pos.entryS >= v.minHold) rule.push(id);
    }
  }
  const entries: number[] = [];
  if (trade)
    for (const [id, p] of pct)
      if (!held.has(id) && eligible.has(id) && p >= ENTER_PCT) entries.push(id);
  entries.sort((a, b) => a - b);
  return { rule, forced, entries };
}

export type TurnoverBlock = {
  readonly t: number;
  readonly held: number;
  readonly entered: number;
  readonly turnover: number;
};

/**
 * Rank-only one-way turnover of a variant: the same holding rule on a series of review-day score maps, every order
 * filling. It reads no price and no return. `reviews[i].scores` maps a name to its score; every scored name is eligible.
 */
export function rankTurnover(
  reviews: readonly { readonly t: number; readonly scores: ReadonlyMap<number, number> }[],
  v: Variant,
): TurnoverBlock[] {
  const held = new Map<number, Position>();
  const out: TurnoverBlock[] = [];
  for (const r of reviews) {
    const pct = percentiles(r.scores);
    const tr = decideTrades(held, pct, new Set(pct.keys()), r.t, v);
    for (const id of [...tr.rule, ...tr.forced]) held.delete(id);
    for (const id of tr.entries) held.set(id, { entryS: r.t });
    out.push({
      t: r.t,
      held: held.size,
      entered: tr.entries.length,
      turnover: held.size === 0 ? 0 : tr.entries.length / held.size,
    });
  }
  return out;
}

// ---- the price engine -------------------------------------------------------------------------------------------

/** Scores of the named eligible entities at review session `t` (NaN = not scored); same order as `ents`. */
export type ScoreFn = (t: number, ents: readonly number[]) => ArrayLike<number>;

export type BlockResult = {
  readonly k: number;
  readonly review: number;
  readonly date: string;
  readonly held: number;
  readonly entered: number;
  readonly exited: number;
  readonly gross: number;
  readonly bench: number;
  readonly excess: number;
  readonly turnover: number;
  readonly ic: number | null;
  readonly era: string | null;
  readonly regime: Regime;
  readonly spanBreaks: number;
  readonly noFillSkips: number;
};

export type World = {
  readonly panel: CleanPanel;
  readonly reviews: readonly number[];
  readonly regimes: readonly Regime[];
};

/** The fixed review phase and the regime class of every session for a cleaned panel. */
export function makeWorld(panel: CleanPanel): World {
  return {
    panel,
    reviews: reviewSessions(panel.sessions),
    regimes: regimeSeries(universeReturns(panel)),
  };
}

/** Eligible entity indices at session `t` (a row exists, flagged eligible). */
export function eligibleAt(panel: CleanPanel, t: number): number[] {
  const out: number[] = [];
  for (let e = 0; e < panel.entities.length; e++) {
    const ent = panel.entities[e]!;
    const r = rowAt(ent, t);
    if (r >= 0 && ent.eligible[r] === 1) out.push(e);
  }
  return out;
}

type Mark = { readonly price: number; readonly row: number };

/** Adjusted open at session s (the last close before it when the share did not trade that day); null before listing. */
function markAt(panel: CleanPanel, e: number, s: number): Mark | null {
  const ent = panel.entities[e]!;
  const r = rowAt(ent, s);
  if (r >= 0) return { price: ent.o[r]!, row: r };
  const b = rowAtOrBefore(ent, s);
  return b < 0 ? null : { price: ent.c[b]!, row: b };
}

/** First fillable open from session t + 1 to t + FILL_DEFER_MAX; null when none. */
function fillAfter(
  panel: CleanPanel,
  e: number,
  t: number,
): { price: number; row: number; skips: number } | null {
  const ent = panel.entities[e]!;
  let skips = 0;
  for (let d = 1; d <= FILL_DEFER_MAX; d++) {
    const r = rowAt(ent, t + d);
    if (r < 0) continue;
    if (ent.noFill[r] === 1) {
      skips++;
      continue;
    }
    return { price: ent.o[r]!, row: r, skips };
  }
  return null;
}

function spans(panel: CleanPanel, e: number, rowFrom: number, rowTo: number): boolean {
  const ent = panel.entities[e]!;
  for (let i = rowFrom + 1; i <= rowTo; i++) if (ent.isBreak[i] === 1) return true;
  return false;
}

type Held = { entryS: number; startPrice: number; startRow: number };

/** Run one variant over all reviews with the given score function. */
export function runVariant(world: World, score: ScoreFn, v: Variant): BlockResult[] {
  const { panel, reviews } = world;
  const held = new Map<number, Held>();
  const blocks: BlockResult[] = [];
  // the previous review's universe, for the benchmark and the IC
  let prev: { t: number; ents: number[]; scores: number[]; starts: Map<number, Mark> } | null =
    null;
  let entered = 0;
  let exitedCount = 0;
  let skipsNow = 0;
  let heldDuring = 0;
  for (let j = 0; j < reviews.length; j++) {
    const t = reviews[j]!;
    const ents = eligibleAt(panel, t);
    const raw = score(t, ents);
    const scoreMap = new Map<number, number>();
    const scoresArr: number[] = [];
    for (let i = 0; i < ents.length; i++) {
      scoresArr.push(raw[i]!);
      if (Number.isFinite(raw[i]!)) scoreMap.set(ents[i]!, raw[i]!);
    }
    const pct = percentiles(scoreMap);
    const eligibleSet = new Set(ents);
    const heldView = new Map<number, { entryS: number }>();
    for (const [id, h] of held) heldView.set(id, { entryS: h.entryS });
    const tr = decideTrades(heldView, pct, eligibleSet, t, v);

    // exits: fill price (a forced exit of a name that stopped trading closes at its last adjusted close)
    const exitPrice = new Map<number, Mark>();
    let skips = 0;
    for (const id of [...tr.rule, ...tr.forced]) {
      const f = fillAfter(panel, id, t);
      if (f) {
        exitPrice.set(id, { price: f.price, row: f.row });
        skips += f.skips;
      } else if (tr.forced.includes(id)) {
        const m = markAt(panel, id, t);
        if (m) exitPrice.set(id, m);
      } // a rule exit with no fill stays held
    }
    // close block j-1: positions held during it, the benchmark and the IC
    if (j > 0 && prev) {
      const endS = t + 1;
      let spanCount = 0;
      const rets: number[] = [];
      for (const [id, h] of held) {
        const end = exitPrice.get(id) ?? markAt(panel, id, endS);
        if (!end) {
          rets.push(0);
          continue;
        }
        if (spans(panel, id, h.startRow, end.row)) spanCount++; // counted for the report only
        rets.push(end.price / h.startPrice - 1);
      }
      const bench: number[] = [];
      const fwd: number[] = [];
      for (const id of prev.ents) {
        const s0 = prev.starts.get(id);
        const end = markAt(panel, id, endS);
        if (!s0 || !end) {
          fwd.push(NaN);
          continue;
        }
        const r = end.price / s0.price - 1;
        bench.push(r);
        fwd.push(r);
      }
      // Symmetric winsorising (Stage 0 finding, before the hash): each held name's block return is clipped to the
      // same 1/99 cut-offs as the benchmark, so a random portfolio has no built-in lift from a raw-vs-winsorised mean.
      const bounds = winsorBounds(bench, RETURN_WINSOR_Q);
      const gross = mean(
        bounds ? rets.map((r) => Math.min(bounds.hi, Math.max(bounds.lo, r))) : rets,
      );
      const b = bench.length === 0 ? 0 : mean(winsorise(bench, RETURN_WINSOR_Q));
      let ic: number | null = null;
      const xs: number[] = [];
      const ys: number[] = [];
      for (let i = 0; i < prev.ents.length; i++) {
        if (Number.isFinite(prev.scores[i]!) && Number.isFinite(fwd[i]!)) {
          xs.push(prev.scores[i]!);
          ys.push(fwd[i]!);
        }
      }
      if (xs.length >= MIN_UNIVERSE) ic = spearman(xs, ys);
      blocks.push({
        k: j - 1,
        review: prev.t,
        date: panel.sessions[prev.t]!,
        held: heldDuring,
        entered,
        exited: exitedCount,
        gross,
        bench: b,
        excess: gross - b,
        turnover: heldDuring === 0 ? 0 : entered / heldDuring,
        ic,
        era: eraOf(panel.sessions[prev.t]!),
        regime: world.regimes[prev.t] ?? "NA",
        spanBreaks: spanCount,
        noFillSkips: skipsNow,
      });
    }
    if (j === reviews.length - 1) break; // the last review only closes the last block
    // apply the trades and open block j
    let nEntered = 0;
    for (const id of exitPrice.keys()) held.delete(id);
    const exitedHere = exitPrice.size;
    const starts = new Map<number, Mark>();
    for (const id of ents) {
      const m = markAt(panel, id, t + 1);
      if (m) starts.set(id, m);
    }
    for (const [id, h] of held) {
      const m = markAt(panel, id, t + 1);
      if (m) {
        h.startPrice = m.price;
        h.startRow = m.row;
      }
    }
    for (const id of tr.entries) {
      const f = fillAfter(panel, id, t);
      if (!f) {
        skips++;
        continue;
      }
      held.set(id, { entryS: t, startPrice: f.price, startRow: f.row });
      nEntered++;
      skips += f.skips;
    }
    entered = nEntered;
    exitedCount = exitedHere;
    skipsNow = skips;
    heldDuring = held.size;
    prev = { t, ents, scores: scoresArr, starts };
  }
  return blocks;
}

// ---- summaries and the decision ---------------------------------------------------------------------------------

export type VariantSummary = {
  readonly id: VariantId;
  readonly blocks: number;
  readonly grossMean: number;
  readonly grossSe: number | null;
  readonly grossT: number | null;
  readonly hit: number;
  readonly turnoverMean: number;
  readonly netMean: number;
  readonly netT: number | null;
  /** One-sided p of the net t (normal), 1 when the t is undefined. */
  readonly p: number;
  readonly icMean: number | null;
  readonly icT: number | null;
  readonly cStar: number | null;
  readonly cStarLower90: number | null;
  readonly eras: readonly { label: string; blocks: number; netMean: number }[];
  readonly regimes: readonly {
    regime: Regime;
    blocks: number;
    netMean: number;
    netT: number | null;
  }[];
  readonly spanBreakBlocks: number;
};

export const netSeries = (bs: readonly BlockResult[], rt: number): number[] =>
  bs.map((b) => b.excess - rt * b.turnover);

export function summarise(
  id: VariantId,
  bs: readonly BlockResult[],
  rt: number = ROUND_TRIP_COST,
): VariantSummary {
  const gross = bs.map((b) => b.excess);
  const net = netSeries(bs, rt);
  const g = nw(gross, NW_LAG);
  const n = nw(net, NW_LAG);
  const ics = bs.map((b) => b.ic).filter((x): x is number => x !== null);
  const icNw = nw(ics, NW_LAG);
  const turnoverMean = mean(bs.map((b) => b.turnover));
  const cStar = g && turnoverMean > 0 ? g.mean / turnoverMean : null;
  const z = normalQuantile(LOWER_BOUND_LEVEL);
  const cLow = g && turnoverMean > 0 ? (g.mean - z * g.se) / turnoverMean : null;
  const labels = [...new Set(bs.map((b) => b.era).filter((x): x is string => x !== null))].sort();
  return {
    id,
    blocks: bs.length,
    grossMean: g ? g.mean : mean(gross),
    grossSe: g ? g.se : null,
    grossT: g ? g.t : null,
    hit: bs.length === 0 ? 0 : bs.filter((b) => b.excess > 0).length / bs.length,
    turnoverMean,
    netMean: n ? n.mean : mean(net),
    netT: n ? n.t : null,
    p: n ? 1 - normalCdf(n.t) : 1,
    icMean: icNw ? icNw.mean : ics.length === 0 ? null : mean(ics),
    icT: icNw ? icNw.t : null,
    cStar,
    cStarLower90: cLow,
    eras: labels.map((label) => {
      const sub = net.filter((_, i) => bs[i]!.era === label);
      return { label, blocks: sub.length, netMean: mean(sub) };
    }),
    regimes: REGIMES.map((regime) => {
      const sub = net.filter((_, i) => bs[i]!.regime === regime);
      const s = nw(sub, NW_LAG);
      return { regime, blocks: sub.length, netMean: mean(sub), netT: s ? s.t : null };
    }),
    spanBreakBlocks: bs.filter((b) => b.spanBreaks > 0).length,
  };
}

export type Verdict = {
  readonly id: VariantId;
  readonly adjustedP: number;
  readonly bhRejected: boolean;
  readonly erasPositive: number;
  readonly vetoRegimes: readonly Regime[];
  readonly pass: boolean;
  readonly failed: readonly string[];
};

/** Stage A rule: NW one-sided t >= PASS_T and BH q across the three, >= 2 of 3 eras net > 0, no regime with net t <= -2. */
export function decide(summaries: readonly VariantSummary[]): Verdict[] {
  const bh = benjaminiHochberg(
    summaries.map((s) => s.p),
    BH_Q,
  );
  return summaries.map((s, i) => {
    const veto = s.regimes
      .filter((r) => r.blocks >= REGIME_MIN_BLOCKS && r.netT !== null && r.netT <= REGIME_VETO_T)
      .map((r) => r.regime);
    const erasPositive = s.eras.filter((e) => e.netMean > 0).length;
    const failed: string[] = [];
    if (!(s.netT !== null && s.netT >= PASS_T)) failed.push("t");
    if (!bh.rejected[i]) failed.push("bh");
    if (erasPositive < ERAS_POSITIVE_MIN) failed.push("eras");
    if (veto.length > 0) failed.push("regime");
    return {
      id: s.id,
      adjustedP: bh.adjusted[i]!,
      bhRejected: bh.rejected[i]!,
      erasPositive,
      vetoRegimes: veto,
      pass: failed.length === 0,
      failed,
    };
  });
}

/** Placebo pass: top excess gross within 0 +/- PLACEBO_SE standard errors and a hit rate near 0.5 (the same band). */
export function placeboPasses(s: VariantSummary): {
  pass: boolean;
  z: number | null;
  hitBand: number;
} {
  const hitBand = PLACEBO_SE * Math.sqrt(0.25 / Math.max(1, s.blocks)); // threshold-ok: binomial sd of a fair coin
  const z = s.grossSe === null || s.grossSe === 0 ? null : s.grossMean / s.grossSe;
  const meanOk = z !== null && Math.abs(z) <= PLACEBO_SE;
  const hitOk = Math.abs(s.hit - 0.5) <= hitBand; // threshold-ok: a fair coin
  return { pass: meanOk && hitOk, z, hitBand };
}

// ---- placebo scores (read no price) -----------------------------------------------------------------------------

/** A deterministic uniform in [0, 1) from a string: the first 32 bits of its sha256. No clock, no Math.random.
 * (Stage 0 finding: an FNV-1a hash gave correlated streams for similar seed labels, so seeds were not independent.) */
export function hashUnit(key: string): number {
  return createHash("sha256").update(key).digest().readUInt32BE(0) / 4294967296; // threshold-ok: 2^32
}

/** Random ranking: a fresh independent draw for every name at every review. */
export function randomScore(world: World, seed: string): ScoreFn {
  return (t, ents) => ents.map((e) => hashUnit(`R|${seed}|${t}|${world.panel.entities[e]!.id}`));
}

/** Shuffled ranking: one random permutation fixed for the whole window (a slow ranking that reads no price). */
export function shuffledScore(world: World, seed: string): ScoreFn {
  return (_t, ents) => ents.map((e) => hashUnit(`S|${seed}|${world.panel.entities[e]!.id}`));
}
