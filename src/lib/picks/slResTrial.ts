// D-1877 (3): the pre-registered forward trial of the SL.res shadow picks, `sl-res-trial`. SHADOW ONLY: a PASS is
// recorded and reported, never acted on. The rule is the D-1862 rule (./unprovenTrial.ts, reused as is):
//  - a pick's return = close of the 5th session after its night / open of the 1st session after - 1 - 0.5 %, counted
//    once that 5th session is on or before the as-of day (no look-ahead);
//  - window = the first 20 distinct nights with at least one counted SL.res pick; fewer = "pending"; never moves;
//  - our mean against 2000 random draws from each night's U1/U2 pool (the pool stored with the night), same count per
//    night; percentile = share of draws strictly below ours; PASS at the 90th percentile or above, else FAIL;
//  - fixed seed 0x1877_0001 (mulberry32), no clock, no Math.random.
// Report only: SL.v1's own top picks of the same nights (stored with each night) on the same return rule.
// D-1881 hook: \`nightlyExcess\` is the per-night series (our mean minus the pool mean, i.e. the expected random-draw
// mean) the sequential futility boundary reads; \`slResTrialVerdict(..., { sequential })\` passes it through. Nothing
// here ends a trial early by itself. D-1881 wiring: when the hook's text starts with FUTILE_TEXT and the fixed rule is
// still pending, the trial is decided FAIL (reason "futile", stored once, never changes); an early-PASS text is only
// carried in `sequential` (stored with a decided verdict, shown in the night log): the 20-night rule alone decides PASS.
import type { Client } from "@libsql/client";
import { priceMicro } from "@/lib/arena/marketData";
import type { CalendarRow } from "@/lib/data/calendar";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { FUTILE_TEXT } from "@/lib/scores/sequential";
import { nthSessionAfter } from "./generate";
import { SL_RES_SHADOW_JOB, type StoredSlRes } from "./residualMomentum";
import {
  barKey,
  runTrial,
  tradeReturn,
  TRIAL_NIGHTS,
  type TrialBar,
  type TrialInput,
  type TrialResult,
} from "./unprovenTrial";

type Db = Pick<Client, "execute">;

export const SL_RES_TRIAL_JOB = "sl-res-trial";
export const SL_RES_TRIAL_SEED = 0x1877_0001; // threshold-ok: D-1877 fixed PRNG seed of the sl-res trial
const HOLD_SESSIONS = 5; // threshold-ok: D-1877 (as D-1862) the return runs to the 5th session after the night
const MAX_NIGHTS_LOADED = 25; // threshold-ok: nights read (the window needs 20 with counted picks)
const CHUNK = 200; // threshold-ok: codes per batched query
const PPM = 1_000_000; // threshold-ok: parts per million

export type SlResTrialInput = TrialInput & {
  /** SL.v1's top picks of the same nights (report only). */
  readonly v1Picks: readonly { readonly d: string; readonly code: string }[];
};

/** One counted night: our mean return, the night's pool mean (the random draws' expected mean) and the difference. */
export type NightExcess = {
  readonly d: string;
  readonly picks: number;
  readonly ours: number;
  readonly pool: number;
  readonly excess: number;
};

export type SlResTrialState = {
  readonly result: TrialResult;
  /** The per-night excess series of every counted night, oldest first (the D-1881 input). */
  readonly excess: readonly NightExcess[];
  /** The D-1881 sequential verdict text when a hook is given, else null. */
  readonly sequential: string | null;
  /** Report only: SL.v1's counted picks on the window nights ({ nights, picks, meanPpm }); null before any. */
  readonly v1: { readonly nights: number; readonly picks: number; readonly meanPpm: number } | null;
};

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * The per-night excess of every night with at least one counted pick and at least one pool return: the mean of our
 * counted returns minus the mean of the pool's returns. Pure; no look-ahead (a return counts once its 5th session
 * is on or before the as-of day). This is the series the D-1881 sequential boundary reads.
 */
export function nightlyExcess(inp: TrialInput): NightExcess[] {
  const ours = new Map<string, number[]>();
  for (const p of [...inp.picks].sort((x, y) => (x.d + x.code < y.d + y.code ? -1 : 1))) {
    const r = tradeReturn(p.code, p.d, inp.bars, inp.calendar, inp.asOfD);
    if (r === null) continue;
    ours.set(p.d, [...(ours.get(p.d) ?? []), r]);
  }
  const out: NightExcess[] = [];
  for (const d of [...ours.keys()].sort()) {
    const pool: number[] = [];
    for (const code of [...(inp.pools.get(d) ?? [])].sort()) {
      const r = tradeReturn(code, d, inp.bars, inp.calendar, inp.asOfD);
      if (r !== null) pool.push(r);
    }
    if (pool.length === 0) continue;
    const o = mean(ours.get(d)!);
    const m = mean(pool);
    out.push({ d, picks: ours.get(d)!.length, ours: o, pool: m, excess: o - m });
  }
  return out;
}

/** The D-1862 trial on the stored SL.res nights with its own seed, plus the excess series and the SL.v1 report. */
export function runSlResTrial(
  inp: SlResTrialInput,
  hooks: { readonly sequential?: (excess: readonly number[]) => string } = {},
): SlResTrialState {
  const fixed = runTrial(inp, SL_RES_TRIAL_SEED);
  const excess = nightlyExcess(inp);
  const sequential = hooks.sequential?.(excess.map((x) => x.excess)) ?? null;
  // D-1881: only futility ends the trial early (decided FAIL, reason "futile"); the fixed rule decides everything else
  let result: TrialResult = fixed;
  if (fixed.state === "pending" && sequential !== null && sequential.startsWith(FUTILE_TEXT)) {
    const n = excess.reduce((a, x) => a + x.picks, 0);
    const futile: Extract<TrialResult, { state: "decided" }> & { readonly reason: "futile" } = {
      state: "decided",
      verdict: "FAIL",
      nights: excess.length,
      picks: n,
      meanPpm: Math.round((excess.reduce((a, x) => a + x.ours * x.picks, 0) / n) * PPM),
      percentile: 0, // threshold-ok: D-1881 no random-draw percentile is computed for a futile stop
      decidedD: inp.asOfD,
      reason: "futile",
    };
    result = futile;
  }
  const window = new Set(excess.slice(0, TRIAL_NIGHTS).map((x) => x.d));
  const v1: number[] = [];
  for (const p of inp.v1Picks) {
    if (!window.has(p.d)) continue;
    const r = tradeReturn(p.code, p.d, inp.bars, inp.calendar, inp.asOfD);
    if (r !== null) v1.push(r);
  }
  return {
    result,
    excess,
    sequential,
    v1:
      v1.length === 0
        ? null
        : {
            nights: new Set(inp.v1Picks.filter((p) => window.has(p.d)).map((p) => p.d)).size,
            picks: v1.length,
            meanPpm: Math.round(mean(v1) * PPM),
          },
  };
}

// ---- store ----

const key = (market: string): string => `${SL_RES_TRIAL_JOB}:${market}`;

/** The stored (decided) verdict of the market, or null while none is stored. */
export async function readSlResVerdict(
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
    const v = JSON.parse(String(r.rows[0]!.details_json)) as { result?: TrialResult };
    return v.result?.state === "decided" ? v.result : null;
  } catch {
    return null;
  }
}

/**
 * Stored SL.res nights with at least one pick up to asOfD (the first 25), and the bars of each finished night's entry
 * and exit session for the picked and pool codes. Bounded by run_record date and code chunks of 200, no OFFSET.
 */
export async function loadSlResTrialInput(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[] },
): Promise<SlResTrialInput> {
  const sr = await db.execute({
    sql: `SELECT details_json FROM run_record
          WHERE job = ? AND market = ? AND status = 'success' AND items_processed >= 1 AND scheduled_for <= ?
          ORDER BY scheduled_for LIMIT ?`,
    args: [SL_RES_SHADOW_JOB, q.market, q.asOfD, MAX_NIGHTS_LOADED],
  });
  const nights: StoredSlRes[] = [];
  for (const row of sr.rows) {
    try {
      nights.push(JSON.parse(String(row.details_json)) as StoredSlRes);
    } catch {
      continue;
    }
  }
  const finished = nights.filter((n) => nthSessionAfter(n.d, HOLD_SESSIONS, q.calendar) <= q.asOfD);
  const dates = [
    ...new Set(
      finished.flatMap((n) => [
        nthSessionAfter(n.d, 1, q.calendar),
        nthSessionAfter(n.d, HOLD_SESSIONS, q.calendar),
      ]),
    ),
  ].sort();
  const codes = [...new Set(finished.flatMap((n) => [...n.codes, ...n.v1, ...n.pool]))].sort();
  const bars = new Map<string, TrialBar>();
  if (dates.length > 0) {
    const ds = dates.map(() => "?").join(", ");
    for (let i = 0; i < codes.length; i += CHUNK) {
      const part = codes.slice(i, i + CHUNK);
      const b = await db.execute({
        sql: `SELECT code, d, o, c FROM price_bar
              WHERE market = ? AND code IN (${part.map(() => "?").join(", ")}) AND d IN (${ds})`,
        args: [q.market, ...part, ...dates],
      });
      for (const x of b.rows) {
        bars.set(barKey(String(x.code), String(x.d)), { o: priceMicro(x.o), c: priceMicro(x.c) });
      }
    }
  }
  return {
    picks: nights.flatMap((n) => n.codes.map((code) => ({ d: n.d, code }))),
    v1Picks: nights.flatMap((n) => n.v1.map((code) => ({ d: n.d, code }))),
    bars,
    pools: new Map(nights.map((n) => [n.d, n.pool])),
    calendar: q.calendar,
    asOfD: q.asOfD,
  };
}

/**
 * The trial's state as of `asOfD`: the stored verdict when decided, else computed now; a newly decided verdict is
 * stored once (a re-run keeps the first). Run by the nightly step, never by a page view.
 */
export async function slResTrialVerdict(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[]; now: string },
  hooks: { readonly sequential?: (excess: readonly number[]) => string } = {},
): Promise<SlResTrialState> {
  const stored = await readSlResVerdict(db, q.market);
  if (stored !== null) return { result: stored, excess: [], sequential: null, v1: null };
  const state = runSlResTrial(await loadSlResTrialInput(db, q), hooks);
  if (state.result.state === "decided") {
    await recordSuccessOnce(db, {
      job: SL_RES_TRIAL_JOB,
      market: q.market,
      concurrencyKey: key(q.market),
      scheduledFor: q.asOfD,
      now: q.now,
      itemsProcessed: state.result.picks,
      details: { result: state.result, v1: state.v1, sequential: state.sequential },
    });
  }
  return state;
}
