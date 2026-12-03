// D-1882: the nightly overnight-gate shadow. Stores the night's label and the S&P 500 move it came from ONCE as one
// run_record row (job `overnight-gate`, key `overnight-gate:<market>:<d>`, no migration), from the night's one small
// index read (./nightIndex.ts). Nothing live reads it: no pick, size, stop or alert changes.
import type { Client } from "@libsql/client";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import type { NightIndexBars } from "./nightIndex";
import {
  OVERNIGHT_GATE_JOB,
  overnightLabel,
  overnightMove,
  type OvernightLabel,
} from "./overnightGate";

export const overnightKey = (market: string, d: string): string =>
  `${OVERNIGHT_GATE_JOB}:${market}:${d}`;

export type StoredOvernight = {
  readonly d: string;
  /** The date of the US session the move is from (always before d). */
  readonly usD: string;
  readonly movePpm: number;
  readonly label: OvernightLabel;
};

export type OvernightNight = {
  /** Tonight's label; null when fewer than two S&P 500 bars before D were stored. */
  readonly label: OvernightLabel | null;
  readonly movePpm: number | null;
  /** 1 when tonight's row is new, 0 on a rerun (the first row is kept) or with no US move. */
  readonly written: number;
};

export async function runOvernightGateNight(
  db: Pick<Client, "execute">,
  o: { market: string; d: string; index: NightIndexBars; now: string },
): Promise<OvernightNight> {
  const key = overnightKey(o.market, o.d);
  // rows-ok: at most one stored row per night
  const have = await db.execute({
    sql: "SELECT details_json FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [key],
  });
  if (have.rows.length > 0) {
    const v = JSON.parse(String(have.rows[0]!.details_json)) as StoredOvernight;
    return { label: v.label, movePpm: v.movePpm, written: 0 };
  }
  const m = overnightMove(o.index.gspc, o.d);
  if (m === null) return { label: null, movePpm: null, written: 0 };
  const label = overnightLabel(m.movePpm);
  const stored: StoredOvernight = { d: o.d, usD: m.usD, movePpm: m.movePpm, label };
  await recordSuccessOnce(db, {
    job: OVERNIGHT_GATE_JOB,
    market: o.market,
    concurrencyKey: key,
    scheduledFor: o.d,
    now: o.now,
    itemsProcessed: 1,
    details: stored,
  });
  return { label, movePpm: m.movePpm, written: 1 };
}
