// D-1869: stores the pre-open shadow candidates of session S ONCE as one run_record row (job `preopen-shadow`,
// key `preopen-shadow:<market>:<S>`, no migration). The row records how the feed looked, so an empty session is
// never mistaken for a missing feed: `candidates` (at least one), `none` (announcements arrived in the window,
// none qualified) or `no_feed` (no announcement of any kind was published in the window: the ingest did not
// deliver). Nothing live reads it: no pick, order, alert, email or My portfolio.
import type { Client } from "@libsql/client";
import { decisionCutoffUtc } from "@/lib/agents/decisionView";
import type { AgentParams } from "@/lib/agents/params";
import { previousTradingDay, type CalendarRow } from "@/lib/data/calendar";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import {
  PREOPEN_SHADOW_VERSION,
  selectShadowCandidates,
  type ShadowAnnouncement,
  type ShadowCandidate,
} from "./select";

type Db = Pick<Client, "execute">;

export const PREOPEN_SHADOW_JOB = "preopen-shadow";
export type ShadowStatus = "candidates" | "none" | "no_feed";

export type StoredShadow = {
  readonly version: string;
  readonly d: string;
  readonly prevD: string;
  readonly status: ShadowStatus;
  readonly candidates: readonly ShadowCandidate[];
  /** Announcement count over the candidates. */
  readonly announcements: number;
  /** The U1/U2 active, not halted codes of D (the trial's random pool); only kept when there are candidates. */
  readonly pool: readonly string[];
};

export const shadowKey = (market: string, d: string): string =>
  `${PREOPEN_SHADOW_JOB}:${market}:${d}`;

/** Selects and stores the candidates of session `d`; a rerun keeps the first row. Returns the stored status. */
export async function runPreopenShadow(
  db: Db,
  o: {
    market: string;
    d: string;
    calendar: readonly CalendarRow[];
    params: Pick<AgentParams, "decisionCutoff">;
    /** 09:55 of `d` as ISO UTC text (the bound the re-check uses). */
    asOf: string;
    now: string;
  },
): Promise<ShadowStatus> {
  // rows-ok: at most one stored row per session
  const have = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [shadowKey(o.market, o.d)],
  });
  if (have.rows.length > 0) {
    return (JSON.parse(String(have.rows[0]!.details_json)) as StoredShadow).status;
  }
  const prevD = previousTradingDay(o.d, o.calendar);
  const cutoff = decisionCutoffUtc(prevD, o.params.decisionCutoff);
  const feed = await db.execute({
    sql: "SELECT 1 FROM announcement WHERE market = ? AND published_at > ? AND published_at <= ? LIMIT 1",
    args: [o.market, cutoff, o.asOf],
  });
  let status: ShadowStatus = "no_feed";
  let candidates: ShadowCandidate[] = [];
  let pool: string[] = [];
  if (feed.rows.length > 0) {
    const uni = await db.execute({
      sql: `SELECT code, tier FROM universe_snapshot
            WHERE market = ? AND d = ? AND status = 'active' AND halted = 0 AND tier IN ('U1','U2')
            ORDER BY code`,
      args: [o.market, prevD],
    });
    const universe = uni.rows.map((r) => ({ code: String(r.code), tier: String(r.tier) }));
    const ann = await db.execute({
      sql: `SELECT id, code, published_at, type, title FROM announcement
            WHERE market = ? AND price_sensitive = 1 AND published_at > ? AND published_at <= ?
            ORDER BY published_at, id`,
      args: [o.market, cutoff, o.asOf],
    });
    const announcements: ShadowAnnouncement[] = ann.rows.map((r) => ({
      id: Number(r.id),
      code: String(r.code),
      publishedAt: String(r.published_at),
      priceSensitive: true,
      type: r.type === null ? null : String(r.type),
      title: String(r.title),
    }));
    candidates = selectShadowCandidates({ universe, announcements, cutoff, asOf: o.asOf });
    status = candidates.length > 0 ? "candidates" : "none";
    if (candidates.length > 0) pool = universe.map((u) => u.code);
  }
  const details: StoredShadow = {
    version: PREOPEN_SHADOW_VERSION,
    d: o.d,
    prevD,
    status,
    candidates,
    announcements: candidates.reduce((n, c) => n + c.annIds.length, 0),
    pool,
  };
  await recordSuccessOnce(db, {
    job: PREOPEN_SHADOW_JOB,
    market: o.market,
    concurrencyKey: shadowKey(o.market, o.d),
    scheduledFor: o.d,
    now: o.now,
    itemsProcessed: candidates.length,
    details,
  });
  return status;
}
