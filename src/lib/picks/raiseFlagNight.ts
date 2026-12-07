// D-1890: the nightly capital-raising flag. ONE bounded read of `announcement` for tonight's pick codes over the last
// 5 sessions (published at or before the night's instant), stored ONCE (job `raise-flag`, key `raise-flag:<market>:<d>`,
// no migration): the flagged codes with the kind of raising. Nothing live reads it; nothing is vetoed.
import type { Client } from "@libsql/client";
import { previousTradingDay, type CalendarRow } from "@/lib/data/calendar";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import {
  RAISE_CHUNK,
  RAISE_FLAG_JOB,
  RAISE_MAX_ROWS,
  RAISE_SESSIONS,
  flagRaises,
  type RaiseHit,
} from "./raiseFlag";

export const raiseFlagKey = (market: string, d: string): string =>
  `${RAISE_FLAG_JOB}:${market}:${d}`;

export type StoredRaiseFlag = {
  readonly d: string;
  readonly from: string;
  readonly checked: number;
  readonly flagged: readonly RaiseHit[];
};

export type RaiseFlagNight = {
  readonly checked: number;
  readonly flagged: number;
  readonly written: number;
};

/** The date RAISE_SESSIONS trading sessions before `d` (a weekend or holiday rolls back). */
export function raiseWindowStart(d: string, calendar: readonly CalendarRow[]): string {
  let x = d;
  for (let i = 0; i < RAISE_SESSIONS; i++) x = previousTradingDay(x, calendar);
  return x;
}

export async function runRaiseFlagNight(
  db: Pick<Client, "execute">,
  o: {
    market: string;
    d: string;
    codes: readonly string[];
    calendar: readonly CalendarRow[];
    now: string;
  },
): Promise<RaiseFlagNight> {
  const key = raiseFlagKey(o.market, o.d);
  // rows-ok: at most one stored row per night
  const have = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [key],
  });
  if (have.rows.length > 0) {
    const v = JSON.parse(String(have.rows[0]!.details_json)) as StoredRaiseFlag;
    return { checked: v.checked, flagged: v.flagged.length, written: 0 };
  }
  const codes = [...new Set(o.codes)].sort();
  const from = raiseWindowStart(o.d, o.calendar);
  const rows: { code: string; type: string | null; title: string; publishedAt: string }[] = [];
  for (let i = 0; i < codes.length; i += RAISE_CHUNK) {
    const chunk = codes.slice(i, i + RAISE_CHUNK);
    const rs = await db.execute({
      sql: `SELECT code, type, title, published_at FROM announcement
            WHERE market = ? AND code IN (${chunk.map(() => "?").join(",")})
              AND published_at >= ? AND published_at <= ?
            ORDER BY published_at DESC LIMIT ?`,
      args: [o.market, ...chunk, from, o.now, RAISE_MAX_ROWS],
    });
    for (const r of rs.rows) {
      rows.push({
        code: String(r.code),
        type: r.type === null ? null : String(r.type),
        title: String(r.title),
        publishedAt: String(r.published_at),
      });
    }
  }
  const stored: StoredRaiseFlag = {
    d: o.d,
    from,
    checked: codes.length,
    flagged: flagRaises(rows),
  };
  await recordSuccessOnce(db, {
    job: RAISE_FLAG_JOB,
    market: o.market,
    concurrencyKey: key,
    scheduledFor: o.d,
    now: o.now,
    itemsProcessed: stored.flagged.length,
    details: stored,
  });
  return { checked: codes.length, flagged: stored.flagged.length, written: 1 };
}
