// D-1891: the nightly market-level short interest shadow. ONE bounded read joins the latest short_interest observation
// published at or before the night's instant with the night's U1 universe (median and market-cap weighted mean
// short_ppm, plus its z-score against this job's earlier rows, one bounded query), and ONE more reads the short
// interest and size of tonight's pick codes for days to cover (an ESTIMATE: shares_est = mcap_est / close). Stored ONCE
// (job `short-market`, key `short-market:<market>:<d>`, no migration). Nothing live reads it.
import type { Client } from "@libsql/client";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { addDays } from "@/lib/data/calendar";
import type { NightPick } from "./nightPicks";
import type { LoadedBars } from "./shortlistLoad";
import {
  ADV_SESSIONS,
  SHORT_MARKET_JOB,
  SHORT_MAX_ROWS,
  Z_OBSERVATIONS,
  daysToCover,
  medianOf,
  weightedMeanPpm,
  zScore,
  type ShortObs,
} from "./shortMarket";

const CHUNK = 200; // threshold-ok: D-1891 company codes per IN list
const LOOKBACK_DAYS = 14; // threshold-ok: D-1891 calendar days searched for the latest short observation (data is published T+4 sessions)
const PRIOR_ROWS = 25; // threshold-ok: D-1891 earlier rows of this job read for the z-score

export const shortMarketKey = (market: string, d: string): string =>
  `${SHORT_MARKET_JOB}:${market}:${d}`;

export type StoredShortMarket = {
  readonly d: string;
  /** The as_of date of the observation used; null when none was published by the night. */
  readonly asOf: string | null;
  readonly n: number;
  readonly medianPpm: number | null;
  readonly weightedMeanPpm: number | null;
  /** z-score of the median against this job's earlier rows (null with fewer than 5 observations). */
  readonly zMedian: number | null;
  readonly daysToCover: readonly {
    code: string;
    shortPpm: number;
    daysToCover: number | null;
    estimate: true;
  }[];
};

export type ShortMarketNight = {
  readonly asOf: string | null;
  readonly medianPpm: number | null;
  readonly zMedian: number | null;
  readonly written: number;
};

/** Average daily volume in shares over the last ADV_SESSIONS bars of the night's loaded bars; null when absent. */
function advSharesOf(loaded: LoadedBars | null, code: string): number | null {
  const bars = loaded?.bars.get(code);
  if (bars === undefined || bars.length === 0) return null;
  const last = bars.slice(-ADV_SESSIONS);
  return last.reduce((a, b) => a + b.volume, 0) / last.length;
}

export async function runShortMarketNight(
  db: Pick<Client, "execute">,
  o: {
    market: string;
    d: string;
    picks: readonly NightPick[];
    loaded: LoadedBars | null;
    now: string;
  },
): Promise<ShortMarketNight> {
  const key = shortMarketKey(o.market, o.d);
  // rows-ok: at most one stored row per night
  const have = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [key],
  });
  if (have.rows.length > 0) {
    const v = JSON.parse(String(have.rows[0]!.details_json)) as StoredShortMarket;
    return { asOf: v.asOf, medianPpm: v.medianPpm, zMedian: v.zMedian, written: 0 };
  }
  // the night's U1 universe (primary-key range on universe_snapshot), each code's short interest over the last
  // LOOKBACK_DAYS calendar days published by the night (primary-key seek per code); the latest as_of among them is
  // the observation used. No scan of short_interest: MAX(as_of) over the whole table has no index.
  const rsAll = await db.execute({
    sql: `SELECT s.code AS code, s.short_ppm AS short_ppm, s.as_of AS as_of, u.mcap_est AS mcap_est
          FROM universe_snapshot u
          JOIN short_interest s ON s.market = u.market AND s.code = u.code
            AND s.as_of >= ? AND s.as_of <= ? AND s.published_at <= ?
          WHERE u.market = ? AND u.d = ? AND u.tier = 'U1'
          LIMIT ?`,
    args: [addDays(o.d, -LOOKBACK_DAYS), o.d, o.now, o.market, o.d, SHORT_MAX_ROWS],
  });
  const latest = rsAll.rows.reduce<string | null>((m, r) => {
    const a = String(r.as_of);
    return m === null || a > m ? a : m;
  }, null);
  const rs = { rows: rsAll.rows.filter((r) => String(r.as_of) === latest) };
  const asOf = rs.rows.length === 0 ? null : String(rs.rows[0]!.as_of);
  const obs: ShortObs[] = rs.rows.map((r) => ({
    code: String(r.code),
    shortPpm: Number(r.short_ppm),
    mcapEst: r.mcap_est === null ? null : Number(r.mcap_est),
  }));
  const medianPpm = medianOf(obs.map((x) => x.shortPpm));
  let z: number | null = null;
  if (medianPpm !== null) {
    const hist = await db.execute({
      sql: `SELECT details_json FROM run_record
            WHERE job = ? AND market = ? AND status = 'success' AND scheduled_for < ?
            ORDER BY scheduled_for DESC LIMIT ?`,
      args: [SHORT_MARKET_JOB, o.market, o.d, PRIOR_ROWS],
    });
    const prior = hist.rows
      .map((r) => (JSON.parse(String(r.details_json)) as StoredShortMarket).medianPpm)
      .filter((x): x is number => x !== null)
      .slice(0, Z_OBSERVATIONS - 1);
    z = zScore(medianPpm, prior);
  }
  // days to cover for tonight's pick codes
  const codes = [...new Set(o.picks.map((p) => p.code))].sort();
  const refOf = new Map(o.picks.map((p) => [p.code, Number(p.referenceMicro) / 1_000_000])); // threshold-ok: D-1891 micro to AUD; money-float-ok: close in AUD for a share-count estimate
  const dtc: StoredShortMarket["daysToCover"][number][] = [];
  if (asOf !== null) {
    for (let i = 0; i < codes.length; i += CHUNK) {
      const chunk = codes.slice(i, i + CHUNK);
      const r2 = await db.execute({
        sql: `SELECT s.code AS code, s.short_ppm AS short_ppm, u.mcap_est AS mcap_est
              FROM short_interest s
              LEFT JOIN universe_snapshot u ON u.market = s.market AND u.d = ? AND u.code = s.code
              WHERE s.market = ? AND s.as_of = ? AND s.published_at <= ?
                AND s.code IN (${chunk.map(() => "?").join(",")})
              LIMIT ?`,
        args: [o.d, o.market, asOf, o.now, ...chunk, CHUNK],
      });
      for (const r of r2.rows) {
        const code = String(r.code);
        const shortPpm = Number(r.short_ppm);
        dtc.push({
          code,
          shortPpm,
          daysToCover: daysToCover({
            shortPpm,
            mcapEst: r.mcap_est === null ? null : Number(r.mcap_est),
            closeAud: refOf.get(code) ?? null,
            advShares: advSharesOf(o.loaded, code),
          }),
          estimate: true,
        });
      }
    }
  }
  const stored: StoredShortMarket = {
    d: o.d,
    asOf,
    n: obs.length,
    medianPpm,
    weightedMeanPpm: weightedMeanPpm(obs),
    zMedian: z,
    daysToCover: dtc.sort((a, b) => a.code.localeCompare(b.code)),
  };
  await recordSuccessOnce(db, {
    job: SHORT_MARKET_JOB,
    market: o.market,
    concurrencyKey: key,
    scheduledFor: o.d,
    now: o.now,
    itemsProcessed: obs.length,
    details: stored,
  });
  return { asOf, medianPpm, zMedian: z, written: 1 };
}
