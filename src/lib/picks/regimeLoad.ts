// D-1866: the stored market regime for the picks night and My portfolio. Reads `regime_daily` bounded by
// date (never a full scan, never OFFSET). The newest version of a day wins. Missing data is a null, never
// an error to the caller's flow.
import type { Client } from "@libsql/client";
import { addDays } from "@/lib/data/calendar";
import type { RegimeRow } from "./momentumScale";

/** Calendar days back from D within which a stored regime row still counts as "the latest row" (a long weekend or two). */
const STALE_DAYS = 10; // threshold-ok: D-1866 a row older than ten calendar days is treated as missing

/** The regime label known at night D: the row for D, or the latest row before it; null when none is recent. */
export async function loadRegimeLabel(
  db: Client,
  market: string,
  d: string,
): Promise<string | null> {
  const rs = await db.execute({
    sql: `SELECT state FROM regime_daily WHERE market = ? AND d <= ? AND d >= ?
          ORDER BY d DESC, version DESC LIMIT 1`,
    args: [market, d, addDays(d, -STALE_DAYS)],
  });
  const row = rs.rows[0];
  return row === undefined ? null : String(row.state);
}

/** The regime rows dated from `fromD` to `toD` (one per day, newest version), oldest first (one bounded query). */
export async function loadRegimeRows(
  db: Client,
  market: string,
  fromD: string,
  toD: string,
): Promise<RegimeRow[]> {
  const rs = await db.execute({
    sql: `SELECT d, state, version FROM regime_daily WHERE market = ? AND d >= ? AND d <= ?
          ORDER BY d, version`,
    args: [market, fromD, toD],
  });
  const byDay = new Map<string, string>();
  for (const r of rs.rows) byDay.set(String(r.d), String(r.state)); // the later version overwrites
  return [...byDay.entries()].map(([d, state]) => ({ d, state }));
}
