// D-1867: the pre-registered forward check of the universe score. Fixed before any result, never tuned.
//
//  - Each night: the scored companies are ranked by score (ties by code). The top fifth is compared with the
//    bottom fifth. Return = close of the 5th session after the night / open of the 1st session after it - 1 -
//    0.5 % (the D-1862 rule). A night counts only when its 5th session is on or before the as-of day (no
//    look-ahead), and only companies with both bars and no 2x price jump on the way take part (the stored bars
//    are raw: a consolidation is not a gain). A night needs at least 10 such companies.
//  - Window = the first 20 counted nights. Fewer = "pending". The window never moves.
//  - Measures: (1) the mean over nights of (top fifth mean - bottom fifth mean); (2) the share of nights where the
//    top fifth beat the median of 2000 random draws of the same size from the same night's pool.
//  - Draws: mulberry32 with the fixed seed, one stream in draw then night order; a draw's pooled mean = the mean
//    over the window nights of its per-night means.
//  - Verdict, once: PASS when the mean spread > 0 AND the top fifth's pooled mean is at or above the 90th
//    percentile of the pooled random draws; else FAIL. The verdict is stored once in run_record (append-only).
import type { Client } from "@libsql/client";
import { priceMicro } from "@/lib/arena/marketData";
import { BREAK_RATIO } from "@/lib/data/adjustBars";
import type { CalendarRow } from "@/lib/data/calendar";
import { nthSessionAfter } from "@/lib/picks/generate";
import { TRIAL_COST, barKey, mulberry32, type TrialBar } from "@/lib/picks/unprovenTrial";
import { recordSuccessOnce } from "@/lib/runs/runRecord";

type Db = Pick<Client, "execute">;

export const SCORE_TRIAL_JOB = "score-trial";
export const SCORE_PROGRESS_JOB = "score-trial-progress";
export const SCORE_TRIAL_NIGHTS = 20; // threshold-ok: D-1867 pre-registered window of nights
export const SCORE_TRIAL_DRAWS = 2000; // threshold-ok: D-1867 pre-registered number of random draws
export const SCORE_TRIAL_SEED = 0x1867_0001; // threshold-ok: D-1867 fixed PRNG seed
const PASS_QUANTILE = 0.9; // threshold-ok: D-1867 the random draws' 90th percentile
const HOLD_SESSIONS = 5; // threshold-ok: D-1867 the exit is the close of the 5th session after the night
const FIFTH = 5; // threshold-ok: D-1867 the top and bottom fifth
const MIN_POOL = 10; // threshold-ok: D-1867 companies a night needs
const MAX_NIGHTS_LOADED = 30; // threshold-ok: nights read (the window needs 20 counted ones)
const CHUNK = 200; // threshold-ok: codes per batched query
const PPM = 1_000_000; // threshold-ok: parts per million
const PCT = 100; // threshold-ok: percent base

export type ScoredNight = { readonly d: string; readonly scores: ReadonlyMap<string, number> };
export type ScoreTrialInput = {
  /** Scored nights, any order; each code once. */
  readonly nights: readonly ScoredNight[];
  /** Open / close by `barKey(code, d)`. */
  readonly bars: ReadonlyMap<string, TrialBar>;
  readonly calendar: readonly CalendarRow[];
  readonly asOfD: string;
};

export type ScoreTrialResult =
  | { readonly state: "pending"; readonly nights: number }
  | {
      readonly state: "decided";
      readonly verdict: "PASS" | "FAIL";
      readonly nights: number;
      /** Mean over nights of (top fifth - bottom fifth), ppm. */
      readonly meanSpreadPpm: number;
      /** Pooled mean return of the top fifth, ppm. */
      readonly topMeanPpm: number;
      /** The 90th percentile of the pooled random draws, ppm. */
      readonly p90Ppm: number;
      /** Share of window nights where the top fifth beat the random-draw median, percent. */
      readonly beatMedianPct: number;
      /** The 5th session after the window's last night. */
      readonly decidedD: string;
    };

/** Return of buying at the open of the 1st session after d and selling at the close of the 5th, or null. */
export function scoreReturn(
  code: string,
  d: string,
  bars: ReadonlyMap<string, TrialBar>,
  calendar: readonly CalendarRow[],
  asOfD: string,
): number | null {
  const last = nthSessionAfter(d, HOLD_SESSIONS, calendar);
  if (last > asOfD) return null; // not finished: no look-ahead
  const a = bars.get(barKey(code, nthSessionAfter(d, 1, calendar)));
  const b = bars.get(barKey(code, last));
  if (a === undefined || b === undefined || a.o <= 0n) return null;
  const ratio = Number(b.c) / Number(a.o); // money-float-ok: statistic, never a price
  if (ratio >= BREAK_RATIO || ratio <= 1 / BREAK_RATIO) return null; // a re-base, not a gain
  return ratio - 1 - TRIAL_COST;
}

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

export function runScoreTrial(inp: ScoreTrialInput): ScoreTrialResult {
  type Night = { d: string; top: number; spread: number; k: number; pool: number[] };
  const counted: Night[] = [];
  for (const n of [...inp.nights].sort((x, y) => (x.d < y.d ? -1 : 1))) {
    if (nthSessionAfter(n.d, HOLD_SESSIONS, inp.calendar) > inp.asOfD) continue;
    const rows: { code: string; score: number; r: number }[] = [];
    for (const [code, score] of n.scores) {
      const r = scoreReturn(code, n.d, inp.bars, inp.calendar, inp.asOfD);
      if (r !== null) rows.push({ code, score, r });
    }
    if (rows.length < MIN_POOL) continue;
    rows.sort((a, b) => b.score - a.score || (a.code < b.code ? -1 : 1));
    const k = Math.floor(rows.length / FIFTH);
    const top = mean(rows.slice(0, k).map((x) => x.r));
    const bottom = mean(rows.slice(-k).map((x) => x.r));
    counted.push({
      d: n.d,
      top,
      spread: top - bottom,
      k,
      pool: [...rows].sort((a, b) => (a.code < b.code ? -1 : 1)).map((x) => x.r),
    });
  }
  if (counted.length < SCORE_TRIAL_NIGHTS) return { state: "pending", nights: counted.length };
  const win = counted.slice(0, SCORE_TRIAL_NIGHTS);
  const rand = mulberry32(SCORE_TRIAL_SEED);
  const perNight: number[][] = win.map(() => []);
  const pooled: number[] = [];
  const work = win.map((n) => n.pool.slice());
  for (let i = 0; i < SCORE_TRIAL_DRAWS; i += 1) {
    let sum = 0;
    for (const [j, n] of win.entries()) {
      const rs = work[j]!;
      let s = 0;
      for (let t = 0; t < n.k; t += 1) {
        // partial Fisher-Yates on the night's working copy: a uniform draw without replacement
        const at = t + Math.floor(rand() * (rs.length - t));
        const tmp = rs[at]!;
        rs[at] = rs[t]!;
        rs[t] = tmp;
        s += tmp;
      }
      perNight[j]!.push(s / n.k);
      sum += s / n.k;
    }
    pooled.push(sum / win.length);
  }
  const sorted = [...pooled].sort((a, b) => a - b);
  const p90 = sorted[Math.ceil(PASS_QUANTILE * sorted.length) - 1]!;
  const topMean = mean(win.map((n) => n.top));
  const spread = mean(win.map((n) => n.spread));
  const beat = win.filter((n, j) => {
    const s = [...perNight[j]!].sort((a, b) => a - b);
    const med = (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2; // threshold-ok: median of an even count
    return n.top > med;
  }).length;
  return {
    state: "decided",
    verdict: spread > 0 && topMean >= p90 ? "PASS" : "FAIL",
    nights: win.length,
    meanSpreadPpm: Math.round(spread * PPM),
    topMeanPpm: Math.round(topMean * PPM),
    p90Ppm: Math.round(p90 * PPM),
    beatMedianPct: Math.round((beat * PCT) / win.length),
    decidedD: nthSessionAfter(win[win.length - 1]!.d, HOLD_SESSIONS, inp.calendar),
  };
}

// ---- store ----

const key = (market: string): string => `${SCORE_TRIAL_JOB}:${market}`;

/** The stored (decided) verdict of the market, or null while none is stored. */
export async function readScoreVerdict(
  db: Db,
  market: string,
): Promise<Extract<ScoreTrialResult, { state: "decided" }> | null> {
  // rows-ok: one stored verdict per market
  const r = await db.execute({
    sql: `SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success'
          ORDER BY id DESC LIMIT 1`,
    args: [key(market)],
  });
  if (r.rows.length === 0) return null;
  try {
    const v = JSON.parse(String(r.rows[0]!.details_json)) as ScoreTrialResult;
    return v.state === "decided" ? v : null;
  } catch {
    return null;
  }
}

/** The counted nights so far (stored by the nightly step while the trial is pending), 0 when none. */
export async function readScoreProgress(db: Db, market: string): Promise<number> {
  // rows-ok: the latest progress row of the market
  const r = await db.execute({
    sql: `SELECT details_json FROM run_record WHERE job = ? AND market = ? AND status = 'success'
          ORDER BY id DESC LIMIT 1`,
    args: [SCORE_PROGRESS_JOB, market],
  });
  if (r.rows.length === 0) return 0;
  try {
    const v = JSON.parse(String(r.rows[0]!.details_json)) as { nights?: unknown };
    return typeof v.nights === "number" ? v.nights : 0;
  } catch {
    return 0;
  }
}

/** Scored nights up to asOfD (first 30), their scores, and the bars of each night's 1st and 5th session after. */
export async function loadScoreTrialInput(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[] },
): Promise<ScoreTrialInput> {
  const nr = await db.execute({
    sql: `SELECT DISTINCT d FROM universe_score WHERE market = ? AND d <= ? ORDER BY d LIMIT ?`,
    args: [q.market, q.asOfD, MAX_NIGHTS_LOADED],
  });
  const days = nr.rows
    .map((x) => String(x.d))
    .filter((d) => nthSessionAfter(d, HOLD_SESSIONS, q.calendar) <= q.asOfD);
  const nights: ScoredNight[] = [];
  for (const d of days) {
    const s = await db.execute({
      sql: "SELECT code, score FROM universe_score WHERE market = ? AND d = ? ORDER BY code",
      args: [q.market, d],
    });
    nights.push({ d, scores: new Map(s.rows.map((x) => [String(x.code), Number(x.score)])) });
  }
  const dates = [
    ...new Set(
      days.flatMap((d) => [
        nthSessionAfter(d, 1, q.calendar),
        nthSessionAfter(d, HOLD_SESSIONS, q.calendar),
      ]),
    ),
  ].sort();
  const codes = [...new Set(nights.flatMap((n) => [...n.scores.keys()]))].sort();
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
  return { nights, bars, calendar: q.calendar, asOfD: q.asOfD };
}

/**
 * The trial's state as of `asOfD`: the stored verdict when decided, else computed now (a newly decided
 * verdict is stored once; while pending the counted nights are stored for the page). Run by the nightly
 * step, never by a page view, so a viewer costs one stored row.
 */
export async function scoreTrialVerdict(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[]; now: string },
): Promise<ScoreTrialResult> {
  const stored = await readScoreVerdict(db, q.market);
  if (stored !== null) return stored;
  const result = runScoreTrial(await loadScoreTrialInput(db, q));
  if (result.state === "decided") {
    await recordSuccessOnce(db, {
      job: SCORE_TRIAL_JOB,
      market: q.market,
      concurrencyKey: key(q.market),
      scheduledFor: q.asOfD,
      now: q.now,
      itemsProcessed: result.nights,
      details: result,
    });
  } else {
    await recordSuccessOnce(db, {
      job: SCORE_PROGRESS_JOB,
      market: q.market,
      concurrencyKey: `${SCORE_PROGRESS_JOB}:${q.market}:${q.asOfD}`,
      scheduledFor: q.asOfD,
      now: q.now,
      itemsProcessed: result.nights,
      details: { nights: result.nights },
    });
  }
  return result;
}
