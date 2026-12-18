// D-1908 (2): the pre-registered forward trial of the SL.52h shadow (docs/research/prereg/D-1908.json). SHADOW ONLY: a
// verdict is recorded and reported, never acted on. The rule is frozen:
//  - blocks that do not overlap (so the bets form a martingale): block 1 uses the first stored night; its entry is the
//    open of the 1st session after the night, its exit the close of the 20th session after it; the next block uses the
//    first stored night on or after the previous block's exit session; a block counts once its exit session is on or
//    before the as-of day (no look-ahead);
//  - block value x = mean net return of the SL.52h codes minus that of the SL.v1 codes of the same night (codes with both
//    bars only), net return = exit close / entry open - 1 - the round-trip cost of an A$500 parcel at the code's tier and
//    ADV under the portfolio default cost profile (P6); x = 0 when fewer than 2 codes differ or either side has no
//    code with bars; clipped to [-0.5, 0.5], y = x / 0.5;
//  - superiority e-process K = prod(1 + lambda_i y_i), lambda_i = clamp(m / (v + m^2), 0, 0.5) from y_1..y_(i-1) plus one
//    prior pseudo-observation (mean 0, variance 0.01), so lambda_i is predictable; PASS at K >= 120 (e-BH over the family
//    of 6, alpha 0.05: 6 / 0.05); the same construction on -y is the harm process: HARM stops the trial at H >= 20;
//  - the verdict (pending | PASS | HARM) is stored ONCE (job `sl52h-trial`, key `sl52h-trial:<market>`), never re-decided.
// Report only, never gating: blocks counted, K, H, the block mean of x, the overlap share of the two sets, the all-nights
// (overlapping, descriptive) mean of the paired h20 difference and its one-sided 90 % lower bound (Newey-West lag 19)
// against -0.2 % per 20 sessions. No randomness, no clock.
import type { Client } from "@libsql/client";
import { priceMicro } from "@/lib/arena/marketData";
import { costProfileByCode, type CostProfile } from "@/lib/arena/costs";
import type { CalendarRow } from "@/lib/data/calendar";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { nthSessionAfter } from "./generate";
import { loadCodeCosts, type CodeCost } from "./netCostTrial";
import { tierRoundTripPpm } from "./netCost";
import { loadPortfolioSettings } from "./portfolioConfig";
import { ADV_FLOOR_PER_PARCEL_MICRO, PARCEL_FLOOR_MICRO } from "@/lib/cortex/economics/cost";
import { barKey, type TrialBar } from "./unprovenTrial";

type Db = Pick<Client, "execute">;

export const SL_52H_SHADOW_JOB = "sl52h-shadow";
export const SL_52H_TRIAL_JOB = "sl52h-trial";
export const SL_52H_VERSION = "SL.52h.v1";
export const sl52hKey = (market: string, d: string): string =>
  `${SL_52H_SHADOW_JOB}:${market}:${d}`;
export const sl52hTrialKey = (market: string): string => `${SL_52H_TRIAL_JOB}:${market}`;

export const HOLD_SESSIONS = 20; // threshold-ok: D-1908 a block runs to the close of the 20th session after the night
export const X_CLIP = 0.5; // threshold-ok: D-1908 the block value is clipped to +/- 50 %
export const LAMBDA_MAX = 0.5; // threshold-ok: D-1908 the bet fraction is at most one half
export const PRIOR_VAR = 0.01; // threshold-ok: D-1908 prior pseudo-observation: mean 0, variance 0.01
export const FAMILY_M = 6; // threshold-ok: D-1908 e-BH family: the five D-1905 tries plus this one
export const ALPHA = 0.05; // threshold-ok: D-1908 e-BH level
export const PASS_K = FAMILY_M / ALPHA; // threshold-ok: D-1908 e-BH threshold m / alpha = 120
export const HARM_H = 20; // threshold-ok: D-1908 the harm process stops the trial at 20
export const MIN_DIFFER = 2; // threshold-ok: D-1908 fewer than 2 differing codes gives x = 0
export const NW_LAG = 19; // threshold-ok: D-1908 Newey-West lag of the report (h20 overlap)
export const NON_INFERIORITY = -0.002; // threshold-ok: D-1908 report-only margin, -0.2 % per 20 sessions
const Z90 = 1.2815515655446004; // threshold-ok: one-sided 90 % normal quantile
const NW_MIN_N = 40; // threshold-ok: D-1908 the report-only bound needs at least 40 nights
const PPM = 1_000_000; // threshold-ok: parts per million
const CHUNK = 200; // threshold-ok: codes per batched query
const PAGE = 400; // threshold-ok: stored nights read per keyset page

/** The night's stored shadow row (run_record details of job `sl52h-shadow`). */
export type StoredSl52h = {
  readonly version: string;
  readonly d: string;
  /** The night's top SL.52h codes (ranked by A-D1-02), best first. */
  readonly codes: readonly string[];
  /** The night's top SL.v1 codes on the same bars. */
  readonly v1: readonly string[];
  /** U1/U2 active, not halted codes with bars tonight. */
  readonly pool: readonly string[];
};

export type Block = { readonly d: string; readonly entryD: string; readonly exitD: string };

export type Sl52hInput = {
  /** Stored nights, any order. */
  readonly nights: readonly StoredSl52h[];
  readonly bars: ReadonlyMap<string, TrialBar>;
  readonly calendar: readonly CalendarRow[];
  readonly asOfD: string;
  /** Round-trip cost as a fraction for a code entered at `entryOpenMicro`. */
  readonly costOf: (code: string, entryOpenMicro: bigint) => number;
};

export type Sl52hReport = {
  readonly blocks: number;
  readonly K: number;
  readonly H: number;
  /** Mean of x over the counted blocks (unclipped), null before any. */
  readonly blockMeanX: number | null;
  /** Mean over stored nights of |SL.52h and SL.v1| / |SL.52h|, null before any. */
  readonly overlapShare: number | null;
  /** All finished nights, overlapping windows: descriptive only. */
  readonly allNights: {
    readonly n: number;
    readonly meanH20: number | null;
    /** One-sided 90 % lower bound of the mean, Newey-West lag 19; null below 40 nights. */
    readonly lower90: number | null;
    /** "non-inferiority (report only)": lower90 above -0.2 % per 20 sessions; null when no bound. */
    readonly nonInferior: boolean | null;
  };
};

export type Sl52hVerdict =
  | { readonly state: "pending"; readonly blocks: number }
  | {
      readonly state: "decided";
      readonly verdict: "PASS" | "HARM";
      readonly blocks: number;
      readonly K: number;
      readonly H: number;
      /** The exit session of the block that crossed (data-determined, no clock). */
      readonly decidedD: string;
    };

export type Sl52hState = { readonly result: Sl52hVerdict; readonly report: Sl52hReport };

// ---- pure core ----

/** The non-overlapping blocks counted as of `asOfD`, oldest first (see the header). */
export function buildBlocks(
  nightDates: readonly string[],
  calendar: readonly CalendarRow[],
  asOfD: string,
): Block[] {
  const nights = [...new Set(nightDates)].sort();
  const out: Block[] = [];
  let i = 0;
  while (i < nights.length) {
    const d = nights[i]!;
    const exitD = nthSessionAfter(d, HOLD_SESSIONS, calendar);
    if (exitD > asOfD) break; // not finished: later blocks wait for it
    out.push({ d, entryD: nthSessionAfter(d, 1, calendar), exitD });
    const next = nights.findIndex((n) => n >= exitD);
    if (next < 0) break;
    i = next;
  }
  return out;
}

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/** x of one night over [entryD, exitD] (unclipped): 0 when fewer than 2 codes differ or a side has no priced code. */
export function blockValue(
  night: Pick<StoredSl52h, "codes" | "v1">,
  entryD: string,
  exitD: string,
  bars: ReadonlyMap<string, TrialBar>,
  costOf: (code: string, entryOpenMicro: bigint) => number,
): number {
  const v1 = new Set(night.v1);
  const ours = new Set(night.codes);
  const differ = night.codes.filter((c) => !v1.has(c)).length;
  const differBack = night.v1.filter((c) => !ours.has(c)).length;
  if (Math.max(differ, differBack) < MIN_DIFFER) return 0;
  const net = (code: string): number | null => {
    const a = bars.get(barKey(code, entryD));
    const b = bars.get(barKey(code, exitD));
    if (a === undefined || b === undefined || a.o <= 0n) return null;
    return Number(b.c) / Number(a.o) - 1 - costOf(code, a.o); // money-float-ok: statistic, never a price
  };
  const side = (cs: readonly string[]): number[] =>
    cs.flatMap((c) => {
      const r = net(c);
      return r === null ? [] : [r];
    });
  const a = side(night.codes);
  const b = side(night.v1);
  if (a.length === 0 || b.length === 0) return 0;
  return mean(a) - mean(b);
}

export const clipY = (x: number): number => Math.max(-X_CLIP, Math.min(X_CLIP, x)) / X_CLIP;

/** The bet fraction of block i from the blocks BEFORE it (predictable) and the prior pseudo-observation. */
export function lambdaOf(past: readonly number[]): number {
  const n = past.length + 1; // the pseudo-observation counts as one
  const s = past.reduce((a, b) => a + b, 0);
  const q = past.reduce((a, b) => a + b * b, PRIOR_VAR);
  const m = s / n;
  const v = q / n - m * m;
  const l = m / (v + m * m);
  return Number.isFinite(l) ? Math.max(0, Math.min(LAMBDA_MAX, l)) : 0;
}

/** The wealth path K_1..K_n of the bets on `ys` (one e-process); lambda_i reads only ys[0..i-1]. */
export function eProcess(ys: readonly number[]): number[] {
  const out: number[] = [];
  let k = 1;
  for (let i = 0; i < ys.length; i += 1) {
    k *= 1 + lambdaOf(ys.slice(0, i)) * ys[i]!;
    out.push(k);
  }
  return out;
}

/** Mean and one-sided 90 % lower bound (Newey-West, Bartlett, lag 19) of a series; bound null below 40 points. */
export function nwLower90(xs: readonly number[]): { mean: number | null; lower90: number | null } {
  if (xs.length === 0) return { mean: null, lower90: null };
  const n = xs.length;
  const m = mean(xs);
  if (n < NW_MIN_N) return { mean: m, lower90: null };
  const gamma = (l: number): number => {
    let s = 0;
    for (let t = l; t < n; t += 1) s += (xs[t]! - m) * (xs[t - l]! - m);
    return s / n;
  };
  let lrv = gamma(0);
  for (let l = 1; l <= NW_LAG; l += 1) lrv += 2 * (1 - l / (NW_LAG + 1)) * gamma(l);
  const se = Math.sqrt(Math.max(0, lrv) / n);
  return { mean: m, lower90: m - Z90 * se };
}

export function runSl52hTrial(inp: Sl52hInput): Sl52hState {
  const byD = new Map(inp.nights.map((n) => [n.d, n]));
  const blocks = buildBlocks([...byD.keys()], inp.calendar, inp.asOfD);
  const xs = blocks.map((b) => blockValue(byD.get(b.d)!, b.entryD, b.exitD, inp.bars, inp.costOf));
  const ys = xs.map(clipY);
  const K = eProcess(ys);
  const H = eProcess(ys.map((y) => -y));
  // sequential: the first block at which either process crosses decides (a tie goes to HARM, the cautious side)
  let result: Sl52hVerdict = { state: "pending", blocks: blocks.length };
  for (let i = 0; i < blocks.length; i += 1) {
    if (H[i]! >= HARM_H || K[i]! >= PASS_K) {
      result = {
        state: "decided",
        verdict: H[i]! >= HARM_H ? "HARM" : "PASS",
        blocks: i + 1,
        K: K[i]!,
        H: H[i]!,
        decidedD: blocks[i]!.exitD,
      };
      break;
    }
  }
  // report only
  const finished = [...byD.values()]
    .filter((n) => nthSessionAfter(n.d, HOLD_SESSIONS, inp.calendar) <= inp.asOfD)
    .sort((a, b) => (a.d < b.d ? -1 : 1));
  const h20 = finished.map((n) =>
    blockValue(
      n,
      nthSessionAfter(n.d, 1, inp.calendar),
      nthSessionAfter(n.d, HOLD_SESSIONS, inp.calendar),
      inp.bars,
      inp.costOf,
    ),
  );
  const nw = nwLower90(h20);
  const shares = [...byD.values()]
    .filter((n) => n.codes.length > 0)
    .map((n) => {
      const v = new Set(n.v1);
      return n.codes.filter((c) => v.has(c)).length / n.codes.length;
    });
  return {
    result,
    report: {
      blocks: blocks.length,
      K: K.length === 0 ? 1 : K[K.length - 1]!,
      H: H.length === 0 ? 1 : H[H.length - 1]!,
      blockMeanX: xs.length === 0 ? null : mean(xs),
      overlapShare: shares.length === 0 ? null : mean(shares),
      allNights: {
        n: h20.length,
        meanH20: nw.mean,
        lower90: nw.lower90,
        nonInferior: nw.lower90 === null ? null : nw.lower90 > NON_INFERIORITY,
      },
    },
  };
}

// ---- cost ----

/** Round-trip cost fraction of an A$500 parcel at each code's tier and ADV (no snapshot row: U3 at the ADV floor). */
export function sl52hCostFn(
  costs: ReadonlyMap<string, CodeCost>,
  profile: CostProfile,
): (code: string, entryOpenMicro: bigint) => number {
  const memo = new Map<string, number>();
  return (code, open) => {
    const k = `${code}|${open}`;
    const hit = memo.get(k);
    if (hit !== undefined) return hit;
    const c = costs.get(code) ?? { tier: "U3" as const, advMicro: ADV_FLOOR_PER_PARCEL_MICRO };
    const v =
      tierRoundTripPpm({
        profile,
        tier: c.tier,
        advMicro: c.advMicro,
        parcelMicro: PARCEL_FLOOR_MICRO, // the market profile spec parcel, A$500 (CTX-022a)
        priceMicro: open > 0n ? open : 1n,
      }) / PPM;
    memo.set(k, v);
    return v;
  };
}

// ---- store ----

/** The stored (decided) verdict of the market, or null while none is stored. */
export async function readSl52hVerdict(
  db: Db,
  market: string,
): Promise<Extract<Sl52hVerdict, { state: "decided" }> | null> {
  // rows-ok: one stored verdict per market
  const r = await db.execute({
    sql: `SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success'
          ORDER BY id DESC LIMIT 1`,
    args: [sl52hTrialKey(market)],
  });
  if (r.rows.length === 0) return null;
  try {
    const v = JSON.parse(String(r.rows[0]!.details_json)) as { result?: Sl52hVerdict };
    return v.result?.state === "decided" ? v.result : null;
  } catch {
    return null;
  }
}

/** Every stored night up to asOfD, oldest first, in keyset pages (no OFFSET). */
export async function loadSl52hNights(
  db: Db,
  q: { market: string; asOfD: string },
): Promise<StoredSl52h[]> {
  const out: StoredSl52h[] = [];
  let after = "";
  for (;;) {
    const r = await db.execute({
      sql: `SELECT scheduled_for, details_json FROM run_record
            WHERE job = ? AND market = ? AND status = 'success' AND scheduled_for > ? AND scheduled_for <= ?
            ORDER BY scheduled_for LIMIT ?`,
      args: [SL_52H_SHADOW_JOB, q.market, after, q.asOfD, PAGE],
    });
    for (const row of r.rows) {
      try {
        out.push(JSON.parse(String(row.details_json)) as StoredSl52h);
      } catch {
        continue;
      }
    }
    if (r.rows.length < PAGE) return out;
    after = String(r.rows[r.rows.length - 1]!.scheduled_for);
  }
}

/** The entry-open and exit-close bars of every finished night's codes: one query per date, codes in chunks of 200. */
export async function loadSl52hBars(
  db: Db,
  q: {
    market: string;
    asOfD: string;
    calendar: readonly CalendarRow[];
    nights: readonly StoredSl52h[];
  },
): Promise<Map<string, TrialBar>> {
  const need = new Map<string, Set<string>>();
  for (const n of q.nights) {
    const exitD = nthSessionAfter(n.d, HOLD_SESSIONS, q.calendar);
    if (exitD > q.asOfD) continue;
    for (const d of [nthSessionAfter(n.d, 1, q.calendar), exitD]) {
      const s = need.get(d) ?? new Set<string>();
      for (const c of [...n.codes, ...n.v1]) s.add(c);
      need.set(d, s);
    }
  }
  const bars = new Map<string, TrialBar>();
  for (const d of [...need.keys()].sort()) {
    const codes = [...need.get(d)!].sort();
    for (let i = 0; i < codes.length; i += CHUNK) {
      const part = codes.slice(i, i + CHUNK);
      const b = await db.execute({
        sql: `SELECT code, d, o, c FROM price_bar
              WHERE market = ? AND d = ? AND code IN (${part.map(() => "?").join(", ")})`,
        args: [q.market, d, ...part],
      });
      for (const x of b.rows) {
        bars.set(barKey(String(x.code), String(x.d)), { o: priceMicro(x.o), c: priceMicro(x.c) });
      }
    }
  }
  return bars;
}

/** The trial as of `asOfD` from the stored nights (read only). */
export async function loadSl52hState(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[] },
): Promise<Sl52hState> {
  const nights = await loadSl52hNights(db, q);
  const bars = await loadSl52hBars(db, { ...q, nights });
  const codes = [...new Set(nights.flatMap((n) => [...n.codes, ...n.v1]))];
  const costs = await loadCodeCosts(db, { market: q.market, asOfD: q.asOfD, codes });
  const profile = costProfileByCode((await loadPortfolioSettings(db)).costProfile);
  return runSl52hTrial({
    nights,
    bars,
    calendar: q.calendar,
    asOfD: q.asOfD,
    costOf: sl52hCostFn(costs, profile),
  });
}

/**
 * The trial's state as of `asOfD`: the stored verdict when decided, else computed now; a newly decided verdict is stored
 * once (a re-run keeps the first). Run by the nightly step, never by a page view.
 */
export async function sl52hTrialVerdict(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[]; now: string },
): Promise<Sl52hVerdict> {
  const stored = await readSl52hVerdict(db, q.market);
  if (stored !== null) return stored;
  const state = await loadSl52hState(db, q);
  if (state.result.state === "decided") {
    await recordSuccessOnce(db, {
      job: SL_52H_TRIAL_JOB,
      market: q.market,
      concurrencyKey: sl52hTrialKey(q.market),
      scheduledFor: q.asOfD,
      now: q.now,
      itemsProcessed: state.result.blocks,
      details: { result: state.result, report: state.report },
    });
  }
  return state.result;
}
