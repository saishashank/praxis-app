// D-1913: system latches. A forward monitor that crosses its harm line writes one stored-once `run_record`; the line or
// the parcels it covers stay hidden until a later re-arm record. Config keys are the Owner's, so a monitor never writes one.
// A latch row and its re-arm row are kept by the run-record retention list (never pruned).
import type { Client } from "@libsql/client";
import { recordSuccessOnce } from "@/lib/runs/runRecord";

type Db = Pick<Client, "execute">;

export const LATCH_JOB = "proof-latch";
export const LATCH_IDS = [
  "harm-alarm",
  "risk-range",
  "liquidity-fit",
  "move-rate",
  "basket-range",
] as const;
export type LatchId = (typeof LATCH_IDS)[number];

export const latchKey = (market: string, id: LatchId): string => `${LATCH_JOB}:${market}:${id}`;
export const rearmKey = (market: string, id: LatchId, decision: string): string =>
  `${latchKey(market, id)}:rearm:${decision}`;

export type LatchRow = { readonly id: LatchId; readonly setOn: string };

/** Sets a latch once; a second call changes nothing. */
export async function setLatch(
  db: Db,
  p: { market: string; id: LatchId; d: string; now: string; h: number },
): Promise<void> {
  await recordSuccessOnce(db, {
    job: LATCH_JOB,
    market: p.market,
    concurrencyKey: latchKey(p.market, p.id),
    scheduledFor: p.d,
    now: p.now,
    itemsProcessed: 1,
    details: { id: p.id, d: p.d, h: p.h },
  });
}

/** The latches in force: set, and with no re-arm record. One bounded read. */
export async function readLatches(db: Db, market: string): Promise<ReadonlyMap<LatchId, LatchRow>> {
  const ids = LATCH_IDS.map((id) => latchKey(market, id));
  const res = await db.execute({
    sql: `SELECT r.concurrency_key AS k, r.scheduled_for AS d FROM run_record r
          WHERE r.concurrency_key IN (${ids.map(() => "?").join(",")}) AND r.status = 'success'
            AND NOT EXISTS (SELECT 1 FROM run_record x
              WHERE x.concurrency_key >= r.concurrency_key || ':rearm:'
                AND x.concurrency_key < r.concurrency_key || ':rearm;' AND x.status = 'success')`,
    args: ids,
  });
  const out = new Map<LatchId, LatchRow>();
  for (const row of res.rows) {
    const id = LATCH_IDS.find((x) => latchKey(market, x) === String(row.k));
    if (id) out.set(id, { id, setOn: String(row.d) });
  }
  return out;
}
