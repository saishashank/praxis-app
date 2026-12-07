// D-1862: the pre-registered trial of "unproven" picks (strategy signals with no past similar trades,
// n_similar = 0). My portfolio buys such picks only once this trial has PASSED.
//
// Rule, fixed before any result (never tuned afterwards):
//  - A pick's return = close of the 5th session after its night / open of the 1st session after its night
//    - 1 - 0.005 (a flat 0.5 % round-trip cost). It counts only when that 5th session is on or before the
//    as-of day (no look-ahead), and both bars exist.
//  - Window = the first 20 distinct nights (counting from the first unproven pick) that have at least one
//    counted pick. Fewer than 20 = "pending". The window never moves, so a decided verdict never changes.
//  - Our mean = the mean return of all counted picks of the window. It is compared with 2000 random draws:
//    each draw picks, for every window night, as many companies as we had counted picks that night, at random
//    from that night's pool (U1 and U2 companies with status active), using the same return rule (companies
//    with a missing bar are not in the pool). Draw mean = mean of all its drawn returns.
//  - Percentile = share of the draws whose mean is strictly below ours. PASS when it is at least 90 %, else FAIL.
//  - Randomness: mulberry32 with the fixed seed TRIAL_SEED, one stream in night then draw order, so the same
//    data always gives the same verdict (no clock, no Math.random).
//  - The verdict is first known on `decidedD` = the 5th session after the window's last night; My portfolio
//    buys only unproven picks published AFTER that day, and only when the verdict is PASS.
// Pure `runTrial`; the small store below keeps the decided verdict once in run_record (append-only, no migration).
import type { Client } from "@libsql/client";
import { priceMicro } from "@/lib/arena/marketData";
import { type CalendarRow } from "@/lib/data/calendar";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { nthSessionAfter } from "./generate";

type Db = Pick<Client, "execute">;

export const TRIAL_JOB = "unproven-trial";
export const TRIAL_NIGHTS = 20; // threshold-ok: D-1862 pre-registered window of nights
export const TRIAL_DRAWS = 2000; // threshold-ok: D-1862 pre-registered number of random draws
export const TRIAL_SEED = 0x1862_0001; // threshold-ok: D-1862 fixed PRNG seed
export const TRIAL_PASS_PERCENTILE = 90; // threshold-ok: D-1862 pass line, percent of draws beaten
const HOLD_SESSIONS = 5; // threshold-ok: D-1862 the return runs to the 5th session after the night
const COST = 0.005; // threshold-ok: D-1862 flat round-trip cost, 0.5 %
/** D-1867: the score trial uses the same flat round-trip cost. */
export const TRIAL_COST = COST;
const MAX_NIGHTS_LOADED = 30; // threshold-ok: nights read from the bars (the window needs 20 with counted picks)
const CHUNK = 200; // threshold-ok: codes per batched query
const PCT = 100; // threshold-ok: percent base

export type TrialPick = { readonly d: string; readonly code: string };
export type TrialBar = { readonly o: bigint; readonly c: bigint };
/** D-1892: an optional cost of one trade as a FRACTION (0.005 = 0.5 %), by code, night and entry open; default = the flat 0.5 %. */
export type CostFn = (code: string, d: string, entryOpenMicro: bigint) => number;
export const barKey = (code: string, d: string): string => `${code}|${d}`;

export type TrialInput = {
  /** Unproven picks, unique by night and code. */
  readonly picks: readonly TrialPick[];
  /** Open / close by `barKey(code, d)`. */
  readonly bars: ReadonlyMap<string, TrialBar>;
  /** The night's U1/U2 active pool (company codes). */
  readonly pools: ReadonlyMap<string, readonly string[]>;
  readonly calendar: readonly CalendarRow[];
  readonly asOfD: string;
};

export type TrialResult =
  | { readonly state: "pending"; readonly nights: number; readonly picks: number }
  | {
      readonly state: "decided";
      readonly verdict: "PASS" | "FAIL";
      readonly nights: number;
      readonly picks: number;
      /** Mean net return of our picks, ppm. */
      readonly meanPpm: number;
      /** Share of draws strictly below our mean, percent (0..100). */
      readonly percentile: number;
      /** The 5th session after the window's last night: unproven picks of later nights may be bought. */
      readonly decidedD: string;
    };

/** The return of buying at the open of the 1st session after d and selling at the close of the 5th, or null. */
export function tradeReturn(
  code: string,
  d: string,
  bars: ReadonlyMap<string, TrialBar>,
  calendar: readonly CalendarRow[],
  asOfD: string,
  costOf?: CostFn,
): number | null {
  const last = nthSessionAfter(d, HOLD_SESSIONS, calendar);
  if (last > asOfD) return null; // not finished: no look-ahead
  const first = nthSessionAfter(d, 1, calendar);
  const a = bars.get(barKey(code, first));
  const b = bars.get(barKey(code, last));
  if (a === undefined || b === undefined || a.o <= 0n) return null;
  const cost = costOf === undefined ? COST : costOf(code, d, a.o);
  return Number(b.c) / Number(a.o) - 1 - cost; // money-float-ok: statistic, never a price
}

/** mulberry32: a small seeded generator, uniform in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0; // threshold-ok: mulberry32 constants
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1); // threshold-ok: mulberry32 constants
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61); // threshold-ok: mulberry32 constants
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296; // threshold-ok: mulberry32 constants
  };
}

export function runTrial(
  inp: TrialInput,
  seed: number = TRIAL_SEED,
  costOf?: CostFn, // D-1892: shadow re-score with another cost; omitted = the pre-registered flat 0.5 %
): TrialResult {
  // our counted picks by night
  const byNight = new Map<string, number[]>();
  for (const p of [...inp.picks].sort((x, y) => (x.d + x.code < y.d + y.code ? -1 : 1))) {
    const r = tradeReturn(p.code, p.d, inp.bars, inp.calendar, inp.asOfD, costOf);
    if (r === null) continue;
    const list = byNight.get(p.d) ?? [];
    list.push(r);
    byNight.set(p.d, list);
  }
  const nights = [...byNight.keys()].sort();
  const counted = [...byNight.values()].reduce((n, l) => n + l.length, 0);
  if (nights.length < TRIAL_NIGHTS)
    return { state: "pending", nights: nights.length, picks: counted };
  const window = nights.slice(0, TRIAL_NIGHTS);
  const ours = window.flatMap((d) => byNight.get(d)!);
  const mean = ours.reduce((a, b) => a + b, 0) / ours.length;
  // each window night's pool returns (a company with a missing bar is not in the pool)
  const pool = window.map((d) => {
    const rs: number[] = [];
    for (const code of [...(inp.pools.get(d) ?? [])].sort()) {
      const r = tradeReturn(code, d, inp.bars, inp.calendar, inp.asOfD, costOf);
      if (r !== null) rs.push(r);
    }
    return rs;
  });
  const rand = mulberry32(seed); // D-1877: the sl-res trial passes its own fixed seed; D-1862 keeps TRIAL_SEED
  let below = 0;
  for (let i = 0; i < TRIAL_DRAWS; i += 1) {
    let sum = 0;
    let n = 0;
    for (const [k, d] of window.entries()) {
      const rs = pool[k]!.slice();
      const take = Math.min(byNight.get(d)!.length, rs.length);
      for (let j = 0; j < take; j += 1) {
        // partial Fisher-Yates: draw without replacement
        const at = j + Math.floor(rand() * (rs.length - j));
        const tmp = rs[at]!;
        rs[at] = rs[j]!;
        rs[j] = tmp;
        sum += tmp;
        n += 1;
      }
    }
    if (n > 0 && sum / n < mean) below += 1;
  }
  const percentile = (below * PCT) / TRIAL_DRAWS;
  return {
    state: "decided",
    verdict: percentile >= TRIAL_PASS_PERCENTILE ? "PASS" : "FAIL",
    nights: window.length,
    picks: ours.length,
    meanPpm: Math.round(mean * 1_000_000), // threshold-ok: ppm
    percentile,
    decidedD: nthSessionAfter(window[window.length - 1]!, HOLD_SESSIONS, inp.calendar),
  };
}

// ---- store ----

const text = (v: unknown): string => String(v);
const key = (market: string): string => `${TRIAL_JOB}:${market}`;

/** The stored (decided) verdict of the market, or null while none is stored. */
export async function readTrialVerdict(
  db: Db,
  market: string,
): Promise<Extract<TrialResult, { state: "decided" }> | null> {
  // rows-ok: one stored verdict per market
  const r = await db.execute({
    sql: `SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success'
          ORDER BY id DESC LIMIT 1`,
    args: [key(market)],
  });
  if (r.rows.length === 0) return null;
  try {
    const v = JSON.parse(text(r.rows[0]!.details_json)) as Extract<
      TrialResult,
      { state: "decided" }
    >;
    return v.state === "decided" ? v : null;
  } catch {
    return null;
  }
}

/**
 * Reads the unproven picks, the bars of the first and fifth sessions after each night and each night's
 * pool, all bounded by [fromD, asOfD], codes in chunks of 200, no OFFSET (Turso free quota).
 */
export async function loadTrialInput(
  db: Db,
  q: { market: string; fromD: string; asOfD: string; calendar: readonly CalendarRow[] },
): Promise<TrialInput> {
  const pr = await db.execute({
    sql: `SELECT DISTINCT d, code FROM pick
          WHERE market = ? AND n_similar = 0 AND rule_version NOT LIKE 'SL%' AND rule_version NOT LIKE 'CAND%'
            AND d >= ? AND d <= ? ORDER BY d, code`,
    args: [q.market, q.fromD, q.asOfD],
  });
  const all = pr.rows.map((x) => ({ d: text(x.d), code: text(x.code) }));
  // only nights whose 5th session is on or before asOfD can count; the first few of them are read
  const nights = [...new Set(all.map((p) => p.d))]
    .filter((d) => nthSessionAfter(d, HOLD_SESSIONS, q.calendar) <= q.asOfD)
    .slice(0, MAX_NIGHTS_LOADED);
  const picks = all.filter((p) => nights.includes(p.d));
  const pools = new Map<string, string[]>();
  for (const d of nights) {
    const s = await db.execute({
      sql: `SELECT code FROM universe_snapshot
            WHERE market = ? AND tier IN ('U1','U2') AND status = 'active'
              AND d = (SELECT MAX(d) FROM universe_snapshot WHERE market = ? AND d <= ?)
            ORDER BY code`,
      args: [q.market, q.market, d],
    });
    pools.set(
      d,
      s.rows.map((x) => text(x.code)),
    );
  }
  const dates = [
    ...new Set(
      nights.flatMap((d) => [
        nthSessionAfter(d, 1, q.calendar),
        nthSessionAfter(d, HOLD_SESSIONS, q.calendar),
      ]),
    ),
  ].sort();
  const codes = [...new Set([...picks.map((p) => p.code), ...[...pools.values()].flat()])].sort();
  const bars = new Map<string, TrialBar>();
  if (dates.length > 0) {
    const ds = dates.map(() => "?").join(", ");
    for (let i = 0; i < codes.length; i += CHUNK) {
      const part = codes.slice(i, i + CHUNK);
      const qs = part.map(() => "?").join(", ");
      const b = await db.execute({
        sql: `SELECT code, d, o, c FROM price_bar
              WHERE market = ? AND code IN (${qs}) AND d IN (${ds})`,
        args: [q.market, ...part, ...dates],
      });
      for (const x of b.rows) {
        bars.set(barKey(text(x.code), text(x.d)), { o: priceMicro(x.o), c: priceMicro(x.c) });
      }
    }
  }
  return { picks, bars, pools, calendar: q.calendar, asOfD: q.asOfD };
}

/**
 * The trial's state for the market as of `asOfD`: the stored verdict when decided, else computed now;
 * a newly decided verdict is stored once (a re-run keeps the first). Compute only happens while pending.
 */
export async function trialVerdict(
  db: Db,
  q: {
    market: string;
    fromD: string;
    asOfD: string;
    calendar: readonly CalendarRow[];
    now: string;
  },
): Promise<TrialResult> {
  const stored = await readTrialVerdict(db, q.market);
  if (stored !== null) return stored;
  const result = runTrial(await loadTrialInput(db, q));
  if (result.state === "decided") {
    await recordSuccessOnce(db, {
      job: TRIAL_JOB,
      market: q.market,
      concurrencyKey: key(q.market),
      scheduledFor: q.asOfD,
      now: q.now,
      itemsProcessed: result.picks,
      details: result,
    });
  }
  return result;
}

/** May My portfolio buy an unproven pick published on `pubD`? Only after a PASS, on nights after `decidedD`. */
export function unprovenAllowed(r: TrialResult, pubD: string): boolean {
  return r.state === "decided" && r.verdict === "PASS" && pubD > r.decidedD;
}
