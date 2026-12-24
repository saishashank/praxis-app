// D-1912 Stage 0: IN cleaning (pure, deterministic). Turns a raw bhavcopy panel into adjusted series plus the flags the
// Stage A engine needs. Nothing here computes a measure (A-D1-02 or any other) or a ranking; it only repairs prices and
// says which share may be scored, traded, or counted in the universe on each of its rows.
//
//   1. Adjustment chain from PREVCLOSE. factor_t = PREVCLOSE_t / CLOSE_(previous row). When it deviates from 1 by more
//      than FACTOR_TOL the day is a corporate-action day (split, bonus, consolidation, rights, demerger; NSE re-bases
//      PREVCLOSE for them). Adjusted price = raw price x the product of the factors of every LATER event, so the latest
//      row is raw and every earlier row is on today's share basis.
//   2. Unexplained break. An adjusted day-on-day close move beyond BREAK_BOUND (with or without a factor) marks a break.
//      The share is out of the scored universe for BREAK_EXCLUDE_SESSIONS sessions from the break day, and its adjusted
//      series restarts there: the rows before the break are never used again (the history count starts again at the break).
//   3. Circuit locks. No fill on a locked day: OPEN = HIGH = LOW, or the open equals the previous high and the day closed
//      >= +LOCK_MOVE above PREVCLOSE (upper lock), or the open equals the previous low and the day closed <= -LOCK_MOVE.
//   4. Price return only: no dividend is added (NSE's PREVCLOSE already removes some cash dividends, which are then
//      treated as factors when they exceed FACTOR_TOL; a report-only rerun with them removed is listed in the prereg).
//   5. Liquid universe: the top two stored IN tiers (IN_TIERS.u1 and u2). U1 (median traded value >= 189.2M INR, top 514)
//      is contained in U2's value floor (88.7M INR), so the rule is the U2 floor: median daily traded value over the last
//      60 sessions >= LIQUID_MEDIAN_VALUE_INR with at least LIQUID_MIN_ROWS rows in the window and a listing of at least
//      LISTED_MIN_DAYS calendar days (shares present on the first loaded day count as old), plus a raw close >= PRICE_FLOOR.
//      The U2 market-cap floor cannot be applied (no share counts on disk): a recorded deviation.
import { IN_TIERS } from "@/lib/market/seed/in/tickTable.mjs";
import type { Entity } from "./bhavcopy";

/** ETFs and mutual-fund units carry an ISIN starting with this; they are not shares and are out of the universe. */
export const FUND_ISIN_PREFIX = "INF"; // threshold-ok: D-1912 fund ISIN prefix

/** |PREVCLOSE / previous CLOSE - 1| above this is a corporate-action day (0.5 %). */
export const FACTOR_TOL = 0.005; // threshold-ok: D-1912 adjustment-factor tolerance
/** An adjusted close-to-close move beyond this is a break (30 %; exchange bands are 20 % or less for most shares). */
export const BREAK_BOUND = 0.3; // threshold-ok: D-1912 unexplained-break bound
/** Sessions a share is out of the scored universe from its break day (the break day is the first of them). */
export const BREAK_EXCLUDE_SESSIONS = 60; // threshold-ok: D-1912 break exclusion, one liquidity window
/** A close-to-close move of this size from an open at the previous high (low) is a lock-limit day (19.5 %). */
export const LOCK_MOVE = 0.195; // threshold-ok: D-1912 circuit-lock move (reviewer C)
/** Two prices are "equal" within half the smallest tick. */
export const PRICE_EQ_TOL = 0.005; // threshold-ok: D-1912 half a one-paisa tick
/** Raw close floor in INR for the scored universe. */
export const PRICE_FLOOR_INR = 50; // threshold-ok: D-1912 price floor
export const LIQUID_WINDOW_SESSIONS = IN_TIERS.windowSessions;
export const LIQUID_MIN_ROWS = IN_TIERS.u1.minSessions;
/** The U2 value floor in INR (the lower of the two kept tiers; U1 lies inside it). */
export const LIQUID_MEDIAN_VALUE_INR = Number(IN_TIERS.u2.advMicro / 1_000_000n);
export const LISTED_MIN_DAYS = IN_TIERS.u2.listedDays;
/** Rows of the current (post-break) segment a share needs before it is scored: the A-D1-02 look-back. */
export const MIN_HISTORY_ROWS = 250; // threshold-ok: D-1912 A-D1-02 look-back (D-1908 lookback 250)

/**
 * The split / bonus / consolidation detector (D-1912 follow-up). NSE's PREVCLOSE is not re-based for these, so a day t whose
 * raw OPEN over the previous raw CLOSE lies within SPLIT_RATIO_TOL (relative) of a standard ratio is a candidate; it is
 * confirmed when the median traded QUANTITY of the next SPLIT_WINDOW rows over that of the previous SPLIT_WINDOW rows is within
 * a factor SPLIT_QTY_FACTOR of 1 / ratio AND the median traded VALUE ratio lies in SPLIT_VALUE_RANGE, AND the day's CLOSE over the
 * previous CLOSE is within SPLIT_CLOSE_TOL (relative; SPLIT_CLOSE_TOL_NEAR_ONE for ratios between 1/2 and 1) of the ratio (a split keeps the price level; a demerger, a crash or a
 * gap does not), AND the day is not flat (open = high = low) and its own quantity is at least the lower quantity bound (a
 * lock-limit day at -20 % looks like a 1:4 bonus but trades next to nothing). Confirmed: the ratio itself is the factor for every earlier price (no break). A day PREVCLOSE already
 * re-based (a factor event) is never a candidate, so nothing is adjusted twice; an ISIN bridge is one entity, so the
 * detector runs across it once.
 * Ratios: splits 1/2, 1/4, 1/5, 1/10, 2/5 (face value 5 to 2); bonuses n:m give m/(n+m): 1:1 = 1/2, 1:2 = 2/3, 2:1 = 1/3,
 * 1:4 = 4/5, 3:1 = 1/4, 1:3 = 3/4, 3:2 = 2/5; consolidations 2, 5, 10.
 */
export const SPLIT_RATIOS: readonly number[] = [
  0.1, // threshold-ok: D-1912 split 1/10
  0.2, // threshold-ok: D-1912 split 1/5
  0.25, // threshold-ok: D-1912 split 1/4, bonus 3:1
  1 / 3, // threshold-ok: D-1912 bonus 2:1
  0.4, // threshold-ok: D-1912 split 2/5, bonus 3:2
  0.5, // threshold-ok: D-1912 split 1/2, bonus 1:1
  2 / 3, // threshold-ok: D-1912 bonus 1:2
  0.75, // threshold-ok: D-1912 bonus 1:3
  0.8, // threshold-ok: D-1912 bonus 1:4
  2, // threshold-ok: D-1912 consolidation 2
  5, // threshold-ok: D-1912 consolidation 5
  10, // threshold-ok: D-1912 consolidation 10
];
export const SPLIT_RATIO_TOL = 0.03; // threshold-ok: D-1912 open-to-close ratio tolerance
export const SPLIT_WINDOW = 20; // threshold-ok: D-1912 median window in rows
export const SPLIT_MIN_ROWS = 10; // threshold-ok: D-1912 rows needed each side to confirm
export const SPLIT_QTY_FACTOR = 2; // threshold-ok: D-1912 quantity tolerance factor
export const SPLIT_VALUE_RANGE: readonly [number, number] = [0.4, 2.5]; // threshold-ok: D-1912 value-median ratio range
export const SPLIT_CLOSE_TOL = 0.1; // threshold-ok: D-1912 close ratio tolerance (keeps demergers out)
/** Ratios in (1/2, 1) overlap what a 20 % or 25 % circuit move looks like, so their close must match more tightly. */
export const SPLIT_CLOSE_TOL_NEAR_ONE = 0.03; // threshold-ok: D-1912 tight close tolerance for bonus ratios 2/3 to 4/5

function medianOf(xs: readonly number[]): number {
  return sortedMedian([...xs].sort((a, b) => a - b));
}

/** The confirmed standard ratio of a split on row i, or null. */
export function detectSplit(e: Entity, i: number): number | null {
  if (i < SPLIT_MIN_ROWS || i + SPLIT_MIN_ROWS > e.s.length) return null;
  const r = e.open[i]! / e.close[i - 1]!;
  let std = 0;
  for (const x of SPLIT_RATIOS) if (Math.abs(r / x - 1) <= SPLIT_RATIO_TOL) std = x;
  if (std === 0) return null;
  const closeTol = std > 0.5 && std < 1 ? SPLIT_CLOSE_TOL_NEAR_ONE : SPLIT_CLOSE_TOL;
  if (Math.abs(e.close[i]! / e.close[i - 1]! / std - 1) > closeTol) return null;
  // a lock-limit day trades next to nothing, and a split day trades freely: reject a flat day (open = high = low)
  if (
    Math.abs(e.open[i]! - e.high[i]!) <= PRICE_EQ_TOL &&
    Math.abs(e.open[i]! - e.low[i]!) <= PRICE_EQ_TOL
  )
    return null;
  const before = e.qty.slice(Math.max(0, i - SPLIT_WINDOW), i);
  const after = e.qty.slice(i, i + SPLIT_WINDOW);
  const qb = medianOf(before);
  if (!(qb > 0)) return null;
  const q = medianOf(after) / qb;
  const want = 1 / std;
  if (e.qty[i]! / qb < want / SPLIT_QTY_FACTOR) return null; // the day itself must trade at the new share count
  if (q < want / SPLIT_QTY_FACTOR || q > want * SPLIT_QTY_FACTOR) return null;
  const vb = medianOf(e.value.slice(Math.max(0, i - SPLIT_WINDOW), i));
  if (!(vb > 0)) return null;
  const v = medianOf(e.value.slice(i, i + SPLIT_WINDOW)) / vb;
  return v >= SPLIT_VALUE_RANGE[0] && v <= SPLIT_VALUE_RANGE[1] ? std : null;
}

export type CleanEntity = {
  readonly id: string;
  readonly n: number;
  readonly s: readonly number[];
  /** Adjusted prices. */
  readonly o: Float64Array;
  readonly h: Float64Array;
  readonly l: Float64Array;
  readonly c: Float64Array;
  readonly rawClose: readonly number[];
  readonly value: readonly number[];
  readonly event: Uint8Array;
  /** Rows where the split detector confirmed a split, bonus or consolidation. */
  readonly split: Uint8Array;
  readonly isBreak: Uint8Array;
  /** Row where the current segment starts (the latest break row at or before this row, else 0). */
  readonly segStart: Int32Array;
  readonly noFill: Uint8Array;
  readonly liquid: Uint8Array;
  readonly excludedByBreak: Uint8Array;
  /** An ETF or fund unit (ISIN prefix INF): kept in the panel, never eligible and never a regime member. */
  readonly fund: boolean;
  /** Liquid, above the floor, not break-excluded, and a full look-back since the segment start. */
  readonly eligible: Uint8Array;
  /** Liquid, above the floor, not break-excluded (no history needed): the regime proxy's members. */
  readonly regimeOk: Uint8Array;
};

export type CleanPanel = {
  readonly sessions: readonly string[];
  readonly entities: readonly CleanEntity[];
  readonly factorEvents: number;
  readonly splitEvents: number;
  readonly breaks: number;
};

const DAY_MS = 86_400_000; // threshold-ok: milliseconds per day
const dayDiff = (a: string, b: string): number => (Date.parse(b) - Date.parse(a)) / DAY_MS;

/** Median of a sorted array (even length: the mean of the two middle values). */
function sortedMedian(a: readonly number[]): number {
  const n = a.length;
  return n % 2 === 1 ? a[(n - 1) / 2]! : (a[n / 2 - 1]! + a[n / 2]!) / 2;
}

function insertSorted(a: number[], x: number): void {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  a.splice(lo, 0, x);
}

function removeSorted(a: number[], x: number): void {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  a.splice(lo, 1);
}

/** Clean one share. `sessions` is the panel calendar (for the listing-age test). */
export function cleanEntity(e: Entity, sessions: readonly string[]): CleanEntity {
  const n = e.s.length;
  const fund = e.isins.some((x) => x.startsWith(FUND_ISIN_PREFIX));
  const o = new Float64Array(n);
  const h = new Float64Array(n);
  const l = new Float64Array(n);
  const c = new Float64Array(n);
  const event = new Uint8Array(n);
  const split = new Uint8Array(n);
  const isBreak = new Uint8Array(n);
  const segStart = new Int32Array(n);
  const noFill = new Uint8Array(n);
  const liquid = new Uint8Array(n);
  const excludedByBreak = new Uint8Array(n);
  const eligible = new Uint8Array(n);
  const regimeOk = new Uint8Array(n);
  const factor = new Float64Array(n).fill(1);
  for (let i = 1; i < n; i++) {
    const f = e.prev[i]! / e.close[i - 1]!;
    if (Math.abs(f - 1) > FACTOR_TOL) {
      event[i] = 1;
      factor[i] = f;
    } else {
      const std = detectSplit(e, i);
      if (std !== null) {
        split[i] = 1;
        factor[i] = std;
      }
    }
  }
  // adjusted = raw x product of the factors of every later event (the event row itself is on the new basis)
  let cum = 1;
  for (let i = n - 1; i >= 0; i--) {
    o[i] = e.open[i]! * cum;
    h[i] = e.high[i]! * cum;
    l[i] = e.low[i]! * cum;
    c[i] = e.close[i]! * cum;
    cum *= factor[i]!;
  }
  let seg = 0;
  let lastBreakS = -Infinity;
  const win: number[] = [];
  let lo = 0; // first row inside the liquidity window
  for (let i = 0; i < n; i++) {
    if (i > 0 && Math.abs(c[i]! / c[i - 1]! - 1) > BREAK_BOUND) {
      isBreak[i] = 1;
      seg = i;
      lastBreakS = e.s[i]!;
    }
    segStart[i] = seg;
    excludedByBreak[i] = e.s[i]! - lastBreakS < BREAK_EXCLUDE_SESSIONS ? 1 : 0;
    // circuit lock
    const flat =
      Math.abs(e.open[i]! - e.high[i]!) <= PRICE_EQ_TOL &&
      Math.abs(e.open[i]! - e.low[i]!) <= PRICE_EQ_TOL;
    let locked = flat;
    if (!locked && i > 0) {
      const scale = split[i] === 1 ? factor[i]! : e.prev[i]! / e.close[i - 1]!;
      const move =
        split[i] === 1 ? e.close[i]! / (e.close[i - 1]! * scale) - 1 : e.close[i]! / e.prev[i]! - 1;
      if (Math.abs(e.open[i]! - e.high[i - 1]! * scale) <= PRICE_EQ_TOL && move >= LOCK_MOVE)
        locked = true;
      else if (Math.abs(e.open[i]! - e.low[i - 1]! * scale) <= PRICE_EQ_TOL && move <= -LOCK_MOVE)
        locked = true;
    }
    noFill[i] = locked ? 1 : 0;
    // liquidity: median traded value over the rows whose session is within the last 60 sessions
    insertSorted(win, e.value[i]!);
    while (e.s[lo]! <= e.s[i]! - LIQUID_WINDOW_SESSIONS) {
      removeSorted(win, e.value[lo]!);
      lo++;
    }
    const old = e.s[0] === 0 || dayDiff(sessions[e.s[0]!]!, sessions[e.s[i]!]!) >= LISTED_MIN_DAYS;
    const isLiquid =
      win.length >= LIQUID_MIN_ROWS && sortedMedian(win) >= LIQUID_MEDIAN_VALUE_INR && old;
    liquid[i] = isLiquid ? 1 : 0;
    const ok = !fund && isLiquid && e.close[i]! >= PRICE_FLOOR_INR && excludedByBreak[i] === 0;
    regimeOk[i] = ok ? 1 : 0;
    eligible[i] = ok && i - seg + 1 >= MIN_HISTORY_ROWS ? 1 : 0;
  }
  return {
    id: e.id,
    n,
    s: e.s,
    o,
    h,
    l,
    c,
    rawClose: e.close,
    value: e.value,
    fund,
    event,
    split,
    isBreak,
    segStart,
    noFill,
    liquid,
    excludedByBreak,
    eligible,
    regimeOk,
  };
}

export function cleanPanel(p: {
  sessions: readonly string[];
  entities: readonly Entity[];
}): CleanPanel {
  const entities = p.entities.map((e) => cleanEntity(e, p.sessions));
  let factorEvents = 0;
  let splitEvents = 0;
  let breaks = 0;
  for (const e of entities) {
    for (let i = 0; i < e.n; i++) {
      factorEvents += e.event[i]!;
      splitEvents += e.split[i]!;
      breaks += e.isBreak[i]!;
    }
  }
  return { sessions: p.sessions, entities, factorEvents, splitEvents, breaks };
}

/** The row of `e` at session `s`, or -1 when it did not trade that day. */
export function rowAt(e: CleanEntity, s: number): number {
  let lo = 0;
  let hi = e.n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = e.s[mid]!;
    if (v === s) return mid;
    if (v < s) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

/** The last row at or before session `s`, or -1 when the share had not started. */
export function rowAtOrBefore(e: CleanEntity, s: number): number {
  let lo = 0;
  let hi = e.n - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (e.s[mid]! <= s) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}
