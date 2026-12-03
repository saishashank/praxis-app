// D-1877: the nightly SL.res shadow. After the shortlist it ranks the SAME loaded bars by residual momentum (the ASX 200
// closes come from the night's one small index read, ./nightIndex.ts) and stores the night ONCE as one run_record row
// (job `sl-res-shadow`, key `sl-res-shadow:<market>:<d>`, no migration): the top TAKE_PER_DAY SL.res codes, the SL.v1
// top codes of the same bars (the trial's report-only comparison) and the U1/U2 pool (the trial's random pool).
// Nothing live reads it. The forward trial (./slResTrial.ts) runs after it, its failure never touches the row.
import type { Client } from "@libsql/client";
import type { CalendarRow } from "@/lib/data/calendar";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import type { NightIndexBars } from "./nightIndex";
import {
  RES_MIN_PAIRS,
  SL_RES_SHADOW_JOB,
  indexCloseMap,
  residualMeasureOf,
  type StoredSlRes,
} from "./residualMomentum";
import { shortlistReplayKit, shortlistResidualKit, TAKE_PER_DAY } from "./shortlist";
import { prepareCodes, type LoadedBars } from "./shortlistLoad";
import { EARLY_PASS_TEXT, sequentialVerdict } from "@/lib/scores/sequential";
import { slResTrialVerdict } from "./slResTrial";
import type { Tier } from "./types";

export { SL_RES_SHADOW_JOB, type StoredSlRes };
export const SL_RES_VERSION = "SL.res.v1";
export const slResKey = (market: string, d: string): string =>
  `${SL_RES_SHADOW_JOB}:${market}:${d}`;

export type SlResNight = {
  /** SL.res codes chosen tonight (0 when none passes, or the ASX 200 history is too short). */
  readonly selected: number;
  /** 1 when tonight's row is new, 0 on a rerun (the first row is kept) or when nothing was ranked. */
  readonly written: number;
  /** The forward trial after tonight: "pending 7", "PASS" or "FAIL"; "error" when it could not run. */
  readonly trial: string;
};

export async function runSlResShadow(
  db: Pick<Client, "execute">,
  o: {
    market: string;
    d: string;
    loaded: LoadedBars;
    index: NightIndexBars;
    now: string;
    calendar: readonly CalendarRow[];
  },
): Promise<SlResNight> {
  const key = slResKey(o.market, o.d);
  // rows-ok: at most one stored row per night
  const have = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [key],
  });
  let selected = 0;
  let written = 0;
  if (have.rows.length > 0) {
    selected = (JSON.parse(String(have.rows[0]!.details_json)) as StoredSlRes).codes.length;
  } else if (o.index.asx.length >= RES_MIN_PAIRS) {
    const tierOf = new Map<string, Tier>(o.loaded.tierOf ?? []);
    const codes = o.loaded.codes.filter((c) => !o.loaded.left.has(c));
    const { input } = prepareCodes({
      codes,
      bars: o.loaded.bars,
      tierOf: new Map(codes.map((c) => [c, tierOf.get(c) ?? "U2"])),
    });
    const res = shortlistResidualKit(input).select(
      o.d,
      TAKE_PER_DAY,
      residualMeasureOf(indexCloseMap(o.index.asx)),
    );
    const v1 = shortlistReplayKit(input).select(o.d, TAKE_PER_DAY);
    const stored: StoredSlRes = {
      version: SL_RES_VERSION,
      d: o.d,
      codes: res.map((x) => x.code),
      v1: v1.map((x) => x.s.code),
      pool: input.filter((c) => c.bars.some((b) => b.d === o.d)).map((c) => c.code),
    };
    await recordSuccessOnce(db, {
      job: SL_RES_SHADOW_JOB,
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
  let trial = "error";
  try {
    const t = await slResTrialVerdict(
      db,
      {
        market: o.market,
        asOfD: o.d,
        calendar: o.calendar,
        now: o.now,
      },
      // D-1881: the sequential boundary; futility ends the trial early, an upper crossing is only noted
      { sequential: (x) => sequentialVerdict(x).text },
    );
    trial =
      t.result.state === "decided"
        ? `${t.result.verdict}${"reason" in t.result ? " (futile)" : ""}`
        : `pending ${t.result.nights}`;
    if (t.sequential?.startsWith(EARLY_PASS_TEXT) === true) trial += `, ${EARLY_PASS_TEXT}`;
  } catch {
    trial = "error";
  }
  return { selected, written, trial };
}
