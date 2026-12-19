// D-1908: the nightly SL.52h shadow. After the shortlist it ranks the SAME loaded bars with SL.v1's universe, trend
// filters, stop and top-fifth cut (by the 63-session rise) but orders the survivors by Cortex measure A-D1-02, the
// 52-week-high proximity, instead of rise / volatility. The night is stored ONCE as one run_record row (job
// `sl52h-shadow`, key `sl52h-shadow:<market>:<d>`, no migration): the top TAKE_PER_DAY SL.52h codes, the SL.v1 top codes
// of the same bars and the pool. Nothing live reads it. The forward trial (./sl52hTrial.ts) runs after it; its failure
// never touches the row.
import type { Client } from "@libsql/client";
import type { CalendarRow } from "@/lib/data/calendar";
import { highProximityOf } from "@/lib/cortex/angles/d1";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import {
  shortlistReplayKit,
  shortlistResidualKit,
  TAKE_PER_DAY,
  type DayBar,
  type ResidualMeasure,
} from "./shortlist";
import { prepareCodes, type LoadedBars } from "./shortlistLoad";
import {
  SL_52H_SHADOW_JOB,
  SL_52H_VERSION,
  sl52hKey,
  sl52hTrialVerdict,
  type StoredSl52h,
} from "./sl52hTrial";
import type { Tier } from "./types";

export { SL_52H_SHADOW_JOB, SL_52H_VERSION, sl52hKey, type StoredSl52h };

const RISE_N = 63; // threshold-ok: D-920 SL.v1's rise window, the filter and cut stay identical
const LOOKBACK = 250; // threshold-ok: A-D1-02 registered default lookback
const PPM = 1_000_000; // threshold-ok: parts per million

/**
 * SL.v1's own 63-session rise (the same arithmetic as shortlist.ts: close / close 63 sessions back - 1 on float closes)
 * and A-D1-02's proximity as the rank score. A code too young for the 250-session window ranks last (score 0) but keeps
 * its place in the filter and the cut, so the filter is exactly SL.v1's.
 */
export function measure52h(
  _code: string,
  bars: readonly DayBar[],
  i: number,
): ResidualMeasure | null {
  if (i < RISE_N) return null;
  const now = Number(bars[i]!.closeMicro) / PPM; // money-float-ok: ordering only
  const then = Number(bars[i - RISE_N]!.closeMicro) / PPM; // money-float-ok: ordering only
  if (!(then > 0)) return null;
  const tail = bars.slice(Math.max(0, i + 1 - LOOKBACK), i + 1).map((b) => b.closeMicro);
  return { rise: now / then - 1, score: highProximityOf(tail, LOOKBACK, 0) ?? 0 };
}

export type Sl52hNight = {
  /** SL.52h codes chosen tonight (0 when none passes). */
  readonly selected: number;
  /** 1 when tonight's row is new, 0 on a rerun (the first row is kept) or when nothing was ranked. */
  readonly written: number;
  /** The forward trial after tonight: "pending 7", "PASS" or "HARM"; "error" when it could not run. */
  readonly trial: string;
};

export async function runSl52hShadow(
  db: Pick<Client, "execute">,
  o: {
    market: string;
    d: string;
    loaded: LoadedBars;
    now: string;
    calendar: readonly CalendarRow[];
  },
): Promise<Sl52hNight> {
  const key = sl52hKey(o.market, o.d);
  // rows-ok: at most one stored row per night
  const have = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [key],
  });
  let selected = 0;
  let written = 0;
  if (have.rows.length > 0) {
    selected = (JSON.parse(String(have.rows[0]!.details_json)) as StoredSl52h).codes.length;
  } else {
    const tierOf = new Map<string, Tier>(o.loaded.tierOf ?? []);
    const codes = o.loaded.codes.filter((c) => !o.loaded.left.has(c));
    const { input } = prepareCodes({
      codes,
      bars: o.loaded.bars,
      tierOf: new Map(codes.map((c) => [c, tierOf.get(c) ?? "U2"])),
    });
    const pool = input.filter((c) => c.bars.some((b) => b.d === o.d)).map((c) => c.code);
    if (pool.length > 0) {
      const top = shortlistResidualKit(input).select(o.d, TAKE_PER_DAY, measure52h);
      const v1 = shortlistReplayKit(input).select(o.d, TAKE_PER_DAY);
      const stored: StoredSl52h = {
        version: SL_52H_VERSION,
        d: o.d,
        codes: top.map((x) => x.code),
        v1: v1.map((x) => x.s.code),
        pool,
      };
      await recordSuccessOnce(db, {
        job: SL_52H_SHADOW_JOB,
        market: o.market,
        concurrencyKey: key,
        scheduledFor: o.d,
        now: o.now,
        itemsProcessed: stored.codes.length,
        details: stored,
      });
      selected = stored.codes.length;
      written = 1;
    }
  }
  let trial = "error";
  try {
    const v = await sl52hTrialVerdict(db, {
      market: o.market,
      asOfD: o.d,
      calendar: o.calendar,
      now: o.now,
    });
    trial = v.state === "decided" ? v.verdict : `pending ${v.blocks}`;
  } catch {
    trial = "error";
  }
  return { selected, written, trial };
}
