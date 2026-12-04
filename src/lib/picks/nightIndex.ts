// D-1877 / D-1882: the ONE small index_bar read the night adds for its two shadow steps (SL.res needs the ASX 200
// closes over the regression window, the overnight gate the last two S&P 500 closes before D). One statement,
// bounded by market, code, date range and LIMIT, no OFFSET; GSPC only strictly before D (the D-1 rule, D-290).
import type { Client } from "@libsql/client";
import { addDays } from "@/lib/data/calendar";
import { benchmarkIndexOf, staticProfile } from "@/lib/market/staticProfile.mjs";
import type { UsBar } from "./overnightGate";

const ASX_DAYS = 400; // threshold-ok: D-1877 calendar days of ASX 200 closes (252 sessions plus holidays and a margin)
const US_DAYS = 10; // threshold-ok: D-1882 calendar days of S&P 500 closes (the last two sessions, over a long weekend)
const MAX_ROWS = 600; // threshold-ok: rows one night's index read may return

export type NightIndexBars = { readonly asx: readonly UsBar[]; readonly gspc: readonly UsBar[] };

export async function loadNightIndexBars(
  db: Pick<Client, "execute">,
  q: { market: string; d: string },
): Promise<NightIndexBars> {
  const asxCode = benchmarkIndexOf(q.market);
  const usCode = staticProfile(q.market).regimeIndex;
  const code = typeof usCode === "string" ? usCode : "-";
  const r = await db.execute({
    sql: `SELECT index_code, d, c_micro FROM index_bar
          WHERE market = ?
            AND ((index_code = ? AND d >= ? AND d <= ?) OR (index_code = ? AND d >= ? AND d < ?))
          ORDER BY index_code, d LIMIT ?`,
    args: [
      q.market,
      asxCode,
      addDays(q.d, -ASX_DAYS),
      q.d,
      code,
      addDays(q.d, -US_DAYS),
      q.d,
      MAX_ROWS,
    ],
  });
  const asx: UsBar[] = [];
  const gspc: UsBar[] = [];
  for (const x of r.rows) {
    const bar = { d: String(x.d), closeMicro: BigInt(String(x.c_micro)) };
    (String(x.index_code) === asxCode ? asx : gspc).push(bar);
  }
  return { asx, gspc };
}
