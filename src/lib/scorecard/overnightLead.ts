// D-1882 offline check (a REPORT only; nothing here writes anything): how often does the ASX 200 session move the
// same way as the S&P 500 session that closed before it? For every ASX 200 session s with a previous ASX 200
// session, the US move is the one known at s's cut-off (overnightMove: the S&P 500 bar dated before s against the
// bar before it, the D-1 rule), and the ASX move is the close of s against the close of the previous ASX 200 session.
// For each line (|US move| at least 1 %, 2 %, 2.5 %) it counts the sessions and those with the same direction (a flat
// session is not the same direction). Firstlinks "Night moves" reports 65 to 76 % above 1 % and about 90 % above 2.5 %.
import { overnightMove, type UsBar } from "@/lib/picks/overnightGate";

const PPM = 1_000_000; // threshold-ok: parts per million
/** D-1882 pre-registered lines of the check, in parts per million (1 %, 2 %, 2.5 %). */
export const LEAD_LINES_PPM: readonly number[] = [10_000, 20_000, 25_000]; // threshold-ok: D-1882 report lines

export type LeadLine = {
  readonly minMovePpm: number;
  /** Sessions with a US move of at least this size (either direction). */
  readonly n: number;
  /** Of those, sessions where the ASX 200 moved the same way. */
  readonly same: number;
  /** same / n in parts per million (0 when n is 0). */
  readonly sharePpm: number;
};

export type OvernightLeadReport = {
  /** ASX 200 sessions that had a US move to compare with. */
  readonly sessions: number;
  readonly lines: readonly LeadLine[];
};

export function overnightLead(o: {
  readonly asx: readonly UsBar[];
  readonly gspc: readonly UsBar[];
}): OvernightLeadReport {
  const counts = LEAD_LINES_PPM.map(() => ({ n: 0, same: 0 }));
  let sessions = 0;
  for (let i = 1; i < o.asx.length; i += 1) {
    const prev = o.asx[i - 1]!;
    const cur = o.asx[i]!;
    const us = overnightMove(o.gspc, cur.d);
    if (us === null || prev.closeMicro <= 0n) continue;
    sessions += 1;
    const asxPpm = Math.round((Number(cur.closeMicro) / Number(prev.closeMicro) - 1) * PPM); // money-float-ok: index return statistic
    LEAD_LINES_PPM.forEach((line, k) => {
      if (Math.abs(us.movePpm) < line) return;
      counts[k]!.n += 1;
      if (Math.sign(asxPpm) === Math.sign(us.movePpm) && asxPpm !== 0) counts[k]!.same += 1;
    });
  }
  return {
    sessions,
    lines: LEAD_LINES_PPM.map((minMovePpm, k) => ({
      minMovePpm,
      n: counts[k]!.n,
      same: counts[k]!.same,
      sharePpm: counts[k]!.n === 0 ? 0 : Math.round((counts[k]!.same * PPM) / counts[k]!.n),
    })),
  };
}
