// D-1878 / D-1879: the OFFLINE loader of the extra inputs ML5, ML6 and the calendar premium report need (index
// closes, dividend ex-dates, `results` event day 0s, industries). Used only by an offline research run, NEVER by the
// nightly path (the nightly ML1 shadow reads nothing more). Every statement is bounded by market, date range and LIMIT;
// long reads page by a KEY (date, or code and date), never OFFSET; code lists are chunked at 200.
//
// Dividend history: `vendor_action` (kind 'dividend', one row per code and ex-date; the nightly Yahoo step writes it, see
// vendorActions.mjs). Its depth is whatever was fetched since go-live (or backfilled): the divMonth flag needs ex-dates
// 350 to 395 days before a window, so it is 0 for every code until about 13 months of history exist.
import type { Client } from "@libsql/client";
import { addDays } from "@/lib/data/calendar";
import { benchmarkIndexOf } from "@/lib/market/staticProfile.mjs";
import { buildHistory, YEAR_TO, type CalendarHistory } from "./calendarFlags";
import type { ExtraInputs } from "./mlFeaturesExt";

const IN_CHUNK = 200; // threshold-ok: D-1879 codes per IN list (Turso free plan rule)
const PAGE = 2000; // threshold-ok: D-1879 rows per bounded read
const MARGIN = 10; // threshold-ok: D-1879 extra calendar days before the first night (a lag is counted to the window start)

type Db = Pick<Client, "execute">;

const chunks = <T>(xs: readonly T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};
const marks = (n: number): string => new Array<string>(n).fill("?").join(",");

/** ASX 200 closes with d in [from, to], paged by date. */
export async function loadIndexCloses(
  db: Db,
  q: { market: string; from: string; to: string },
): Promise<Map<string, number>> {
  const code = benchmarkIndexOf(q.market);
  const out = new Map<string, number>();
  let after = "";
  for (;;) {
    // rows-ok: one key-paged slice of the index series; at most PAGE rows per read
    const r = await db.execute({
      sql: `SELECT d, c_micro FROM index_bar WHERE market = ? AND index_code = ? AND d >= ? AND d <= ? AND d > ?
            ORDER BY d LIMIT ?`,
      args: [q.market, code, q.from, q.to, after, PAGE],
    });
    for (const x of r.rows) out.set(String(x.d), Number(x.c_micro) / 1_000_000); // money-float-ok: index level ratio, never a price
    if (r.rows.length < PAGE) break;
    after = String(r.rows[r.rows.length - 1]!.d);
  }
  return out;
}

/** Dividend ex-dates and `results` day 0s of `codes`, known up to `to`, from `from` minus the longest lag. */
export async function loadCalendarHistory(
  db: Db,
  q: { market: string; codes: readonly string[]; from: string; to: string },
): Promise<CalendarHistory> {
  const lo = addDays(q.from, -(YEAR_TO + MARGIN));
  const div = new Map<string, string[]>();
  const results = new Map<string, string[]>();
  const push = (m: Map<string, string[]>, code: string, d: string): void => {
    const list = m.get(code) ?? [];
    list.push(d);
    m.set(code, list);
  };
  for (const part of chunks([...new Set(q.codes)].sort(), IN_CHUNK)) {
    let after = "";
    for (;;) {
      // rows-ok: one key-paged slice of dividend ex-dates for one chunk of codes; at most PAGE rows
      const r = await db.execute({
        sql: `SELECT code, ex_date FROM vendor_action
              WHERE market = ? AND kind = 'dividend' AND ex_date >= ? AND ex_date <= ? AND code IN (${marks(part.length)})
                AND (code || '|' || ex_date) > ?
              ORDER BY code, ex_date LIMIT ?`,
        args: [q.market, lo, q.to, ...part, after, PAGE],
      });
      for (const x of r.rows) push(div, String(x.code), String(x.ex_date));
      if (r.rows.length < PAGE) break;
      const last = r.rows[r.rows.length - 1]!;
      after = `${String(last.code)}|${String(last.ex_date)}`;
    }
    after = "";
    for (;;) {
      // rows-ok: one key-paged slice of results day 0s for one chunk of codes; at most PAGE rows
      const r = await db.execute({
        sql: `SELECT code, day0_d FROM event
              WHERE market = ? AND category = 'results' AND day0_d >= ? AND day0_d <= ? AND code IN (${marks(part.length)})
                AND (code || '|' || day0_d) > ?
              ORDER BY code, day0_d LIMIT ?`,
        args: [q.market, lo, q.to, ...part, after, PAGE],
      });
      for (const x of r.rows) push(results, String(x.code), String(x.day0_d));
      if (r.rows.length < PAGE) break;
      const last = r.rows[r.rows.length - 1]!;
      after = `${String(last.code)}|${String(last.day0_d)}`;
    }
  }
  return buildHistory({ div, results });
}

/** Industry per code (instrument.industry), for the ML6 grouping. */
export async function loadIndustries(
  db: Db,
  q: { market: string; codes: readonly string[] },
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const part of chunks([...new Set(q.codes)].sort(), IN_CHUNK)) {
    // rows-ok: one row per code of the chunk (at most IN_CHUNK)
    const r = await db.execute({
      sql: `SELECT code, industry FROM instrument
            WHERE market = ? AND industry IS NOT NULL AND code IN (${marks(part.length)}) LIMIT ?`,
      args: [q.market, ...part, IN_CHUNK],
    });
    for (const x of r.rows) out.set(String(x.code), String(x.industry));
  }
  return out;
}

/** Everything ML5 and ML6 need for nights in [from, to]; the index reaches 400 days back for the regression window. */
export async function loadExtraInputs(
  db: Db,
  q: { market: string; codes: readonly string[]; from: string; to: string },
): Promise<ExtraInputs> {
  const [indexCloses, history, industry] = await Promise.all([
    loadIndexCloses(db, { market: q.market, from: addDays(q.from, -400), to: q.to }), // threshold-ok: D-1877 regression window plus margin
    loadCalendarHistory(db, q),
    loadIndustries(db, q),
  ]);
  return { indexCloses, history, industry };
}
