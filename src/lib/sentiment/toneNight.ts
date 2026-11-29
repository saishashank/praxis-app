// D-1872: the nightly tone shadow. For session D it reads D's window of announcements (one bounded query by
// published_at range and market, price-sensitive only), scores the U1/U2 active codes and stores the night ONCE as one
// run_record row (job `tone-shadow`, key `tone-shadow:<market>:<D>`, no migration). Nothing live reads it.
import type { Client } from "@libsql/client";
import { decisionCutoffUtc } from "@/lib/agents/decisionView";
import type { AgentParams } from "@/lib/agents/params";
import { previousTradingDay, type CalendarRow } from "@/lib/data/calendar";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { TONE_MIN_POSITIVE, TONE_VERSION, companyTones, type ToneAnnouncement } from "./tone";

type Db = Pick<Client, "execute">;

export const TONE_SHADOW_JOB = "tone-shadow";
export const toneKey = (market: string, d: string): string => `${TONE_SHADOW_JOB}:${market}:${d}`;

export type StoredTone = {
  readonly version: string;
  readonly d: string;
  readonly prevD: string;
  readonly positive: readonly string[];
  readonly negative: readonly string[];
  /** Price-sensitive announcements read in the window (U1/U2 active codes). */
  readonly announcements: number;
  /** U1/U2 active codes of D (the trial's random pool); kept only when the night has enough positive codes. */
  readonly pool: readonly string[];
};

export type ToneNight = {
  readonly positive: number;
  readonly negative: number;
  /** 1 when tonight's row is new, 0 on a rerun (the first row is kept). */
  readonly written: number;
};

export async function runToneShadow(
  db: Db,
  o: {
    market: string;
    d: string;
    calendar: readonly CalendarRow[];
    params: Pick<AgentParams, "decisionCutoff">;
    now: string;
  },
): Promise<ToneNight> {
  // rows-ok: at most one stored row per session
  const have = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [toneKey(o.market, o.d)],
  });
  if (have.rows.length > 0) {
    const v = JSON.parse(String(have.rows[0]!.details_json)) as StoredTone;
    return { positive: v.positive.length, negative: v.negative.length, written: 0 };
  }
  const prevD = previousTradingDay(o.d, o.calendar);
  const prevCutoff = decisionCutoffUtc(prevD, o.params.decisionCutoff);
  const cutoff = decisionCutoffUtc(o.d, o.params.decisionCutoff);
  const uni = await db.execute({
    sql: `SELECT code FROM universe_snapshot
          WHERE market = ? AND d = ? AND status = 'active' AND halted = 0 AND tier IN ('U1','U2')
          ORDER BY code`,
    args: [o.market, o.d],
  });
  const pool = uni.rows.map((r) => String(r.code));
  const active = new Set(pool);
  const ann = await db.execute({
    sql: `SELECT code, published_at, type, title FROM announcement
          WHERE market = ? AND price_sensitive = 1 AND published_at > ? AND published_at <= ?
          ORDER BY published_at, id`,
    args: [o.market, prevCutoff, cutoff],
  });
  const announcements: ToneAnnouncement[] = ann.rows
    .filter((r) => active.has(String(r.code)))
    .map((r) => ({
      code: String(r.code),
      publishedAt: String(r.published_at),
      priceSensitive: true,
      type: r.type === null ? null : String(r.type),
      title: String(r.title),
    }));
  const tones = companyTones({ announcements, prevCutoff, cutoff, active });
  const positive = [...tones]
    .filter(([, t]) => t > 0)
    .map(([c]) => c)
    .sort();
  const negative = [...tones]
    .filter(([, t]) => t < 0)
    .map(([c]) => c)
    .sort();
  const details: StoredTone = {
    version: TONE_VERSION,
    d: o.d,
    prevD,
    positive,
    negative,
    announcements: announcements.length,
    pool: positive.length >= TONE_MIN_POSITIVE ? pool : [],
  };
  await recordSuccessOnce(db, {
    job: TONE_SHADOW_JOB,
    market: o.market,
    concurrencyKey: toneKey(o.market, o.d),
    scheduledFor: o.d,
    now: o.now,
    itemsProcessed: positive.length,
    details,
  });
  return { positive: positive.length, negative: negative.length, written: 1 };
}
