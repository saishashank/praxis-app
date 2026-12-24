// D-1915 (key picks_health_gate for the outlets): the nightly health proof. A night is checked once, on every exit path of
// a trading day, and stored as one run record (`picks-health:<market>:<d>`); the 00:15 replay job stores the parity
// check beside it (`picks-parity:<market>:<d>`, ./parity.ts). Outlets read the two with `readNightHealth`; a missing
// record is Failed (fail closed). Fixed reason codes only are stored (SEC-110), with their plain words for the page.
// The percentages are engineering tolerances, not tuned on any outcome.
import type { Client } from "@libsql/client";
import {
  addDays,
  marketDate,
  localToUtc,
  previousTradingDay,
  sessionTimes,
} from "@/lib/data/calendar";
import type { CalendarRow } from "@/lib/data/calendar";
import { loadCalendarRows } from "@/lib/data/calendarAdmin";
import { staticProfile } from "@/lib/market/staticProfile.mjs";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import type { NightHealthState, NightHealthView } from "./nightHealthTypes";

export type { NightHealthState, NightHealthView } from "./nightHealthTypes";

type Db = Pick<Client, "execute">;

export const HEALTH_JOB = "picks-health";
export const PARITY_JOB = "picks-parity";
export const healthKey = (market: string, d: string): string => `${HEALTH_JOB}:${market}:${d}`;
export const parityKey = (market: string, d: string): string => `${PARITY_JOB}:${market}:${d}`;

export const BARS_SHARE = 0.98; // threshold-ok: D-1915 condition 3, bars on D for at least 98 % of the liquid codes
export const BARS_MEDIAN_BAND = 0.1; // threshold-ok: D-1915 condition 3, within 10 % of the recent median
export const BARS_FLOOR = 300; // threshold-ok: D-1915 condition 3, the fixed floor (the liquid tiers hold about 450)
export const MEDIAN_NIGHTS = 20; // threshold-ok: D-1915 condition 3, nights of the median
export const BREAKS_SHARE = 0.05; // threshold-ok: D-1915 condition 5, codes left out for an unexplained break
const PARITY_DUE = "07:00"; // threshold-ok: D-1915 condition 10, the parity record is due by this market time next day
const RECORD_DUE = "22:00"; // threshold-ok: D-1915 the evening run is over by then; before it, last session's night is shown
const CALENDAR_BACK_DAYS = 60; // threshold-ok: D-1915 calendar rows read around the night
const CALENDAR_AHEAD_DAYS = 10; // threshold-ok: D-1915 calendar rows read around the night

/** The run-record job names of the nightly steps the picks depend on (kept light: no agent module is imported). */
export const DEPENDENCY_JOBS = {
  ingest: "ingest-batch1",
  close: "arena-close",
  signals: "arena-signals",
  review: "arena-review",
} as const;
const DEPENDENCY_KEYS = (market: string, d: string) => ({
  ingest: `batch1:${market}:${d}`,
  close: `arena-2a:${market}:${d}`,
  signals: `arena-2b:${market}:${d}`,
  review: `arena-3:${market}:${d}`,
});

export type ReasonCode =
  | "not_session"
  | "universe_missing"
  | "bars_short"
  | "shortlist_failed"
  | "breaks_many"
  | "signals_partial"
  | "news_missing"
  | "regime_missing"
  | "step_missing"
  | "parity_mismatch"
  | "parity_missing"
  | "health_missing";

export const REASON_WORDS: Readonly<Record<ReasonCode, string>> = {
  not_session: "the night checked is not the latest closed session",
  universe_missing: "the company list was not updated",
  bars_short: "prices are missing",
  shortlist_failed: "the shortlist did not run",
  breaks_many: "too many unexplained price jumps",
  signals_partial: "strategies missing; shortlist only",
  news_missing: "news check not run",
  regime_missing: "the market state is not recorded",
  step_missing: "a nightly step did not finish",
  parity_mismatch: "the stored picks do not match a second calculation",
  parity_missing: "the second calculation did not run",
  health_missing: "no check was recorded for the night",
};

/** Only these two leave the picks shown, with a banner. */
const REDUCING: ReadonlySet<ReasonCode> = new Set(["signals_partial", "news_missing"]);

export const stateOf = (codes: readonly ReasonCode[]): NightHealthState =>
  codes.some((c) => !REDUCING.has(c)) ? "failed" : codes.length > 0 ? "reduced" : "complete";

/** The latest session closed at `now`, by the market's close time and the calendar. */
export function closedSession(
  market: string,
  now: string,
  calendar: readonly CalendarRow[],
): string {
  const p = staticProfile(market);
  const tz = p.tz!;
  const today = marketDate(new Date(now), tz);
  const times = sessionTimes(
    today,
    { open_time: p.sessionOpen!, close_time: p.sessionClose!, tz },
    calendar,
  );
  return times !== null && Date.parse(now) >= times.close.getTime()
    ? today
    : previousTradingDay(today, calendar);
}

/** The session whose night the outlets must show: today's only once its evening run should be over or is stored. */
function shownSessions(market: string, now: string, calendar: readonly CalendarRow[]): string[] {
  const d = closedSession(market, now, calendar);
  const tz = staticProfile(market).tz!;
  if (Date.parse(now) >= localToUtc(d, RECORD_DUE, tz).getTime()) return [d];
  return [d, previousTradingDay(d, calendar)];
}

async function calendarAround(db: Db, market: string, now: string): Promise<CalendarRow[]> {
  const today = marketDate(new Date(now), staticProfile(market).tz!);
  return loadCalendarRows(
    db,
    market,
    addDays(today, -CALENDAR_BACK_DAYS),
    addDays(today, CALENDAR_AHEAD_DAYS),
  );
}

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

const count = async (db: Db, sql: string, args: (string | number)[]): Promise<number> => {
  const r = await db.execute({ sql, args });
  return Number(r.rows[0]?.n ?? 0); // money-float-ok: a row count
};

const detailsOf = (v: unknown): Record<string, unknown> => {
  try {
    const x: unknown = JSON.parse(String(v));
    return typeof x === "object" && x !== null ? (x as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

export type NightFacts = {
  readonly market: string;
  readonly d: string;
  readonly now: string;
  readonly calendar: readonly CalendarRow[];
  /** The shortlist step threw tonight. */
  readonly shortlistFailed: boolean;
  /** The shortlist's liquid codes and those left out for an unexplained break; null when it did not read bars. */
  readonly breaks: { readonly codes: number; readonly left: number } | null;
  /** Tests plant a small market; the nightly never passes it. */
  readonly barsFloor?: number;
};

const LIQUID = `u.market = ? AND u.d = ? AND u.status = 'active' AND u.tier IN ('U1', 'U2')`;

/** The reason codes of the night from the stored state (conditions 1 to 9) and the bar count used by condition 3. */
export async function assessNight(
  db: Db,
  f: NightFacts,
): Promise<{ codes: ReasonCode[]; bars: number }> {
  const codes: ReasonCode[] = [];
  // 1: the session just closed
  if (f.d !== closedSession(f.market, f.now, f.calendar)) codes.push("not_session");
  // 2 and 3: the snapshot of D and the bars on D of its liquid codes
  const active = await count(db, `SELECT COUNT(*) AS n FROM universe_snapshot u WHERE ${LIQUID}`, [
    f.market,
    f.d,
  ]);
  let bars = 0;
  if (active === 0) codes.push("universe_missing");
  else {
    bars = await count(
      db,
      `SELECT COUNT(*) AS n FROM universe_snapshot u
       JOIN price_bar p ON p.market = u.market AND p.code = u.code AND p.d = u.d WHERE ${LIQUID}`,
      [f.market, f.d],
    );
    const past = await db.execute({
      sql: `SELECT details_json FROM run_record
            WHERE job = ? AND market = ? AND status = 'success' AND scheduled_for < ?
            ORDER BY started_at DESC LIMIT ?`,
      args: [HEALTH_JOB, f.market, f.d, MEDIAN_NIGHTS],
    });
    const nights = past.rows
      .map((r) => Number(detailsOf(r.details_json).bars)) // money-float-ok: a bar count
      .filter((n) => Number.isFinite(n) && n > 0);
    const mid = nights.length === 0 ? null : median(nights);
    if (
      bars < Math.ceil(active * BARS_SHARE) ||
      (mid !== null && Math.abs(bars - mid) > mid * BARS_MEDIAN_BAND) ||
      bars < (f.barsFloor ?? BARS_FLOOR)
    )
      codes.push("bars_short");
  }
  // 4 and 5: the shortlist
  if (f.shortlistFailed) codes.push("shortlist_failed");
  if (f.breaks !== null && f.breaks.left > f.breaks.codes * BREAKS_SHARE) codes.push("breaks_many");
  // 6 and 9: the nightly steps (index on job and start time; a run starts no earlier than the day before D)
  const jobs = Object.values(DEPENDENCY_JOBS);
  const runs = await db.execute({
    sql: `SELECT concurrency_key AS k, status, details_json FROM run_record
          WHERE job IN (${jobs.map(() => "?").join(", ")}) AND started_at >= ?
            AND status IN ('success', 'degraded')`,
    args: [...jobs, `${addDays(f.d, -1)}T00:00:00.000Z`],
  });
  const done = new Map(runs.rows.map((r) => [String(r.k), r]));
  const keys = DEPENDENCY_KEYS(f.market, f.d);
  const signals = done.get(keys.signals);
  if (signals !== undefined) {
    const x = detailsOf(signals.details_json);
    if ((x.partial !== undefined && x.partial !== null) || x.reason === "late_2a")
      codes.push("signals_partial");
  }
  // 7: the announcement step had a good poll on D
  const polls = await count(
    db,
    `SELECT COALESCE(SUM(ok), 0) AS n FROM sentinel_poll_day
     WHERE market = ? AND source = 'asx_announcements' AND d = ?`,
    [f.market, f.d],
  );
  if (polls === 0) codes.push("news_missing");
  // 8: a market state row for D
  const regime = await count(
    db,
    "SELECT COUNT(*) AS n FROM regime_daily WHERE market = ? AND d = ?",
    [f.market, f.d],
  );
  if (regime === 0) codes.push("regime_missing");
  if (Object.values(keys).some((k) => !done.has(k))) codes.push("step_missing");
  return { codes, bars };
}

/** Assesses and stores the night once (a re-run keeps the first record). */
export async function storeNightHealth(db: Db, f: NightFacts): Promise<NightHealthState> {
  const a = await assessNight(db, f);
  const state = stateOf(a.codes);
  await recordSuccessOnce(db, {
    job: HEALTH_JOB,
    market: f.market,
    concurrencyKey: healthKey(f.market, f.d),
    scheduledFor: f.d,
    now: f.now,
    itemsProcessed: a.codes.length,
    details: { d: f.d, state, codes: a.codes, bars: a.bars },
  });
  return state;
}

const codesOf = (v: unknown): ReasonCode[] =>
  Array.isArray(v)
    ? v.filter((c): c is ReasonCode => typeof c === "string" && c in REASON_WORDS)
    : [];

/** The newest earlier night stored complete whose second calculation did not disagree. */
async function lastComplete(db: Db, market: string, d: string): Promise<string | null> {
  const r = await db.execute({
    sql: `SELECT r.scheduled_for AS d FROM run_record r
          WHERE r.job = ? AND r.market = ? AND r.status = 'success' AND r.scheduled_for < ?
            AND json_extract(r.details_json, '$.state') = 'complete'
            AND NOT EXISTS (SELECT 1 FROM run_record x
              WHERE x.concurrency_key = ? || r.scheduled_for AND x.status = 'success'
                AND json_extract(x.details_json, '$.ok') = 0)
          ORDER BY r.scheduled_for DESC LIMIT 1`,
    args: [HEALTH_JOB, market, d, `${PARITY_JOB}:${market}:`],
  });
  return r.rows.length === 0 ? null : String(r.rows[0]!.d);
}

/** The state every outlet shows; a night with no record is Failed. */
export async function readNightHealth(
  db: Db,
  q: { market: string; now: string; calendar?: readonly CalendarRow[] },
): Promise<NightHealthView> {
  const calendar = q.calendar ?? (await calendarAround(db, q.market, q.now));
  const sessions = shownSessions(q.market, q.now, calendar);
  const keys = sessions.flatMap((d) => [healthKey(q.market, d), parityKey(q.market, d)]);
  const r = await db.execute({
    sql: `SELECT concurrency_key AS k, details_json FROM run_record
          WHERE concurrency_key IN (${keys.map(() => "?").join(", ")}) AND status = 'success'`,
    args: keys,
  });
  const found = new Map(r.rows.map((x) => [String(x.k), detailsOf(x.details_json)]));
  const d = sessions.find((s) => found.has(healthKey(q.market, s))) ?? sessions[0]!;
  const health = found.get(healthKey(q.market, d));
  const parity = found.get(parityKey(q.market, d));
  let codes: ReasonCode[];
  let parityPending = false;
  if (health === undefined) codes = ["health_missing"];
  else {
    codes = codesOf(health.codes);
    if (parity !== undefined) {
      if (parity.ok !== true) codes.push("parity_mismatch");
    } else {
      const due = localToUtc(addDays(d, 1), PARITY_DUE, staticProfile(q.market).tz!).getTime();
      if (Date.parse(q.now) >= due) codes.push("parity_missing");
      else parityPending = true;
    }
  }
  const state = stateOf(codes);
  return {
    d,
    state,
    reasons: codes.map((c) => REASON_WORDS[c]),
    parityPending,
    lastCompleteD: await lastComplete(db, q.market, d),
  };
}
