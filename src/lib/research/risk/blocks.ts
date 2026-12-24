// D-1922: one cross-section per block night (design 3.0 to 3.6). Measures use bars up to the night D; every outcome
// starts with the return D to D+1 and ends at D+20. Forward returns appear only as absolute values or squared sums in
// anything a test prints; the signed member moves kept here serve the basket average alone.
import { TIER_RULES, assignTiers } from "@/lib/data/universe/tiers.mjs";
import { D1_ANGLES } from "@/lib/cortex/angles/d1";
import { D2_ANGLES } from "@/lib/cortex/angles/d2";
import { D4_ANGLES } from "@/lib/cortex/angles/d4";
import type { AngleDef, AsOfView } from "@/lib/cortex/angles/types";
import type { RegimeLabel } from "@/lib/agents/regime";
import { breakBetween, MICRO, type Stock, type World } from "./data";
import type { AppKit, KitCode } from "./kit";
import { BLOCK, WINDOWS, type WindowName } from "./windows";

export const MIN_CODES = 50; // threshold-ok: design 3.0, at least 50 codes
export const SIGMA_BARS = 60; // threshold-ok: design 3.0, the 60-session estimate
export const MIN_OUTCOME_BARS = 18; // threshold-ok: design 3.4, at least 18 of 20 bars
export const ADV_SESSIONS = 20; // threshold-ok: design 3.5 L-fit, 20-session average traded value
export const LIQUIDITY_PARCEL_AUD = 2000; // threshold-ok: design 3.5 L-fit, A$2,000
export const LIQUIDITY_ADV_MULTIPLE = 200; // threshold-ok: design 3.5 L-fit, ADV20 >= 200 x parcel
export const LIQUIDITY_DAY_MULTIPLE = 20; // threshold-ok: design 3.5 L-fit, a session trades >= 20 x parcel
const SURVIVOR_BARS = 260; // threshold-ok: enough bars for the 200-session average of SL.v1
const SURVIVOR_BREAK_BARS = 200; // threshold-ok: a break inside the longest SL.v1 window leaves the code out
const LONG_WINDOW = 252; // threshold-ok: A-D4-08 window
const RANGE_WINDOW = 20; // threshold-ok: A-D2-04 window
const ADV_MEDIAN = 60; // threshold-ok: A-D2-10 median window
const ATR_LOOKBACK = 252; // threshold-ok: A-D1-06 first grid point
const EXIT_GRID = { ratio: 0.5, sessions: 5 } as const; // threshold-ok: A-D2-10 first grid point

export type Level = "m1" | "all";

export type Row = {
  readonly code: string;
  readonly sigma60: number | null;
  /** Root mean square of the next 20 daily returns. */
  readonly realised: number | null;
  /** |open D+1 to close D+20|. */
  readonly absR20: number | null;
  /** Signed member move, only for the basket average; never summed into an output. */
  readonly basketLeg: number | null;
  readonly adv20: number | null;
  /** Share of the next 20 sessions with traded value of at least 20 parcels (a missing bar is zero). */
  readonly liqShare: number | null;
  /** Higher = more volatile (A-D4-08 and A-D2-04, turned around). */
  readonly vLong: number | null;
  readonly vRange: number | null;
  /** A-D1-06 value (high = low volatility against its own history). */
  readonly vState: number | null;
  /** A-D2-10 flag. */
  readonly exitFlag: boolean | null;
  /** ln(next-20 median traded value / 60-session median to D). */
  readonly exitOutcome: number | null;
};

export type Survivor = {
  readonly code: string;
  /** Position in the SL.v1 order, from 0. */
  readonly rank: number;
  readonly row: Row | null;
  /** stop distance / (close x sigma60 x sqrt 20). */
  readonly k: number | null;
  /** Did the price move at least the stop distance, up or down, inside 20 sessions from the D+1 open? */
  readonly touched: boolean | null;
  /** The 60 daily returns to D (complete), or null. */
  readonly trailing: Float64Array | null;
  /** The 20 daily returns after D (NaN where a bar is missing). */
  readonly next: Float64Array | null;
  readonly industry: string | null;
};

export type Section = {
  /** Session index and date of the block night D. */
  readonly t: number;
  readonly d: string;
  readonly regime: RegimeLabel;
  readonly rows: readonly Row[];
  readonly survivors: readonly Survivor[];
};

/** The block nights of a window: phase + 20k, night inside the window and D+20 inside it too. */
export function blockNights(world: World, window: WindowName | "pooled"): number[] {
  const from = window === "w1" ? WINDOWS.w1.from : WINDOWS.w0.from;
  const to = window === "w0" ? WINDOWS.w0.to : WINDOWS.w1.to;
  const n = world.dates.length;
  const out: number[] = [];
  const start = ((world.phase % BLOCK) + BLOCK) % BLOCK;
  for (let t = start; t + BLOCK < n; t += BLOCK)
    if (world.dates[t]! >= from && world.dates[t + BLOCK]! <= to) out.push(t);
  return out;
}

const micro = (x: number): bigint => BigInt(Math.round(x * MICRO));

/** Index of the last bar at or before session t, or -1. */
export function barAtOrBefore(s: Stock, t: number): number {
  let lo = 0;
  let hi = s.session.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (s.session[mid]! <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

const tradedAt = (s: Stock, bar: number): number => (bar < 0 ? 0 : s.close[bar]! * s.volume[bar]!);

const median = (xs: number[]): number => {
  const v = [...xs].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 === 1 ? v[m]! : (v[m - 1]! + v[m]!) / 2;
};

/** The universe at night t: the app's tiers over the bars up to t; U1 and U2, active. */
export function universeAt(world: World, t: number): { stock: Stock; tier: "U1" | "U2" }[] {
  const from = Math.max(0, t - TIER_RULES_WINDOW + 1);
  const inputs: Parameters<typeof assignTiers>[0] = [];
  const byCode = new Map<string, Stock>();
  for (const s of world.stocks) {
    const i = s.pos[t]!;
    if (i < 0) continue;
    const traded: bigint[] = [];
    for (let b = i; b >= 0 && s.session[b]! >= from; b--) traded.push(micro(tradedAt(s, b)));
    byCode.set(s.code, s);
    inputs.push({
      code: s.code,
      priceMicro: micro(s.close[i]! * s.rawFactor[i]!),
      tradedMicro: traded,
      listedSince: world.dates[s.session[0]!]!,
    });
  }
  const tiers = assignTiers(inputs, world.dates[t]!);
  const out: { stock: Stock; tier: "U1" | "U2" }[] = [];
  for (const [code, v] of tiers)
    if (v.status === "active" && (v.tier === "U1" || v.tier === "U2"))
      out.push({ stock: byCode.get(code)!, tier: v.tier });
  return out.sort((a, b) => (a.stock.code < b.stock.code ? -1 : 1));
}
const TIER_RULES_WINDOW = TIER_RULES.windowSessions;

/** The registered angles read bars through this narrow view of one code. */
function viewOf(world: World, stock: Stock): AsOfView {
  return {
    sessions: world.dates,
    barCount: (_code: string, t: number) => barAtOrBefore(stock, t) + 1,
    adj: (_code: string, t: number, count: number) => {
      const end = barAtOrBefore(stock, t) + 1;
      const d: string[] = [];
      const adj: { high: bigint; low: bigint; close: bigint; open: bigint }[] = [];
      const adjClose: bigint[] = [];
      const adjVolume: bigint[] = [];
      for (let b = Math.max(0, end - count); b < end; b++) {
        d.push(world.dates[stock.session[b]!]!);
        const close = micro(stock.close[b]!);
        adj.push({
          open: close,
          high: micro(stock.high[b]!),
          low: micro(stock.low[b]!),
          close,
        });
        adjClose.push(close);
        adjVolume.push(BigInt(Math.round(stock.volume[b]!)));
      }
      return { d, adj, adjClose, adjVolume };
    },
  } as unknown as AsOfView;
}

const angle = (list: readonly AngleDef[], id: string): AngleDef => list.find((a) => a.id === id)!;
const A408 = angle(D4_ANGLES, "A-D4-08");
const A204 = angle(D2_ANGLES, "A-D2-04");
const A106 = angle(D1_ANGLES, "A-D1-06");
const A210 = angle(D2_ANGLES, "A-D2-10");

const numberOf = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

export type BuildOptions = {
  readonly level: Level;
  /** Also compute the V-state and L-exit inputs. */
  readonly extra?: boolean;
};

function dailyReturn(s: Stock, bar: number): number {
  return s.close[bar]! / s.close[bar - 1]! - 1;
}

/** The measures and outcomes of one universe code at night t, or null when a price break drops it from the block. */
function rowOf(
  world: World,
  kit: AppKit,
  s: Stock,
  t: number,
  o: BuildOptions,
): { row: Row; i: number; last: number } | null {
  const i = s.pos[t]!;
  const last = barAtOrBefore(s, t + BLOCK);
  if (breakBetween(s, Math.max(0, i - SIGMA_BARS), last)) return null;
  let sigma60: number | null = null;
  if (i >= SIGMA_BARS) {
    const closes: bigint[] = [];
    for (let b = i - SIGMA_BARS; b <= i; b++) closes.push(micro(s.close[b]!));
    sigma60 = kit.dailyVol60(closes, SIGMA_BARS);
  }
  let sum = 0;
  for (let b = i + 1; b <= last; b++) sum += dailyReturn(s, b) ** 2;
  const enough = last - i >= MIN_OUTCOME_BARS;
  const realised = enough ? Math.sqrt(sum / BLOCK) : null;
  const none = {
    code: s.code,
    sigma60,
    realised,
    absR20: null,
    basketLeg: null,
    adv20: null,
    liqShare: null,
    vLong: null,
    vRange: null,
    vState: null,
    exitFlag: null,
    exitOutcome: null,
  } satisfies Row;
  if (o.level === "m1") return { row: none, i, last };
  const entry = s.pos[t + 1]!;
  const leg =
    enough && entry >= 0 && s.open[entry]! > 0 ? s.close[last]! / s.open[entry]! - 1 : null;
  let adv20: number | null = null;
  if (s.session[0]! <= t - ADV_SESSIONS + 1) {
    let v = 0;
    for (let u = t - ADV_SESSIONS + 1; u <= t; u++) v += tradedAt(s, s.pos[u]!);
    adv20 = v / ADV_SESSIONS;
  }
  const dayFloor = LIQUIDITY_DAY_MULTIPLE * LIQUIDITY_PARCEL_AUD;
  const ahead: number[] = [];
  for (let u = t + 1; u <= t + BLOCK; u++) ahead.push(tradedAt(s, s.pos[u]!));
  const view = viewOf(world, s);
  const measure = (a: AngleDef, grid: Record<string, number>, breakBars: number) =>
    breakBetween(s, Math.max(0, i - breakBars), i) ? undefined : a.compute!(view, s.code, t, grid);
  const long = numberOf(measure(A408, { window: LONG_WINDOW }, LONG_WINDOW));
  const range = numberOf(measure(A204, { window: RANGE_WINDOW }, RANGE_WINDOW));
  let vState: number | null = null;
  let exitFlag: boolean | null = null;
  let exitOutcome: number | null = null;
  if (o.extra) {
    vState = numberOf(measure(A106, { lookback: ATR_LOOKBACK }, ATR_LOOKBACK + SIGMA_BARS));
    const gate = measure(A210, EXIT_GRID, ADV_MEDIAN + EXIT_GRID.sessions) as
      { flag?: string } | undefined;
    if (gate?.flag !== undefined) exitFlag = gate.flag === "liquidity_exit";
    if (i + 1 >= ADV_MEDIAN) {
      const past: number[] = [];
      for (let b = i - ADV_MEDIAN + 1; b <= i; b++) past.push(tradedAt(s, b));
      const [before, after] = [median(past), median(ahead)];
      if (before > 0 && after > 0) exitOutcome = Math.log(after / before);
    }
  }
  return {
    i,
    last,
    row: {
      ...none,
      absR20: leg === null ? null : Math.abs(leg),
      basketLeg: leg,
      adv20,
      liqShare: ahead.filter((v) => v >= dayFloor).length / BLOCK,
      vLong: long === null ? null : -long,
      vRange: range === null ? null : 1 - range,
      vState,
      exitFlag,
      exitOutcome,
    },
  };
}

/** The SL.v1 survivors of night t from bars up to t only (no outcome is read). */
export function selectSurvivors(
  world: World,
  kit: AppKit,
  t: number,
  universe: readonly { stock: Stock; tier: "U1" | "U2" }[],
): { code: string; stopMicro: bigint }[] {
  const codes: KitCode[] = [];
  for (const { stock: s, tier } of universe) {
    const i = s.pos[t]!;
    if (breakBetween(s, Math.max(0, i - SURVIVOR_BREAK_BARS), i)) continue;
    const bars = [];
    for (let b = Math.max(0, i - SURVIVOR_BARS + 1); b <= i; b++)
      bars.push({
        d: world.dates[s.session[b]!]!,
        openMicro: micro(s.open[b]! > 0 ? s.open[b]! : s.close[b]!),
        highMicro: micro(s.high[b]!),
        lowMicro: micro(s.low[b]!),
        closeMicro: micro(s.close[b]!),
        volume: s.volume[b]!,
      });
    codes.push({ code: s.code, tier, bars });
  }
  return [...kit.survivors(codes, world.dates[t]!)];
}

function survivorsAt(
  world: World,
  kit: AppKit,
  t: number,
  universe: readonly { stock: Stock; tier: "U1" | "U2" }[],
  rows: ReadonlyMap<string, { row: Row; i: number; last: number }>,
): Survivor[] {
  const byCode = new Map(universe.map(({ stock }) => [stock.code, stock]));
  return selectSurvivors(world, kit, t, universe).map((x, rank): Survivor => {
    const s = byCode.get(x.code)!;
    const hit = rows.get(x.code);
    const base = {
      code: x.code,
      rank,
      row: hit?.row ?? null,
      k: null,
      touched: null,
      trailing: null,
      next: null,
      industry: world.industry.get(x.code) ?? null,
    } satisfies Survivor;
    if (hit === undefined) return base;
    const { row, i, last } = hit;
    const distance = s.close[i]! - Number(x.stopMicro) / MICRO;
    const k =
      row.sigma60 !== null && row.sigma60 > 0 && distance > 0
        ? distance / s.close[i]! / (row.sigma60 * Math.sqrt(BLOCK))
        : null;
    let touched: boolean | null = null;
    const entry = s.pos[t + 1]!;
    if (last - i >= MIN_OUTCOME_BARS && entry >= 0 && s.open[entry]! > 0 && distance > 0) {
      const open = s.open[entry]!;
      touched = false;
      for (let b = entry; b <= last; b++)
        if (s.high[b]! >= open + distance || s.low[b]! <= open - distance) touched = true;
    }
    let trailing: Float64Array | null = null;
    if (i >= SIGMA_BARS && s.session[i - SIGMA_BARS] === t - SIGMA_BARS) {
      trailing = new Float64Array(SIGMA_BARS);
      for (let j = 0; j < SIGMA_BARS; j++) trailing[j] = dailyReturn(s, i - SIGMA_BARS + 1 + j);
    }
    const next = new Float64Array(BLOCK).fill(Number.NaN);
    for (let u = t + 1; u <= t + BLOCK; u++) {
      const b = s.pos[u]!;
      if (b > 0 && s.session[b - 1] === u - 1) next[u - t - 1] = dailyReturn(s, b);
    }
    return { ...base, k, touched, trailing, next };
  });
}

/** One block; null when the universe has fewer than 50 codes. */
export function buildSection(
  world: World,
  kit: AppKit,
  t: number,
  o: BuildOptions,
): Section | null {
  const universe = universeAt(world, t);
  if (universe.length < MIN_CODES) return null;
  const rows = new Map<string, { row: Row; i: number; last: number }>();
  for (const { stock } of universe) {
    const hit = rowOf(world, kit, stock, t, o);
    if (hit !== null) rows.set(stock.code, hit);
  }
  return {
    t,
    d: world.dates[t]!,
    regime: world.regime[t] ?? "unknown",
    rows: [...rows.values()].map((x) => x.row),
    survivors: o.level === "m1" ? [] : survivorsAt(world, kit, t, universe, rows),
  };
}

export function buildSections(
  world: World,
  kit: AppKit,
  nights: readonly number[],
  o: BuildOptions,
): Section[] {
  const out: Section[] = [];
  for (const t of nights) {
    const s = buildSection(world, kit, t, o);
    if (s !== null) out.push(s);
  }
  return out;
}
