// D-1893: the pre-registered forward trial of the industry-momentum candidates, `industry-mom-trial`. SHADOW ONLY: a PASS
// is recorded and reported, never acted on. The rule is the D-1862 rule (./unprovenTrial.ts, reused as is):
//  - a candidate's return = close of the 5th session after its night / open of the 1st session after - 1 - 0.5 %, counted
//    once that 5th session is on or before the as-of day (no look-ahead);
//  - candidates = the top 5 U1/U2 stocks by 63-session return among the winner industries (./industryMomentum.ts), stored
//    with each night;
//  - window = the first 20 distinct nights with at least one counted candidate; fewer = "pending"; never moves;
//  - our mean against 2000 random draws from each night's U1/U2 pool (stored with the night), same count per night;
//    percentile = share of draws strictly below ours; PASS at the 90th percentile or above, else FAIL;
//  - fixed seed 0x1893_0001 (mulberry32), no clock, no Math.random.
// The verdict is stored once (job `industry-mom-trial`, key `industry-mom-trial:<market>`, no migration) and never changes.
import type { Client } from "@libsql/client";
import { priceMicro } from "@/lib/arena/marketData";
import type { CalendarRow } from "@/lib/data/calendar";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { nthSessionAfter } from "./generate";
import { INDUSTRY_JOB } from "./industryMomentum";
import {
  barKey,
  runTrial,
  type TrialBar,
  type TrialInput,
  type TrialResult,
} from "./unprovenTrial";

type Db = Pick<Client, "execute">;

export const INDUSTRY_TRIAL_JOB = "industry-mom-trial";
export const INDUSTRY_TRIAL_SEED = 0x1893_0001; // threshold-ok: D-1893 fixed PRNG seed of the industry-momentum trial
const HOLD_SESSIONS = 5; // threshold-ok: D-1893 (as D-1862) the return runs to the 5th session after the night
const MAX_NIGHTS_LOADED = 25; // threshold-ok: nights read (the window needs 20 with counted candidates)
const CHUNK = 200; // threshold-ok: codes per batched query

type StoredNight = {
  readonly d: string;
  readonly candidates: readonly { readonly code: string }[];
  readonly pool: readonly string[];
};

const key = (market: string): string => `${INDUSTRY_TRIAL_JOB}:${market}`;

/** The stored (decided) verdict of the market, or null while none is stored. */
export async function readIndustryMomVerdict(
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
    const v = JSON.parse(String(r.rows[0]!.details_json)) as TrialResult;
    return v.state === "decided" ? v : null;
  } catch {
    return null;
  }
}

/**
 * Stored industry-momentum nights with at least one candidate up to asOfD (the first 25), and the bars of each finished
 * night's entry and exit session for the candidate and pool codes. Bounded by run_record date and code chunks of 200.
 */
export async function loadIndustryMomTrialInput(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[] },
): Promise<TrialInput> {
  const sr = await db.execute({
    sql: `SELECT details_json FROM run_record
          WHERE job = ? AND market = ? AND status = 'success' AND items_processed >= 1 AND scheduled_for <= ?
          ORDER BY scheduled_for LIMIT ?`,
    args: [INDUSTRY_JOB, q.market, q.asOfD, MAX_NIGHTS_LOADED],
  });
  const nights: StoredNight[] = [];
  for (const row of sr.rows) {
    try {
      nights.push(JSON.parse(String(row.details_json)) as StoredNight);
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
  const codes = [
    ...new Set(finished.flatMap((n) => [...n.candidates.map((c) => c.code), ...n.pool])),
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
  return {
    picks: nights.flatMap((n) => n.candidates.map((c) => ({ d: n.d, code: c.code }))),
    bars,
    pools: new Map(nights.map((n) => [n.d, n.pool])),
    calendar: q.calendar,
    asOfD: q.asOfD,
  };
}

/**
 * The trial's state as of `asOfD`: the stored verdict when decided, else computed now; a newly decided verdict is stored
 * once (a re-run keeps the first). Run by the nightly step, never by a page view.
 */
export async function industryMomTrialVerdict(
  db: Db,
  q: { market: string; asOfD: string; calendar: readonly CalendarRow[]; now: string },
): Promise<TrialResult> {
  const stored = await readIndustryMomVerdict(db, q.market);
  if (stored !== null) return stored;
  const result = runTrial(await loadIndustryMomTrialInput(db, q), INDUSTRY_TRIAL_SEED);
  if (result.state === "decided") {
    await recordSuccessOnce(db, {
      job: INDUSTRY_TRIAL_JOB,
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
