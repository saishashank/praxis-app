// D-1868: the pre-registered forward check of the machine-learning ranker (shadow). Fixed before any result, never
// tuned. Even a PASS changes nothing live: the verdict is only recorded and reported.
//
//  - Each night the ML ranks (stored by the nightly shadow step, 0..100) of the night's companies are ordered (ties
//    by code); the top fifth is compared with the bottom fifth. Return = close of the 5th session after the night /
//    open of the 1st session after it - 1 - 0.5 % per leg (`scoreReturn`, the D-1862 rule). A night counts only when
//    its 5th session is on or before the as-of day, a company with a 2x jump on the way leaves the pool, and a night
//    needs 10 such companies.
//  - Window = the first 20 counted nights. Fewer = "pending". The window never moves.
//  - Measures: (1) mean over nights of (ML top fifth - ML bottom fifth); (2) the ML top fifth's pooled mean against
//    the 90th percentile of 2000 random draws of the same size from the same night's pool (mulberry32, seed
//    0x18680001); (3) the ML top fifth against the D-1867 universe-score top fifth of the same night and the same
//    pool (only nights with stored universe scores; none = not measurable = no PASS); (4) reported, not in the
//    verdict: the mean return of that night's SL shortlist picks (rule version starting "SL") against the ML top
//    fifth on those nights.
//  - Verdict, once: PASS when the mean spread > 0 AND the ML top fifth's pooled mean is at or above the 90th
//    percentile of the random draws AND it is at or above the universe score's top fifth; else FAIL.
import type { Client } from "@libsql/client";
import { priceMicro } from "@/lib/arena/marketData";
import type { CalendarRow } from "@/lib/data/calendar";
import { nthSessionAfter } from "@/lib/picks/generate";
import { barKey, mulberry32, type TrialBar } from "@/lib/picks/unprovenTrial";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { scoreReturn } from "./scoreTrial";

type Db = Pick<Client, "execute">;

export const ML_TRIAL_JOB = "ml-trial";
export const ML_PROGRESS_JOB = "ml-trial-progress";
export const ML_SHADOW_JOB = "ml-shadow";
export const ML_TRIAL_NIGHTS = 20; // threshold-ok: D-1868 pre-registered window of nights
export const ML_TRIAL_DRAWS = 2000; // threshold-ok: D-1868 pre-registered number of random draws
export const ML_TRIAL_SEED = 0x1868_0001; // threshold-ok: D-1868 fixed PRNG seed
const PASS_QUANTILE = 0.9; // threshold-ok: D-1868 the random draws' 90th percentile
const HOLD_SESSIONS = 5; // threshold-ok: D-1868 the exit is the close of the 5th session after the night
const FIFTH = 5; // threshold-ok: D-1868 the top and bottom fifth
const MIN_POOL = 10; // threshold-ok: D-1868 companies a night needs
const MAX_NIGHTS_LOADED = 30; // threshold-ok: nights read (the window needs 20 counted ones)
const CHUNK = 200; // threshold-ok: codes per batched query
const PPM = 1_000_000; // threshold-ok: parts per million

export type MlNight = {
  readonly d: string;
  /** The ML rank 0..100 of each code that night. */
  readonly ranks: ReadonlyMap<string, number>;
  /** The D-1867 universe score of each code that night, null when none is stored. */
  readonly universe: ReadonlyMap<string, number> | null;
  /** Codes of that night's SL shortlist picks. */
  readonly sl: readonly string[];
};
export type MlTrialInput = {
  readonly nights: readonly MlNight[];
  readonly bars: ReadonlyMap<string, TrialBar>;
  readonly calendar: readonly CalendarRow[];
  readonly asOfD: string;
};

export type MlTrialResult =
  | { readonly state: "pending"; readonly nights: number }
  | {
      readonly state: "decided";
      readonly verdict: "PASS" | "FAIL";
      readonly nights: number;
      /** Mean over nights of (ML top fifth - ML bottom fifth), ppm. */
      readonly meanSpreadPpm: number;
      /** Pooled mean return of the ML top fifth, ppm. */
      readonly mlTopPpm: number;
      /** The 90th percentile of the pooled random draws, ppm. */
      readonly p90Ppm: number;
      /** Nights with stored universe scores. */
      readonly universeNights: number;
      /** Pooled mean of the universe score's top fifth on those nights, ppm (null when none). */
      readonly universeTopPpm: number | null;
      /** The ML top fifth's pooled mean on those same nights, ppm (null when none). */
      readonly mlTopOnUniversePpm: number | null;
      /** Nights with SL picks that have a return. */
      readonly slNights: number;
      /** Pooled mean return of the SL picks on those nights, ppm (null when none). */
      readonly slPpm: number | null;
      /** The ML top fifth's pooled mean on those same nights, ppm (null when none). */
      readonly mlTopOnSlPpm: number | null;
      readonly decidedD: string;
    };

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
const ppm = (x: number): number => Math.round(x * PPM);
const byDesc = (a: { code: string; v: number }, b: { code: string; v: number }): number =>
  b.v - a.v || (a.code < b.code ? -1 : 1);

export function runMlTrial(inp: MlTrialInput): MlTrialResult {
  type Night = {
    top: number;
    spread: number;
    k: number;
    pool: number[];
    uni: number | null;
    sl: number | null;
    d: string;
  };
  const counted: Night[] = [];
  for (const n of [...inp.nights].sort((x, y) => (x.d < y.d ? -1 : 1))) {
    if (nthSessionAfter(n.d, HOLD_SESSIONS, inp.calendar) > inp.asOfD) continue;
    const rows: { code: string; v: number; r: number }[] = [];
    for (const [code, v] of n.ranks) {
      const r = scoreReturn(code, n.d, inp.bars, inp.calendar, inp.asOfD);
      if (r !== null) rows.push({ code, v, r });
    }
    if (rows.length < MIN_POOL) continue;
    rows.sort(byDesc);
    const k = Math.floor(rows.length / FIFTH);
    const top = mean(rows.slice(0, k).map((x) => x.r));
    const bottom = mean(rows.slice(-k).map((x) => x.r));
    let uni: number | null = null;
    if (n.universe !== null) {
      const u = rows
        .filter((x) => n.universe!.has(x.code))
        .map((x) => ({ code: x.code, v: n.universe!.get(x.code)!, r: x.r }))
        .sort(byDesc);
      if (u.length >= k) uni = mean(u.slice(0, k).map((x) => x.r));
    }
    const slRet = n.sl
      .map((c) => scoreReturn(c, n.d, inp.bars, inp.calendar, inp.asOfD))
      .filter((x): x is number => x !== null);
    counted.push({
      d: n.d,
      top,
      spread: top - bottom,
      k,
      pool: [...rows].sort((a, b) => (a.code < b.code ? -1 : 1)).map((x) => x.r),
      uni,
      sl: slRet.length > 0 ? mean(slRet) : null,
    });
  }
  if (counted.length < ML_TRIAL_NIGHTS) return { state: "pending", nights: counted.length };
  const win = counted.slice(0, ML_TRIAL_NIGHTS);
  const rand = mulberry32(ML_TRIAL_SEED);
  const pooled: number[] = [];
  const work = win.map((n) => n.pool.slice());
  for (let i = 0; i < ML_TRIAL_DRAWS; i += 1) {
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
      sum += s / n.k;
    }
    pooled.push(sum / win.length);
  }
  const sorted = [...pooled].sort((a, b) => a - b);
  const p90 = sorted[Math.ceil(PASS_QUANTILE * sorted.length) - 1]!;
  const topMean = mean(win.map((n) => n.top));
  const spread = mean(win.map((n) => n.spread));
  const uniNights = win.filter((n) => n.uni !== null);
  const slNights = win.filter((n) => n.sl !== null);
  const uniTop = uniNights.length > 0 ? mean(uniNights.map((n) => n.uni!)) : null;
  const mlOnUni = uniNights.length > 0 ? mean(uniNights.map((n) => n.top)) : null;
  const beatsUniverse = uniTop !== null && mlOnUni !== null && mlOnUni >= uniTop;
  return {
    state: "decided",
    verdict: spread > 0 && topMean >= p90 && beatsUniverse ? "PASS" : "FAIL",
    nights: win.length,
    meanSpreadPpm: ppm(spread),
    mlTopPpm: ppm(topMean),
    p90Ppm: ppm(p90),
    universeNights: uniNights.length,
    universeTopPpm: uniTop === null ? null : ppm(uniTop),
    mlTopOnUniversePpm: mlOnUni === null ? null : ppm(mlOnUni),
    slNights: slNights.length,
    slPpm: slNights.length > 0 ? ppm(mean(slNights.map((n) => n.sl!))) : null,
    mlTopOnSlPpm: slNights.length > 0 ? ppm(mean(slNights.map((n) => n.top))) : null,
    decidedD: nthSessionAfter(win[win.length - 1]!.d, HOLD_SESSIONS, inp.calendar),
  };
}

// ---- store ----

const key = (market: string): string => `${ML_TRIAL_JOB}:${market}`;

/** The stored (decided) verdict of the market, or null while none is stored. */
export async function readMlVerdict(
  db: Db,
  market: string,
): Promise<Extract<MlTrialResult, { state: "decided" }> | null> {
  // rows-ok: one stored verdict per market
  const r = await db.execute({
    sql: `SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success'
          ORDER BY id DESC LIMIT 1`,
    args: [key(market)],
  });
  if (r.rows.length === 0) return null;
  try {
    const v = JSON.parse(String(r.rows[0]!.details_json)) as MlTrialResult;
    return v.state === "decided" ? v : null;
  } catch {
    return null;
  }
}

/** The shadow nights up to asOfD (first 30): stored ranks, universe scores, SL picks, and the bars of the trade. */
export async function loadMlTrialInput(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[] },
): Promise<MlTrialInput> {
  const sr = await db.execute({
    sql: `SELECT scheduled_for, details_json FROM run_record
          WHERE job = ? AND market = ? AND status = 'success' AND scheduled_for <= ?
          ORDER BY scheduled_for LIMIT ?`,
    args: [ML_SHADOW_JOB, q.market, q.asOfD, MAX_NIGHTS_LOADED],
  });
  const nights: MlNight[] = [];
  for (const row of sr.rows) {
    const d = String(row.scheduled_for);
    if (nthSessionAfter(d, HOLD_SESSIONS, q.calendar) > q.asOfD) continue;
    let ranks: Map<string, number>;
    try {
      const v = JSON.parse(String(row.details_json)) as { codes?: unknown; ranks?: unknown };
      if (!Array.isArray(v.codes) || !Array.isArray(v.ranks)) continue;
      ranks = new Map((v.codes as string[]).map((c, i) => [c, Number((v.ranks as number[])[i])]));
    } catch {
      continue;
    }
    const u = await db.execute({
      sql: "SELECT code, score FROM universe_score WHERE market = ? AND d = ? ORDER BY code",
      args: [q.market, d],
    });
    const p = await db.execute({
      sql: `SELECT DISTINCT code FROM pick WHERE market = ? AND d = ? AND rule_version LIKE 'SL%' ORDER BY code`,
      args: [q.market, d],
    });
    nights.push({
      d,
      ranks,
      universe:
        u.rows.length === 0 ? null : new Map(u.rows.map((x) => [String(x.code), Number(x.score)])),
      sl: p.rows.map((x) => String(x.code)),
    });
  }
  const dates = [
    ...new Set(
      nights.flatMap((n) => [
        nthSessionAfter(n.d, 1, q.calendar),
        nthSessionAfter(n.d, HOLD_SESSIONS, q.calendar),
      ]),
    ),
  ].sort();
  const codes = [...new Set(nights.flatMap((n) => [...n.ranks.keys(), ...n.sl]))].sort();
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
 * The trial's state as of `asOfD`: the stored verdict when decided, else computed now (a newly decided verdict is
 * stored once; while pending the counted nights are stored per night). Run by the nightly step only.
 */
export async function mlTrialVerdict(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[]; now: string },
): Promise<MlTrialResult> {
  const stored = await readMlVerdict(db, q.market);
  if (stored !== null) return stored;
  const result = runMlTrial(await loadMlTrialInput(db, q));
  if (result.state === "decided") {
    await recordSuccessOnce(db, {
      job: ML_TRIAL_JOB,
      market: q.market,
      concurrencyKey: key(q.market),
      scheduledFor: q.asOfD,
      now: q.now,
      itemsProcessed: result.nights,
      details: result,
    });
  } else {
    await recordSuccessOnce(db, {
      job: ML_PROGRESS_JOB,
      market: q.market,
      concurrencyKey: `${ML_PROGRESS_JOB}:${q.market}:${q.asOfD}`,
      scheduledFor: q.asOfD,
      now: q.now,
      itemsProcessed: result.nights,
      details: { nights: result.nights },
    });
  }
  return result;
}
