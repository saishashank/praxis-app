// D-1915 condition 10: the stored shortlist picks of the last checked night, computed a second time from a fresh read of
// the stored bars (never from anything the night held in memory) and compared by pick hash. Run by the 00:15 replay job;
// stored once per night. The hash covers the published fields, so the codes, ranks and every level must agree.
import type { Client } from "@libsql/client";
import type { AgentParams } from "@/lib/agents/params";
import type { CalendarRow } from "@/lib/data/calendar";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { rebuildPick } from "./generate";
import { loadPickInputs } from "./inputs";
import { HEALTH_JOB, PARITY_JOB, parityKey } from "./nightHealth";
import { loadRegimeLabel } from "./regimeLoad";
import { SHORTLIST_RULE, TAKE_PER_DAY } from "./shortlist";
import { evidenceCostProfile, loadShortlistInputs } from "./shortlistLoad";

export type ParityResult =
  | { readonly state: "no_night" }
  | { readonly state: "already"; readonly d: string }
  | {
      readonly state: "stored";
      readonly d: string;
      readonly checked: number;
      readonly mismatched: number;
    };

export async function runPicksParity(
  db: Client,
  o: { market: string; params: AgentParams; calendar: readonly CalendarRow[]; now: string },
): Promise<ParityResult> {
  const night = await db.execute({
    sql: `SELECT scheduled_for AS d FROM run_record
          WHERE job = ? AND market = ? AND status = 'success' ORDER BY started_at DESC LIMIT 1`,
    args: [HEALTH_JOB, o.market],
  });
  if (night.rows.length === 0) return { state: "no_night" };
  const d = String(night.rows[0]!.d);
  const key = parityKey(o.market, d);
  const have = await db.execute({
    sql: "SELECT 1 FROM run_record WHERE concurrency_key = ? AND status = 'success'",
    args: [key],
  });
  if (have.rows.length > 0) return { state: "already", d };
  // rows-ok: one night's picks of one rule (three profiles, at most ten ranks each)
  const stored = await db.execute({
    sql: `SELECT profile, rank, code, pick_sha FROM pick
          WHERE market = ? AND d = ? AND rule_version = ? ORDER BY profile, rank`,
    args: [o.market, d, SHORTLIST_RULE],
  });
  let mismatched = 0;
  if (stored.rows.length > 0) {
    const { inputs, universe } = await loadPickInputs(db, {
      market: o.market,
      d,
      params: o.params,
      calendar: o.calendar,
    });
    const shortlist = await loadShortlistInputs(db, {
      market: o.market,
      d,
      exclude: new Set(inputs.map((x) => x.code)),
      take: TAKE_PER_DAY + o.params.picks.reserveRanks,
      costProfile: await evidenceCostProfile(db),
    });
    const byCode = new Map(shortlist.map((x) => [x.code, x]));
    const regime = await loadRegimeLabel(db, o.market, d).catch(() => null);
    const ctx = {
      market: o.market,
      d,
      calendar: o.calendar,
      picks: o.params.picks,
      universe,
      createdAt: o.now,
      regime,
    };
    for (const x of stored.rows) {
      const inp = byCode.get(String(x.code));
      const again = inp ? rebuildPick(inp, String(x.profile), Number(x.rank), ctx) : null; // money-float-ok: SQL integer column
      if (again === null || again.pickSha !== String(x.pick_sha)) mismatched += 1;
    }
  }
  await recordSuccessOnce(db, {
    job: PARITY_JOB,
    market: o.market,
    concurrencyKey: key,
    scheduledFor: d,
    now: o.now,
    itemsProcessed: stored.rows.length,
    details: { d, ok: mismatched === 0, checked: stored.rows.length, mismatched },
  });
  return { state: "stored", d, checked: stored.rows.length, mismatched };
}
