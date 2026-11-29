// D-1872: the pre-registered forward check of the announcement-tone feature. Fixed before any result, never tuned.
// Even a PASS changes nothing live: the verdict is only recorded as evidence for a later decision.
//
//  - Session D's positive-tone codes (and negative-tone codes) are bought at the OPEN of the 1st session after D and
//    sold at the CLOSE of the 5th session after D; return = close / open - 1 - 0.5 % (the D-1862 cost). A code with a
//    raw 2x jump on the way leaves the pool (the scoreTrial re-base rule). A session counts once its exit session is
//    on or before the as-of day (no look-ahead) and at least TONE_MIN_POSITIVE (3) positive-tone codes have a return.
//  - Window = the first 20 counted sessions. Fewer = "pending". The window never moves.
//  - Measures: pooled mean of the positive-tone codes (mean over the window of the per-session mean); pooled mean of
//    the negative-tone codes (sessions with at least one negative-tone return); positive minus negative; and the
//    positive pooled mean against 2000 random draws (mulberry32, seed 0x18720001, one stream in draw then session
//    order) of the same per-session count from that session's U1/U2 active pool, entry and exit the same way.
//  - Verdict, once: PASS when positive > 0 AND positive >= the 90th percentile of the random pooled means AND
//    positive minus negative > 0 (no negative-tone return in the window = FAIL, the difference is undefined);
//    else FAIL. Stored once in run_record (job `tone-trial`), progress per session (job `tone-trial-progress`).
import type { Client } from "@libsql/client";
import { priceMicro } from "@/lib/arena/marketData";
import { BREAK_RATIO } from "@/lib/data/adjustBars";
import type { CalendarRow } from "@/lib/data/calendar";
import { nthSessionAfter } from "@/lib/picks/generate";
import { TRIAL_COST, barKey, mulberry32, type TrialBar } from "@/lib/picks/unprovenTrial";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { TONE_MIN_POSITIVE } from "./tone";
import { TONE_SHADOW_JOB, type StoredTone } from "./toneNight";

type Db = Pick<Client, "execute">;

export const TONE_TRIAL_JOB = "tone-trial";
export const TONE_PROGRESS_JOB = "tone-trial-progress";
export const TONE_TRIAL_SESSIONS = 20; // threshold-ok: D-1872 pre-registered window of sessions
export const TONE_TRIAL_DRAWS = 2000; // threshold-ok: D-1872 pre-registered number of random draws
export const TONE_TRIAL_SEED = 0x1872_0001; // threshold-ok: D-1872 fixed PRNG seed
const PASS_QUANTILE = 0.9; // threshold-ok: D-1872 the random draws' 90th percentile
const EXIT_SESSIONS = 5; // threshold-ok: D-1872 the exit is the close of the 5th session after D
const MAX_SESSIONS_LOADED = 30; // threshold-ok: sessions read (the window needs 20 counted ones)
const CHUNK = 200; // threshold-ok: codes per batched query
const PPM = 1_000_000; // threshold-ok: parts per million

export type ToneSession = {
  /** The session D whose announcements were scored. */
  readonly d: string;
  readonly positive: readonly string[];
  readonly negative: readonly string[];
  /** U1/U2 active, not halted codes of D (the random pool). */
  readonly pool: readonly string[];
};
export type ToneTrialInput = {
  readonly sessions: readonly ToneSession[];
  readonly bars: ReadonlyMap<string, TrialBar>;
  readonly calendar: readonly CalendarRow[];
  readonly asOfD: string;
};

export type ToneTrialResult =
  | { readonly state: "pending"; readonly sessions: number }
  | {
      readonly state: "decided";
      readonly verdict: "PASS" | "FAIL";
      readonly sessions: number;
      readonly positiveCodes: number;
      readonly negativeCodes: number;
      /** Pooled mean 5-session return of the positive-tone codes, ppm. */
      readonly positivePpm: number;
      /** Pooled mean of the negative-tone codes, ppm (0 when none had a return; see `negativeSessions`). */
      readonly negativePpm: number;
      readonly negativeSessions: number;
      /** The 90th percentile of the pooled random draws, ppm. */
      readonly p90Ppm: number;
      /** The 5th session after the window's last session. */
      readonly decidedD: string;
    };

const ratioOk = (r: number): boolean => r < BREAK_RATIO && r > 1 / BREAK_RATIO;

/** Open of the 1st session after d to the close of the 5th session after d, less the cost; null when unfinished, missing or re-based. */
export function toneReturn(
  code: string,
  d: string,
  bars: ReadonlyMap<string, TrialBar>,
  calendar: readonly CalendarRow[],
  asOfD: string,
): number | null {
  const exit = nthSessionAfter(d, EXIT_SESSIONS, calendar);
  if (exit > asOfD) return null; // not finished: no look-ahead
  const a = bars.get(barKey(code, nthSessionAfter(d, 1, calendar)));
  const b = bars.get(barKey(code, exit));
  if (a === undefined || b === undefined || a.o <= 0n) return null;
  const ratio = Number(b.c) / Number(a.o); // money-float-ok: statistic, never a price
  return ratioOk(ratio) ? ratio - 1 - TRIAL_COST : null;
}

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

export function runToneTrial(inp: ToneTrialInput): ToneTrialResult {
  type Sess = { d: string; pos: number[]; neg: number[]; pool: number[] };
  const counted: Sess[] = [];
  for (const s of [...inp.sessions].sort((x, y) => (x.d < y.d ? -1 : 1))) {
    if (nthSessionAfter(s.d, EXIT_SESSIONS, inp.calendar) > inp.asOfD) continue;
    const ret = (codes: readonly string[]): number[] => {
      const out: number[] = [];
      for (const c of [...codes].sort()) {
        const r = toneReturn(c, s.d, inp.bars, inp.calendar, inp.asOfD);
        if (r !== null) out.push(r);
      }
      return out;
    };
    const pos = ret(s.positive);
    if (pos.length < TONE_MIN_POSITIVE) continue;
    counted.push({ d: s.d, pos, neg: ret(s.negative), pool: ret(s.pool) });
  }
  if (counted.length < TONE_TRIAL_SESSIONS) return { state: "pending", sessions: counted.length };
  const win = counted.slice(0, TONE_TRIAL_SESSIONS);
  const rand = mulberry32(TONE_TRIAL_SEED);
  const work = win.map((s) => s.pool.slice());
  const pooled: number[] = [];
  for (let i = 0; i < TONE_TRIAL_DRAWS; i += 1) {
    let sum = 0;
    for (const [j, s] of win.entries()) {
      const rs = work[j]!;
      const k = Math.min(s.pos.length, rs.length);
      let tot = 0;
      for (let t = 0; t < k; t += 1) {
        // partial Fisher-Yates on the session's working copy: a uniform draw without replacement
        const at = t + Math.floor(rand() * (rs.length - t));
        const tmp = rs[at]!;
        rs[at] = rs[t]!;
        rs[t] = tmp;
        tot += tmp;
      }
      sum += k > 0 ? tot / k : 0;
    }
    pooled.push(sum / win.length);
  }
  const sorted = [...pooled].sort((a, b) => a - b);
  const p90 = sorted[Math.ceil(PASS_QUANTILE * sorted.length) - 1]!;
  const pos = mean(win.map((s) => mean(s.pos)));
  const negWin = win.filter((s) => s.neg.length > 0);
  const neg = negWin.length > 0 ? mean(negWin.map((s) => mean(s.neg))) : null;
  return {
    state: "decided",
    verdict: pos > 0 && pos >= p90 && neg !== null && pos - neg > 0 ? "PASS" : "FAIL",
    sessions: win.length,
    positiveCodes: win.reduce((n, s) => n + s.pos.length, 0),
    negativeCodes: win.reduce((n, s) => n + s.neg.length, 0),
    positivePpm: Math.round(pos * PPM),
    negativePpm: neg === null ? 0 : Math.round(neg * PPM),
    negativeSessions: negWin.length,
    p90Ppm: Math.round(p90 * PPM),
    decidedD: nthSessionAfter(win[win.length - 1]!.d, EXIT_SESSIONS, inp.calendar),
  };
}

// ---- store ----

const key = (market: string): string => `${TONE_TRIAL_JOB}:${market}`;

/** The stored (decided) verdict of the market, or null while none is stored. */
export async function readToneVerdict(
  db: Db,
  market: string,
): Promise<Extract<ToneTrialResult, { state: "decided" }> | null> {
  // rows-ok: one stored verdict per market
  const r = await db.execute({
    sql: `SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success'
          ORDER BY id DESC LIMIT 1`,
    args: [key(market)],
  });
  if (r.rows.length === 0) return null;
  try {
    const v = JSON.parse(String(r.rows[0]!.details_json)) as ToneTrialResult;
    return v.state === "decided" ? v : null;
  } catch {
    return null;
  }
}

/** Stored sessions with at least 3 positive codes up to asOfD (first 30), and the bars of each session's entry and exit day. */
export async function loadToneTrialInput(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[] },
): Promise<ToneTrialInput> {
  const sr = await db.execute({
    sql: `SELECT details_json FROM run_record
          WHERE job = ? AND market = ? AND status = 'success' AND items_processed >= ? AND scheduled_for <= ?
          ORDER BY scheduled_for LIMIT ?`,
    args: [TONE_SHADOW_JOB, q.market, TONE_MIN_POSITIVE, q.asOfD, MAX_SESSIONS_LOADED],
  });
  const sessions: ToneSession[] = [];
  for (const row of sr.rows) {
    try {
      const v = JSON.parse(String(row.details_json)) as StoredTone;
      sessions.push({ d: v.d, positive: v.positive, negative: v.negative, pool: v.pool });
    } catch {
      continue;
    }
  }
  const finished = sessions.filter(
    (s) => nthSessionAfter(s.d, EXIT_SESSIONS, q.calendar) <= q.asOfD,
  );
  const dates = [
    ...new Set(
      finished.flatMap((s) => [
        nthSessionAfter(s.d, 1, q.calendar),
        nthSessionAfter(s.d, EXIT_SESSIONS, q.calendar),
      ]),
    ),
  ].sort();
  const codes = [
    ...new Set(finished.flatMap((s) => [...s.positive, ...s.negative, ...s.pool])),
  ].sort();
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
export async function toneTrialVerdict(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[]; now: string },
): Promise<ToneTrialResult> {
  const stored = await readToneVerdict(db, q.market);
  if (stored !== null) return stored;
  const result = runToneTrial(await loadToneTrialInput(db, q));
  if (result.state === "decided") {
    await recordSuccessOnce(db, {
      job: TONE_TRIAL_JOB,
      market: q.market,
      concurrencyKey: key(q.market),
      scheduledFor: q.asOfD,
      now: q.now,
      itemsProcessed: result.sessions,
      details: result,
    });
  } else {
    await recordSuccessOnce(db, {
      job: TONE_PROGRESS_JOB,
      market: q.market,
      concurrencyKey: `${TONE_PROGRESS_JOB}:${q.market}:${q.asOfD}`,
      scheduledFor: q.asOfD,
      now: q.now,
      itemsProcessed: result.sessions,
      details: { sessions: result.sessions },
    });
  }
  return result;
}
