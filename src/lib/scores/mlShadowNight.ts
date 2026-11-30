// D-1868: the nightly shadow step of the machine-learning ranker. It reuses the bars the shortlist already loaded
// (no second price_bar read), trains the live variant on the past, ranks tonight's companies and stores the night
// ONCE as one run_record row (job `ml-shadow`, key `ml-shadow:<market>:<d>`). Nothing live reads it.
import type { Client } from "@libsql/client";
import type { CalendarRow } from "@/lib/data/calendar";
import type { LoadedBars } from "@/lib/picks/shortlistLoad";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { indexBars } from "./mlFeatures";
import { ML_MODEL_VERSION, trainAndRank } from "./mlRanker";
import { mlTrialVerdict, ML_SHADOW_JOB } from "./mlTrial";
import { ML_LIVE } from "./mlVariants";

export type MlShadowNight = {
  readonly variant: string;
  /** Companies ranked tonight (0 when there was too little history). */
  readonly scored: number;
  readonly trainDates: number;
  readonly trainRows: number;
  /** 1 when tonight's row is new, 0 on a rerun (the first row is kept) or with no ranking. */
  readonly written: number;
  /** The forward trial after tonight: "pending 7", "PASS" or "FAIL"; "error" when it could not run. */
  readonly trial: string;
};

type StoredNight = { variant?: string; trainDates?: number; trainRows?: number; codes?: unknown[] };

export async function runMlShadowNight(
  db: Pick<Client, "execute">,
  o: {
    market: string;
    d: string;
    loaded: LoadedBars;
    now: string;
    calendar: readonly CalendarRow[];
  },
): Promise<MlShadowNight> {
  const key = `${ML_SHADOW_JOB}:${o.market}:${o.d}`;
  // rows-ok: at most one stored row per night
  const have = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [key],
  });
  let out: Omit<MlShadowNight, "trial">;
  if (have.rows.length > 0) {
    const v = JSON.parse(String(have.rows[0]!.details_json)) as StoredNight;
    out = {
      variant: v.variant ?? ML_LIVE.id,
      scored: v.codes?.length ?? 0,
      trainDates: v.trainDates ?? 0,
      trainRows: v.trainRows ?? 0,
      written: 0,
    };
  } else {
    const codes = o.loaded.codes.filter((c) => !o.loaded.left.has(c));
    const r = trainAndRank({
      variant: ML_LIVE,
      d: o.d,
      codes,
      index: indexBars(o.loaded.bars),
      calendar: o.calendar,
    });
    if (r === null) {
      out = { variant: ML_LIVE.id, scored: 0, trainDates: 0, trainRows: 0, written: 0 };
    } else {
      const sorted = [...r.ranking.ranks.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
      await recordSuccessOnce(db, {
        job: ML_SHADOW_JOB,
        market: o.market,
        concurrencyKey: key,
        scheduledFor: o.d,
        now: o.now,
        itemsProcessed: sorted.length,
        details: {
          version: ML_MODEL_VERSION,
          variant: r.ranking.variant,
          trainDates: r.ranking.trainDates,
          trainRows: r.ranking.trainRows,
          codes: sorted.map((x) => x[0]),
          ranks: sorted.map((x) => x[1]),
        },
      });
      out = {
        variant: r.ranking.variant,
        scored: sorted.length,
        trainDates: r.ranking.trainDates,
        trainRows: r.ranking.trainRows,
        written: 1,
      };
    }
  }
  let trial = "error";
  try {
    const t = await mlTrialVerdict(db, {
      market: o.market,
      asOfD: o.d,
      calendar: o.calendar,
      now: o.now,
    });
    trial = t.state === "decided" ? t.verdict : `pending ${t.nights}`;
  } catch {
    trial = "error";
  }
  return { ...out, trial };
}
