// D-1888..D-1891: the two small pick reads the nightly shadows share (one bounded query each, no OFFSET).
import type { Client } from "@libsql/client";
import { addDays } from "@/lib/data/calendar";

const MAX_NIGHT_PICKS = 200; // threshold-ok: D-1888 rows one night's picks may return (3 profiles x 10 ranks, with a margin)
const PRIOR_DAYS = 10; // threshold-ok: D-1889 calendar days back in which the previous night's picks are looked for
const MAX_PRIOR_ROWS = 400; // threshold-ok: D-1889 rows the prior-night read may return

export type NightPick = {
  readonly profile: string;
  readonly rank: number;
  readonly code: string;
  readonly family: string;
  readonly ruleVersion: string;
  readonly referenceMicro: bigint;
};

const toPick = (r: Record<string, unknown>): NightPick => ({
  profile: String(r.profile),
  rank: Number(r.rank),
  code: String(r.code),
  family: String(r.family),
  ruleVersion: String(r.rule_version),
  referenceMicro: BigInt(String(r.reference_micro)),
});

/** The picks published for night D (all profiles), by profile and rank. */
export async function loadNightPicks(
  db: Pick<Client, "execute">,
  q: { market: string; d: string },
): Promise<NightPick[]> {
  const rs = await db.execute({
    sql: `SELECT profile, rank, code, family, rule_version, reference_micro FROM pick
          WHERE market = ? AND d = ? ORDER BY profile, rank LIMIT ?`,
    args: [q.market, q.d, MAX_NIGHT_PICKS],
  });
  return rs.rows.map((r) => toPick(r));
}

/** The picks of the latest night dated before D (within ten calendar days), with that night's date; null when none. */
export async function loadPriorPicks(
  db: Pick<Client, "execute">,
  q: { market: string; d: string },
): Promise<{ d: string; picks: NightPick[] } | null> {
  const rs = await db.execute({
    sql: `SELECT d, profile, rank, code, family, rule_version, reference_micro FROM pick
          WHERE market = ? AND d < ? AND d >= ? ORDER BY d DESC, profile, rank LIMIT ?`,
    args: [q.market, q.d, addDays(q.d, -PRIOR_DAYS), MAX_PRIOR_ROWS],
  });
  if (rs.rows.length === 0) return null;
  const d = String(rs.rows[0]!.d);
  return { d, picks: rs.rows.filter((r) => String(r.d) === d).map((r) => toPick(r)) };
}
