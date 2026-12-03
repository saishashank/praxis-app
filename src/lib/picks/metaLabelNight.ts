// D-1880: the nightly take-or-skip shadow. After tonight's picks are written it reads tonight's published picks and the
// closed picks of the last 500 days (three small bounded reads, only when 100 closed picks exist: the regime rows, the
// stored ML1 nights and the stored overnight rows), trains ./metaLabel.ts on picks closed BEFORE tonight and stores ONE
// run_record row (job `meta-label`, key `meta-label:<market>:<d>`, no migration): "waiting: N closed" or p(take) per new
// pick. Nothing live reads it; a failure never stops the night (the caller catches it).
import type { Client } from "@libsql/client";
import { addDays } from "@/lib/data/calendar";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import {
  META_LABEL_JOB,
  META_LABEL_VERSION,
  META_MIN_CLOSED,
  metaLine,
  pToPpm,
  scoreMeta,
  type ClosedMetaPick,
  type MetaPick,
} from "./metaLabel";
import { regimeAsOf, type RegimeRow } from "./momentumScale";

type Db = Pick<Client, "execute">;

const WINDOW_DAYS = 500; // threshold-ok: D-1880 calendar days of closed picks read
const MAX_CLOSED = 1500; // threshold-ok: D-1880 rows one night's closed-pick read may return
const MAX_TONIGHT = 100; // threshold-ok: D-1880 rows of tonight's picks
const MAX_REGIME = 1500; // threshold-ok: D-1880 regime rows (500 days, a few versions each)
const MAX_NIGHTS = 500; // threshold-ok: D-1880 stored shadow nights read
const ML_SHADOW = "ml-shadow"; // threshold-ok: D-1868 job name of the ML1 shadow rows
const OVERNIGHT = "overnight-gate"; // threshold-ok: D-1882 job name of the overnight rows

export const metaLabelKey = (market: string, d: string): string =>
  `${META_LABEL_JOB}:${market}:${d}`;

export type StoredMetaLabel = {
  readonly version: string;
  readonly d: string;
  readonly status: "waiting" | "scored";
  readonly closed: number;
  readonly picks: readonly {
    readonly profile: string;
    readonly rank: number;
    readonly code: string;
    /** p(take) in parts per million; null while waiting. */
    readonly pPpm: number | null;
  }[];
};

export type MetaLabelNight = {
  /** "waiting: 37 closed", "scored: 12 picks, 120 closed" or "no picks". */
  readonly line: string;
  readonly picks: number;
  /** 1 when tonight's row is new, 0 on a rerun (the first row is kept) or with no picks. */
  readonly written: number;
};

type Row = Record<string, unknown>;
const big = (v: unknown): bigint => BigInt(String(v));

const baseOf = (r: Row, regime: string | null): MetaPick => ({
  d: String(r.d),
  profile: String(r.profile),
  rank: Number(r.rank), // money-float-ok: SQL integer column
  code: String(r.code),
  family: String(r.family),
  ruleVersion: String(r.rule_version),
  referenceMicro: big(r.reference_micro),
  stopMicro: big(r.stop_micro),
  aimMicro: big(r.aim_micro),
  nSimilar: Number(r.n_similar), // money-float-ok: SQL integer column
  regime,
  relReturn5: null, // not stored per pick: missing, never recomputed from later data
  turnover: null,
  ml1: null,
  usMovePpm: null,
});

const PICK_COLS = `p.d, p.profile, p.rank, p.code, p.family, p.rule_version, p.reference_micro, p.stop_micro,
  p.aim_micro, p.n_similar`;

/** One stored shadow row per night, parsed; unreadable rows are skipped. */
async function storedNights(
  db: Db,
  job: string,
  q: { market: string; fromD: string; d: string },
): Promise<Map<string, Row>> {
  const r = await db.execute({
    sql: `SELECT scheduled_for, details_json FROM run_record
          WHERE job = ? AND market = ? AND status = 'success' AND scheduled_for >= ? AND scheduled_for <= ?
          ORDER BY scheduled_for LIMIT ?`,
    args: [job, q.market, q.fromD, q.d, MAX_NIGHTS],
  });
  const out = new Map<string, Row>();
  for (const x of r.rows) {
    try {
      out.set(String(x.scheduled_for), JSON.parse(String(x.details_json)) as Row);
    } catch {
      continue;
    }
  }
  return out;
}

export async function runMetaLabelNight(
  db: Db,
  o: { market: string; d: string; now: string },
): Promise<MetaLabelNight> {
  const key = metaLabelKey(o.market, o.d);
  // rows-ok: at most one stored row per night
  const have = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [key],
  });
  if (have.rows.length > 0) {
    const v = JSON.parse(String(have.rows[0]!.details_json)) as StoredMetaLabel;
    return {
      line:
        v.status === "waiting"
          ? `waiting: ${v.closed} closed`
          : `scored: ${v.picks.length} picks, ${v.closed} closed`,
      picks: v.picks.length,
      written: 0,
    };
  }
  const fromD = addDays(o.d, -WINDOW_DAYS);
  const tonight = await db.execute({
    sql: `SELECT ${PICK_COLS} FROM pick p WHERE p.market = ? AND p.d = ? ORDER BY p.profile, p.rank LIMIT ?`,
    args: [o.market, o.d, MAX_TONIGHT],
  });
  if (tonight.rows.length === 0) return { line: "no picks", picks: 0, written: 0 };
  const closedRows = await db.execute({
    sql: `SELECT ${PICK_COLS}, o.exit_d, o.net_micro
          FROM pick_outcome o JOIN pick p
            ON p.market = o.market AND p.d = o.d AND p.profile = o.profile AND p.rank = o.rank
          WHERE o.market = ? AND o.kind = 'pick' AND o.state = 'closed' AND o.exit_d < ?
            AND o.d >= ? AND o.d < ?
          ORDER BY o.exit_d DESC LIMIT ?`,
    args: [o.market, o.d, fromD, o.d, MAX_CLOSED],
  });
  let regimes: RegimeRow[] = [];
  let ml: Map<string, Row> = new Map();
  let us: Map<string, Row> = new Map();
  if (closedRows.rows.length >= META_MIN_CLOSED) {
    const rr = await db.execute({
      sql: `SELECT d, state, version FROM regime_daily WHERE market = ? AND d >= ? AND d <= ?
            ORDER BY d, version LIMIT ?`,
      args: [o.market, fromD, o.d, MAX_REGIME],
    });
    const byDay = new Map<string, string>();
    for (const x of rr.rows) byDay.set(String(x.d), String(x.state)); // the later version overwrites
    regimes = [...byDay.entries()].map(([d, state]) => ({ d, state }));
    ml = await storedNights(db, ML_SHADOW, { market: o.market, fromD, d: o.d });
    us = await storedNights(db, OVERNIGHT, { market: o.market, fromD, d: o.d });
  }
  const enrich = (r: Row): MetaPick => {
    const p = baseOf(r, regimeAsOf(regimes, String(r.d)));
    const night = ml.get(p.d) as { codes?: string[]; ranks?: number[] } | undefined;
    const at = night?.codes?.indexOf(p.code) ?? -1;
    const move = us.get(p.d) as { movePpm?: number } | undefined;
    return {
      ...p,
      ml1: at >= 0 ? (night!.ranks?.[at] ?? null) : null,
      usMovePpm: typeof move?.movePpm === "number" ? move.movePpm : null,
    };
  };
  const closed: ClosedMetaPick[] = closedRows.rows.map((r) => ({
    ...enrich(r),
    exitD: String(r.exit_d),
    netMicro: big(r.net_micro),
  }));
  const picks = tonight.rows.map(enrich);
  const s = scoreMeta(closed, picks, o.d);
  const stored: StoredMetaLabel = {
    version: META_LABEL_VERSION,
    d: o.d,
    status: s.status,
    closed: s.closed,
    picks: picks.map((p, i) => ({
      profile: p.profile,
      rank: p.rank,
      code: p.code,
      pPpm: s.status === "scored" ? pToPpm(s.p[i]!) : null,
    })),
  };
  await recordSuccessOnce(db, {
    job: META_LABEL_JOB,
    market: o.market,
    concurrencyKey: key,
    scheduledFor: o.d,
    now: o.now,
    itemsProcessed: picks.length,
    details: stored,
  });
  return { line: metaLine(s, picks.length), picks: picks.length, written: 1 };
}
