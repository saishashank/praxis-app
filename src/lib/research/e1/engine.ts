// D-1923 (E1, dividend-month timing; design 3.9): blocks, flags, the count check, the statistic, placebos and verdict.
// One claim: among liquid dividend payers a share earns more in the 21 sessions that contain the anniversary of an
// ex-date than payers outside such a window, before costs. W1 only; W0 is never scored. Offline; nothing live reads it.
import { TIER_RULES } from "@/lib/data/universe/tiers.mjs";
import type { RegimeLabel } from "@/lib/agents/regime";
import {
  ALIGNED_FROM,
  ALIGNED_TO,
  daysBetween,
  exDateInLag,
  FLAG_WINDOW_SESSIONS,
  YEAR_FROM,
  YEAR_TO,
} from "@/lib/scores/calendarFlags";
import { hashUnit, winsorBounds } from "../in/engine";
import { breakBetween, MICRO, type Stock, type World } from "../risk/data";
import { barAtOrBefore, universeAt } from "../risk/blocks";
import { meanOf, pAbove, SEEDS, summarise, zOf, zRule, type SeedVerdict } from "../risk/stats";
import { ERAS } from "../risk/windows";
import type { E1Data } from "./data";
import type { CostKit } from "./kit";

export const E1_BLOCK = FLAG_WINDOW_SESSIONS;
export const MIN_GROUP = 20; // threshold-ok: design 3.9, at least 20 flagged and 20 unflagged
export const MIN_QUALIFYING = 24; // threshold-ok: design 3.9, fewer qualifying blocks means no look
export const PAYER_DAYS = 800; // threshold-ok: design 3.9, at least one ex-date in the prior 800 days
export const BREAK_LOOKBACK = 60; // threshold-ok: design 3.0, a break in the 60 sessions before the block drops the code
export const WINSOR_Q = 0.01; // threshold-ok: design 3.9, the 1/99 cut-offs
export const ALPHA = 0.02; // threshold-ok: design 3.8, the E1 share of the profit budget
export const HARM_T = -2; // threshold-ok: design 3.9, HARM and the regime veto
export const MIN_SUBSET = 8; // threshold-ok: design 3.9, an era or regime needs 8 blocks to count
export const ERAS_POSITIVE = 2; // threshold-ok: design 3.9, mean above 0 in 2 of 3 eras
export const STRESS = 2; // threshold-ok: design 3.9, the 2x cost stress line
export const PLANTED_PREMIUM = 0.0045; // threshold-ok: design 3.9 power assumption, 45 bp a block
const ADV_WINDOW = TIER_RULES.windowSessions;
const PPM = 1_000_000; // threshold-ok: parts per million

/** The block nights: phase + 21k (the first W1 session onwards), the whole window inside the data. */
export function e1Nights(data: { dates: readonly string[]; phase: number }): number[] {
  const out: number[] = [];
  for (let t = data.phase; t + E1_BLOCK < data.dates.length; t += E1_BLOCK) out.push(t);
  return out;
}

export type Night = {
  readonly t: number;
  readonly d: string;
  /** First session of the window. */
  readonly start: string;
};

export const nightOf = (dates: readonly string[], t: number): Night => ({
  t,
  d: dates[t]!,
  start: dates[t + 1]!,
});

export function isPayer(ex: readonly string[], n: Night): boolean {
  return ex.some((e) => e <= n.d && daysBetween(e, n.start) <= PAYER_DAYS);
}

export const alignedAt = (ex: readonly string[], n: Night): boolean =>
  exDateInLag(ex, n.d, n.start, ALIGNED_FROM, ALIGNED_TO);

/** The committed D-1878 flag (350 to 395 days): report only. */
export const committedAt = (ex: readonly string[], n: Night): boolean =>
  exDateInLag(ex, n.d, n.start, YEAR_FROM, YEAR_TO);

// ---- names-only count -------------------------------------------------------------------------------------------

export type CountRow = {
  readonly d: string;
  readonly flagged: number;
  readonly unflagged: number;
  readonly qualifies: boolean;
};

export type CountResult = {
  /** True when the tier universe and the price-break rule were applied; false is an upper bound from dates alone. */
  readonly tiered: boolean;
  readonly blocks: number;
  readonly qualifying: number;
  readonly floor: number;
  readonly met: boolean;
  readonly rows: readonly CountRow[];
};

const countRow = (d: string, flags: readonly boolean[]): CountRow => {
  const flagged = flags.filter(Boolean).length;
  const unflagged = flags.length - flagged;
  return { d, flagged, unflagged, qualifies: flagged >= MIN_GROUP && unflagged >= MIN_GROUP };
};

const countOf = (tiered: boolean, rows: readonly CountRow[]): CountResult => {
  const qualifying = rows.filter((r) => r.qualifies).length;
  return {
    tiered,
    blocks: rows.length,
    qualifying,
    floor: MIN_QUALIFYING,
    met: qualifying >= MIN_QUALIFYING,
    rows,
  };
};

/**
 * Upper bound from names and dates alone: payers with a bar on D and another inside the window. No tier filter, so it
 * can show that the floor is missed, never that it is met on the universe of the claim.
 */
export function countByDates(data: E1Data): CountResult {
  const rows = e1Nights(data).map((t) => {
    const n = nightOf(data.dates, t);
    const flags: boolean[] = [];
    for (const c of data.codes.values()) {
      if (!c.bars.has(t) || !isPayer(c.ex, n)) continue;
      let later = false;
      for (let u = t + 1; u <= t + E1_BLOCK && !later; u++) later = c.bars.has(u);
      if (later) flags.push(alignedAt(c.ex, n));
    }
    return countRow(n.d, flags);
  });
  return countOf(false, rows);
}

// ---- eligible names (the universe of the claim) -----------------------------------------------------------------

export type Eligible = {
  readonly code: string;
  readonly tier: "U1" | "U2";
  readonly stock: Stock;
  /** Session index of the name's last bar inside the window. */
  readonly end: number;
};

export type Section = Night & {
  readonly regime: RegimeLabel;
  readonly names: readonly Eligible[];
};

/** U1/U2 payers with a later bar, an adjusted close at both ends and no price break from D-60 to the window's end. */
export function buildSections(world: World, data: E1Data): Section[] {
  return e1Nights(data).map((t) => {
    const n = nightOf(data.dates, t);
    const names: Eligible[] = [];
    for (const u of universeAt(world, t)) {
      const c = data.codes.get(u.stock.code);
      if (c === undefined || !isPayer(c.ex, n)) continue;
      const i = u.stock.pos[t]!;
      const last = barAtOrBefore(u.stock, t + E1_BLOCK);
      if (last <= i) continue;
      if (breakBetween(u.stock, Math.max(0, i - BREAK_LOOKBACK), last)) continue;
      const end = u.stock.session[last]!;
      if (c.adj !== null && !(c.adj[t]! > 0 && c.adj[end]! > 0)) continue;
      names.push({ code: u.stock.code, tier: u.tier, stock: u.stock, end });
    }
    return { ...n, regime: world.regime[t]!, names };
  });
}

export function countSections(secs: readonly Section[], data: E1Data): CountResult {
  return countOf(
    true,
    secs.map((s) =>
      countRow(
        s.d,
        s.names.map((e) => alignedAt(data.codes.get(e.code)!.ex, s)),
      ),
    ),
  );
}

// ---- returns and the statistic ----------------------------------------------------------------------------------

export type Value = {
  readonly code: string;
  /** Total return from the close of D to the last close of the window. */
  readonly ret: number;
};

export type Valued = Night & { readonly regime: RegimeLabel; readonly values: readonly Value[] };

export function valueSections(secs: readonly Section[], data: E1Data): Valued[] {
  return secs.map((s) => ({
    t: s.t,
    d: s.d,
    start: s.start,
    regime: s.regime,
    values: s.names.map((e) => {
      const adj = data.codes.get(e.code)!.adj!;
      return { code: e.code, ret: adj[e.end]! / adj[s.t]! - 1 };
    }),
  }));
}

export type Flagger = (code: string, n: Valued) => boolean;

export type BlockValue = { readonly d: string; readonly regime: RegimeLabel; readonly x: number };

/**
 * Winsorised mean of flagged minus winsorised mean of unflagged, both clipped to the SAME 1/99 cut-offs of the night's
 * payers. `charge` is taken off every name's return, flagged or not, before the cut-offs.
 */
export function blockDiff(
  values: readonly Value[],
  flags: readonly boolean[],
  charge: (v: Value) => number = () => 0,
): number | null {
  const net = values.map((v) => v.ret - charge(v));
  const on = net.filter((_, i) => flags[i]);
  const off = net.filter((_, i) => !flags[i]);
  if (on.length < MIN_GROUP || off.length < MIN_GROUP) return null;
  const b = winsorBounds(net, WINSOR_Q)!;
  const clip = (xs: number[]) => xs.map((x) => Math.min(b.hi, Math.max(b.lo, x)));
  return meanOf(clip(on)) - meanOf(clip(off));
}

export function series(
  secs: readonly Valued[],
  flag: Flagger,
  charge: (v: Value, n: Valued) => number = () => 0,
): BlockValue[] {
  const out: BlockValue[] = [];
  for (const s of secs) {
    const x = blockDiff(
      s.values,
      s.values.map((v) => flag(v.code, s)),
      (v) => charge(v, s),
    );
    if (x !== null) out.push({ d: s.d, regime: s.regime, x });
  }
  return out;
}

export type Stat = {
  readonly blocks: number;
  readonly mean: number;
  readonly se: number;
  readonly lag1: number;
  readonly t: number;
  /** One-sided p that the mean is above zero. */
  readonly p: number;
};

export function statOf(xs: readonly number[]): Stat {
  const s = summarise(xs);
  return {
    blocks: s.blocks,
    mean: s.mean,
    se: s.se,
    lag1: s.lag1,
    t: s.blocks < 2 ? 0 : zOf(s.mean, s.se),
    p: s.blocks < 2 ? 1 : pAbove(s.mean, s.se, s.blocks - 1, 0),
  };
}

export type Verdict = "PASS" | "FAIL" | "HARM" | "INCONCLUSIVE";

export type Subset = Stat & { readonly id: string; readonly counts: boolean };

export type E1Test = {
  readonly verdict: Verdict;
  readonly overall: Stat;
  readonly eras: readonly Subset[];
  readonly regimes: readonly Subset[];
};

const subset = (id: string, xs: readonly number[]): Subset => ({
  id,
  counts: xs.length >= MIN_SUBSET,
  ...statOf(xs),
});

export function judge(blocks: readonly BlockValue[]): E1Test {
  const overall = statOf(blocks.map((b) => b.x));
  const eras = ERAS.map((e) =>
    subset(
      e.id,
      blocks.filter((b) => b.d >= e.from && b.d <= e.to).map((b) => b.x),
    ),
  );
  const regimes = [...new Set(blocks.map((b) => b.regime))]
    .filter((r) => r !== "unknown")
    .sort()
    .map((r) =>
      subset(
        r,
        blocks.filter((b) => b.regime === r).map((b) => b.x),
      ),
    );
  let verdict: Verdict;
  if (overall.blocks < MIN_QUALIFYING) verdict = "INCONCLUSIVE";
  else if (overall.t <= HARM_T) verdict = "HARM";
  else {
    const erasUp = eras.filter((e) => e.counts && e.mean > 0).length;
    const vetoed = regimes.some((r) => r.counts && r.t <= HARM_T);
    verdict =
      overall.p <= ALPHA && overall.mean > 0 && erasUp >= ERAS_POSITIVE && !vetoed
        ? "PASS"
        : "FAIL";
  }
  return { verdict, overall, eras, regimes };
}

export const alignedFlagger =
  (data: E1Data): Flagger =>
  (code, n) =>
    alignedAt(data.codes.get(code)!.ex, n);

// ---- placebos ---------------------------------------------------------------------------------------------------

/** Random flags: the same number of flagged names as the real flag on each night, drawn by sha256. */
export function randomFlagger(secs: readonly Valued[], real: Flagger, seed: number): Flagger {
  const chosen = new Map<string, Set<string>>();
  for (const s of secs) {
    const k = s.values.filter((v) => real(v.code, s)).length;
    const order = s.values
      .map((v) => ({ code: v.code, u: hashUnit(`E1|R|${seed}|${s.d}|${v.code}`) }))
      .sort((a, b) => a.u - b.u || (a.code < b.code ? -1 : 1));
    chosen.set(s.d, new Set(order.slice(0, k).map((x) => x.code)));
  }
  return (code, n) => chosen.get(n.d)!.has(code);
}

/**
 * Shuffled ex-dates: each payer borrows another payer's list, one permutation per seed for the whole window. Only names
 * the claim ever tests take part: lists of codes outside it would thin the flags and leave too few blocks to score.
 */
export function shuffledFlagger(secs: readonly Valued[], data: E1Data, seed: number): Flagger {
  const codes = [...new Set(secs.flatMap((s) => s.values.map((v) => v.code)))].sort();
  const shuffled = codes
    .map((code) => ({ code, u: hashUnit(`E1|S|${seed}|${code}`) }))
    .sort((a, b) => a.u - b.u || (a.code < b.code ? -1 : 1))
    .map((x) => x.code);
  const from = new Map(codes.map((c, i) => [c, shuffled[i]!]));
  return (code, n) => alignedAt(data.codes.get(from.get(code)!)!.ex, n);
}

export type PlaceboResult = {
  readonly pass: boolean;
  readonly random: SeedVerdict;
  readonly shuffled: SeedVerdict;
  readonly planted: { readonly pass: boolean; readonly added: number; readonly recovered: number };
};

/**
 * Placebos and a planted control. The real flag gives only its per-night COUNT to the random draw: its statistic is
 * never computed here.
 */
export function runE1Placebo(secs: readonly Valued[], data: E1Data): PlaceboResult {
  const real = alignedFlagger(data);
  const seeds = Array.from({ length: SEEDS }, (_, i) => i);
  const z = (flag: Flagger): number => {
    const s = statOf(series(secs, flag).map((b) => b.x));
    return s.blocks < MIN_QUALIFYING ? Number.POSITIVE_INFINITY : s.t;
  };
  const random = zRule(seeds.map((i) => z(randomFlagger(secs, real, i))));
  const shuffled = zRule(seeds.map((i) => z(shuffledFlagger(secs, data, i))));
  // planted control: a random flag, with and without the premium added to the flagged names before the cut-offs
  const flag = randomFlagger(secs, real, SEEDS);
  const plain = statOf(series(secs, flag).map((b) => b.x)).mean;
  const lifted = statOf(
    series(secs, flag, (v, n) => (flag(v.code, n) ? -PLANTED_PREMIUM : 0)).map((b) => b.x),
  ).mean;
  const recovered = lifted - plain;
  const planted = {
    pass: Math.abs(recovered - PLANTED_PREMIUM) <= PLANTED_PREMIUM / 10, // threshold-ok: within a tenth
    added: PLANTED_PREMIUM,
    recovered,
  };
  return { pass: random.pass && shuffled.pass && planted.pass, random, shuffled, planted };
}

// ---- the look ---------------------------------------------------------------------------------------------------

export type E1Look = {
  readonly verdict: Verdict;
  /** Gross total return: the claim. */
  readonly gross: E1Test;
  /** Same statistic net of the model cost on both groups: can only add a sentence to a PASS. */
  readonly net: E1Test;
  readonly netStress: E1Test;
  readonly netUpgrade: boolean;
  /** Report only. */
  readonly feeOnly: E1Test;
  readonly committedFlag: E1Test;
};

type Costs = { readonly model: number; readonly fee: number };

const median = (xs: number[]): number => {
  const v = [...xs].sort((a, b) => a - b);
  return v[Math.floor((v.length - 1) / 2)]!;
};

/** Per night and code: the model round trip and the fee-only round trip, as fractions. */
function costsOf(secs: readonly Section[], kit: CostKit): Map<string, Costs> {
  const out = new Map<string, Costs>();
  for (const s of secs)
    for (const e of s.names) {
      const k = e.stock;
      const i = k.pos[s.t]!;
      const traded: number[] = [];
      for (let b = i; b >= 0 && k.session[b]! > s.t - ADV_WINDOW; b--)
        traded.push(k.close[b]! * k.volume[b]!);
      const priceMicro = BigInt(Math.round(k.close[i]! * k.rawFactor[i]! * MICRO));
      const advMicro = BigInt(Math.round(median(traded) * MICRO));
      const i2 = { tier: e.tier, advMicro, priceMicro, code: e.code };
      out.set(`${s.d}|${e.code}`, {
        model: kit.roundTripPpm(i2) / PPM,
        fee: kit.feePpm({ priceMicro, code: e.code }) / PPM,
      });
    }
  return out;
}

/** The one look. Fewer than 24 qualifying blocks: nothing is computed. */
export function runE1Look(world: World, data: E1Data, kit: CostKit): E1Look | { verdict: Verdict } {
  const secs = buildSections(world, data);
  if (!countSections(secs, data).met) return { verdict: "INCONCLUSIVE" };
  const valued = valueSections(secs, data);
  const costs = costsOf(secs, kit);
  const real = alignedFlagger(data);
  const net = (scale: number) => (v: Value, n: Valued) =>
    scale * costs.get(`${n.d}|${v.code}`)!.model;
  const gross = judge(series(valued, real));
  const netTest = judge(series(valued, real, net(1)));
  return {
    verdict: gross.verdict,
    gross,
    net: netTest,
    netStress: judge(series(valued, real, net(STRESS))),
    netUpgrade: gross.verdict === "PASS" && netTest.verdict === "PASS",
    feeOnly: judge(series(valued, real, (v, n) => costs.get(`${n.d}|${v.code}`)!.fee)),
    committedFlag: judge(series(valued, (code, n) => committedAt(data.codes.get(code)!.ex, n))),
  };
}
