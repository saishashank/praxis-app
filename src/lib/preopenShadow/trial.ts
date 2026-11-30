// D-1869: the pre-registered forward check of the pre-open shadow pass. Fixed before any result, never tuned.
// Even a PASS changes nothing live: the verdict is only recorded.
//
//  - A candidate of session S (stored by the pre-open step) is bought at the OPEN of S (the first moment a user
//    could act on overnight news) and sold at the CLOSE of the 5th session counting S as session 1; return =
//    close / open - 1 - 0.5 % (the D-1862 cost). A code with a raw 2x jump on the way leaves the pool (the
//    scoreTrial re-base rule). A session counts once its 5th session is on or before the as-of day (no
//    look-ahead) and at least one candidate has a return.
//  - Window = the first 20 counted sessions. Fewer = "pending". The window never moves.
//  - Measure: the pooled mean (over the window sessions of the per-session mean of the candidates) against 2000
//    random draws (mulberry32, seed 0x18690001, one stream in draw then session order) of the same per-session
//    count from that session's U1/U2 active pool, entry and exit the same way. Reported for information only:
//    the same-day return (open of S to close of S, less the same cost).
//  - Verdict, once: PASS when the pooled mean > 0 AND it is at or above the 90th percentile of the random pooled
//    means; else FAIL. Stored once in run_record (job `preopen-shadow-trial`), progress per session.
import type { Client } from "@libsql/client";
import { priceMicro } from "@/lib/arena/marketData";
import { BREAK_RATIO } from "@/lib/data/adjustBars";
import type { CalendarRow } from "@/lib/data/calendar";
import { nthSessionAfter } from "@/lib/picks/generate";
import { TRIAL_COST, barKey, mulberry32, type TrialBar } from "@/lib/picks/unprovenTrial";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { PREOPEN_SHADOW_JOB, type StoredShadow } from "./store";

type Db = Pick<Client, "execute">;

export const PREOPEN_TRIAL_JOB = "preopen-shadow-trial";
export const PREOPEN_PROGRESS_JOB = "preopen-shadow-trial-progress";
export const PREOPEN_TRIAL_SESSIONS = 20; // threshold-ok: D-1869 pre-registered window of sessions
export const PREOPEN_TRIAL_DRAWS = 2000; // threshold-ok: D-1869 pre-registered number of random draws
export const PREOPEN_TRIAL_SEED = 0x1869_0001; // threshold-ok: D-1869 fixed PRNG seed
const PASS_QUANTILE = 0.9; // threshold-ok: D-1869 the random draws' 90th percentile
const HOLD_SESSIONS = 5; // threshold-ok: D-1869 the exit is the close of the 5th session counting S as 1
const MAX_SESSIONS_LOADED = 30; // threshold-ok: sessions read (the window needs 20 counted ones)
const CHUNK = 200; // threshold-ok: codes per batched query
const PPM = 1_000_000; // threshold-ok: parts per million

export type ShadowSession = {
  /** The session S whose open the pre-open check precedes. */
  readonly d: string;
  readonly candidates: readonly string[];
  /** U1/U2 active, not halted codes of the previous session (the random pool). */
  readonly pool: readonly string[];
};
export type PreopenTrialInput = {
  readonly sessions: readonly ShadowSession[];
  readonly bars: ReadonlyMap<string, TrialBar>;
  readonly calendar: readonly CalendarRow[];
  readonly asOfD: string;
};

export type PreopenTrialResult =
  | { readonly state: "pending"; readonly sessions: number }
  | {
      readonly state: "decided";
      readonly verdict: "PASS" | "FAIL";
      readonly sessions: number;
      readonly candidates: number;
      /** Pooled mean 5-session return of the candidates, ppm. */
      readonly meanPpm: number;
      /** The 90th percentile of the pooled random draws, ppm. */
      readonly p90Ppm: number;
      /** Information only: pooled mean same-day return (open to close of S) of the same candidates, ppm. */
      readonly sameDayMeanPpm: number;
      /** The 5th session of the window's last session. */
      readonly decidedD: string;
    };

const ratioOk = (r: number): boolean => r < BREAK_RATIO && r > 1 / BREAK_RATIO;

/** Open of S to the close of the 5th session counting S as 1, less the cost; null when unfinished, missing or re-based. */
export function preopenReturn(
  code: string,
  s: string,
  bars: ReadonlyMap<string, TrialBar>,
  calendar: readonly CalendarRow[],
  asOfD: string,
): number | null {
  const last = nthSessionAfter(s, HOLD_SESSIONS - 1, calendar);
  if (last > asOfD) return null; // not finished: no look-ahead
  const a = bars.get(barKey(code, s));
  const b = bars.get(barKey(code, last));
  if (a === undefined || b === undefined || a.o <= 0n) return null;
  const ratio = Number(b.c) / Number(a.o); // money-float-ok: statistic, never a price
  return ratioOk(ratio) ? ratio - 1 - TRIAL_COST : null;
}

/** Open to close of S, less the cost (information only); null when missing or re-based. */
export function sameDayReturn(
  code: string,
  s: string,
  bars: ReadonlyMap<string, TrialBar>,
): number | null {
  const a = bars.get(barKey(code, s));
  if (a === undefined || a.o <= 0n) return null;
  const ratio = Number(a.c) / Number(a.o); // money-float-ok: statistic, never a price
  return ratioOk(ratio) ? ratio - 1 - TRIAL_COST : null;
}

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

export function runPreopenTrial(inp: PreopenTrialInput): PreopenTrialResult {
  type Sess = { d: string; mean: number; k: number; pool: number[]; day: number[]; n: number };
  const counted: Sess[] = [];
  for (const s of [...inp.sessions].sort((x, y) => (x.d < y.d ? -1 : 1))) {
    if (nthSessionAfter(s.d, HOLD_SESSIONS - 1, inp.calendar) > inp.asOfD) continue;
    const rs: number[] = [];
    const day: number[] = [];
    for (const c of [...s.candidates].sort()) {
      const r = preopenReturn(c, s.d, inp.bars, inp.calendar, inp.asOfD);
      if (r === null) continue;
      rs.push(r);
      const dr = sameDayReturn(c, s.d, inp.bars);
      if (dr !== null) day.push(dr);
    }
    if (rs.length < 1) continue;
    const pool: number[] = [];
    for (const c of [...s.pool].sort()) {
      const r = preopenReturn(c, s.d, inp.bars, inp.calendar, inp.asOfD);
      if (r !== null) pool.push(r);
    }
    counted.push({
      d: s.d,
      mean: mean(rs),
      k: Math.min(rs.length, pool.length),
      pool,
      day,
      n: rs.length,
    });
  }
  if (counted.length < PREOPEN_TRIAL_SESSIONS)
    return { state: "pending", sessions: counted.length };
  const win = counted.slice(0, PREOPEN_TRIAL_SESSIONS);
  const rand = mulberry32(PREOPEN_TRIAL_SEED);
  const work = win.map((s) => s.pool.slice());
  const pooled: number[] = [];
  for (let i = 0; i < PREOPEN_TRIAL_DRAWS; i += 1) {
    let sum = 0;
    for (const [j, s] of win.entries()) {
      const rs = work[j]!;
      let tot = 0;
      for (let t = 0; t < s.k; t += 1) {
        // partial Fisher-Yates on the session's working copy: a uniform draw without replacement
        const at = t + Math.floor(rand() * (rs.length - t));
        const tmp = rs[at]!;
        rs[at] = rs[t]!;
        rs[t] = tmp;
        tot += tmp;
      }
      sum += s.k > 0 ? tot / s.k : 0;
    }
    pooled.push(sum / win.length);
  }
  const sorted = [...pooled].sort((a, b) => a - b);
  const p90 = sorted[Math.ceil(PASS_QUANTILE * sorted.length) - 1]!;
  const m = mean(win.map((s) => s.mean));
  const dayMeans = win.filter((s) => s.day.length > 0).map((s) => mean(s.day));
  return {
    state: "decided",
    verdict: m > 0 && m >= p90 ? "PASS" : "FAIL",
    sessions: win.length,
    candidates: win.reduce((n, s) => n + s.n, 0),
    meanPpm: Math.round(m * PPM),
    p90Ppm: Math.round(p90 * PPM),
    sameDayMeanPpm: dayMeans.length > 0 ? Math.round(mean(dayMeans) * PPM) : 0,
    decidedD: nthSessionAfter(win[win.length - 1]!.d, HOLD_SESSIONS - 1, inp.calendar),
  };
}

// ---- store ----

const key = (market: string): string => `${PREOPEN_TRIAL_JOB}:${market}`;

/** The stored (decided) verdict of the market, or null while none is stored. */
export async function readPreopenVerdict(
  db: Db,
  market: string,
): Promise<Extract<PreopenTrialResult, { state: "decided" }> | null> {
  // rows-ok: one stored verdict per market
  const r = await db.execute({
    sql: `SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success'
          ORDER BY id DESC LIMIT 1`,
    args: [key(market)],
  });
  if (r.rows.length === 0) return null;
  try {
    const v = JSON.parse(String(r.rows[0]!.details_json)) as PreopenTrialResult;
    return v.state === "decided" ? v : null;
  } catch {
    return null;
  }
}

/** Stored sessions with candidates up to asOfD (first 30), and the bars of each session's 1st and 5th day. */
export async function loadPreopenTrialInput(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[] },
): Promise<PreopenTrialInput> {
  const sr = await db.execute({
    sql: `SELECT details_json FROM run_record
          WHERE job = ? AND market = ? AND status = 'success' AND items_processed >= 1 AND scheduled_for <= ?
          ORDER BY scheduled_for LIMIT ?`,
    args: [PREOPEN_SHADOW_JOB, q.market, q.asOfD, MAX_SESSIONS_LOADED],
  });
  const sessions: ShadowSession[] = [];
  for (const row of sr.rows) {
    try {
      const v = JSON.parse(String(row.details_json)) as StoredShadow;
      if (v.status !== "candidates") continue;
      sessions.push({ d: v.d, candidates: v.candidates.map((c) => c.code), pool: v.pool });
    } catch {
      continue;
    }
  }
  const dates = [
    ...new Set(
      sessions
        .filter((s) => nthSessionAfter(s.d, HOLD_SESSIONS - 1, q.calendar) <= q.asOfD)
        .flatMap((s) => [s.d, nthSessionAfter(s.d, HOLD_SESSIONS - 1, q.calendar)]),
    ),
  ].sort();
  const codes = [...new Set(sessions.flatMap((s) => [...s.candidates, ...s.pool]))].sort();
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
  return { sessions, bars, calendar: q.calendar, asOfD: q.asOfD };
}

/**
 * The trial's state as of `asOfD`: the stored verdict when decided, else computed now (a newly decided verdict is
 * stored once; while pending the counted sessions are stored). Run by the nightly step, never by a page view.
 */
export async function preopenTrialVerdict(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[]; now: string },
): Promise<PreopenTrialResult> {
  const stored = await readPreopenVerdict(db, q.market);
  if (stored !== null) return stored;
  const result = runPreopenTrial(await loadPreopenTrialInput(db, q));
  if (result.state === "decided") {
    await recordSuccessOnce(db, {
      job: PREOPEN_TRIAL_JOB,
      market: q.market,
      concurrencyKey: key(q.market),
      scheduledFor: q.asOfD,
      now: q.now,
      itemsProcessed: result.sessions,
      details: result,
    });
  } else {
    await recordSuccessOnce(db, {
      job: PREOPEN_PROGRESS_JOB,
      market: q.market,
      concurrencyKey: `${PREOPEN_PROGRESS_JOB}:${q.market}:${q.asOfD}`,
      scheduledFor: q.asOfD,
      now: q.now,
      itemsProcessed: result.sessions,
      details: { sessions: result.sessions },
    });
  }
  return result;
}
