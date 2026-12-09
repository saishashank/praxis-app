// D-1882: the US overnight move as an entry gate (SHADOW ONLY: nothing live reads it). Firstlinks "Night moves":
// when the S&P 500 moves more than 1 % the ASX day goes the same way 65 to 76 % of the time, above 2.5 % about
// 90 %. For a session D the move is the LAST US session close to close that is known at D's cut-off: the S&P 500
// bar dated before D (the bar dated D is only known at D+1 09:00 Melbourne, the D-1 rule of the Cortex US angle,
// D-290), against the US bar before it. Label `delay` at -2 % or lower, `favourable` at +2 % or higher, else `none`.
// Pure; used by the nightly shadow, the offline check (scorecard/overnightLead.ts) and the portfolio replay option.
export const OVERNIGHT_PPM = 20_000; // threshold-ok: D-1882 label line, 2 % in parts per million
export const OVERNIGHT_GATE_JOB = "overnight-gate";
const PPM = 1_000_000; // threshold-ok: parts per million

export type OvernightLabel = "delay" | "favourable" | "none";
export type UsBar = { readonly d: string; readonly closeMicro: bigint };
export type OvernightMove = { readonly usD: string; readonly movePpm: number };

/** The label of a move in parts per million: delay at -2 % or lower, favourable at +2 % or higher, else none. */
export function overnightLabel(movePpm: number | null): OvernightLabel {
  if (movePpm === null) return "none";
  if (movePpm <= -OVERNIGHT_PPM) return "delay";
  if (movePpm >= OVERNIGHT_PPM) return "favourable";
  return "none";
}

/**
 * The close-to-close move of the last US session dated BEFORE `d` against the session before it, or null when
 * fewer than two such bars exist. `bars` are sorted oldest first.
 */
export function overnightMove(bars: readonly UsBar[], d: string): OvernightMove | null {
  let hi = bars.length;
  let lo = 0;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid]!.d < d) lo = mid + 1;
    else hi = mid;
  }
  if (lo < 2) return null; // lo = the number of bars dated before d
  const last = bars[lo - 1]!;
  const prev = bars[lo - 2]!;
  if (prev.closeMicro <= 0n) return null;
  return {
    usD: last.d,
    movePpm: Math.round((Number(last.closeMicro) / Number(prev.closeMicro) - 1) * PPM), // money-float-ok: index return statistic
  };
}

/** The label per session of `sessions` (for the replay); a session with no usable US move is left out (= none). */
export function overnightLabels(
  bars: readonly UsBar[],
  sessions: readonly string[],
): Map<string, OvernightLabel> {
  const out = new Map<string, OvernightLabel>();
  for (const d of sessions) {
    const m = overnightMove(bars, d);
    if (m !== null) out.set(d, overnightLabel(m.movePpm));
  }
  return out;
}
