// D-1912 Stage 0: the fixed review phase, the three eras, and the regime proxy (pure). The regime proxy exists because no
// IN index is on disk: classes come from the 60-session return and volatility of the equal-weight liquid universe
// itself. All thresholds are constants fixed now, before any A-D1-02 value exists on IN data.
import { winsorise } from "@/lib/cortex/learn/outcomeBars";
import type { CleanPanel } from "./clean";

/** Day 1 is the first session on or after this date once WARMUP_SESSIONS sessions of history exist. */
export const WINDOW_START = "2019-11-01";
/** The last day the single look may read. */
export const WINDOW_END = "2026-10-30";
export const WARMUP_SESSIONS = 252; // threshold-ok: D-1912 52-week warm-up in sessions
export const REVIEW_EVERY = 20; // threshold-ok: D-1912 review spacing in sessions

export const ERAS = [
  { label: "2019-11..2021-12", from: "2019-11-01", to: "2021-12-31" },
  { label: "2022-01..2023-12", from: "2022-01-01", to: "2023-12-31" },
  { label: "2024-01..2026-10-30", from: "2024-01-01", to: "2026-10-30" },
] as const;

export function eraOf(date: string): string | null {
  for (const e of ERAS) if (date >= e.from && date <= e.to) return e.label;
  return null;
}

/**
 * The review sessions r_0, r_0 + 20, ...: r_0 is the first session on or after WINDOW_START with at least
 * WARMUP_SESSIONS sessions before it; the last review r_K is the last one whose next-session fill (r_K + 1) is still on
 * or before WINDOW_END. Block k runs from the fill after r_k to the fill after r_(k+1), so there are K blocks.
 */
export function reviewSessions(sessions: readonly string[]): number[] {
  let endIdx = -1;
  for (let i = 0; i < sessions.length; i++) if (sessions[i]! <= WINDOW_END) endIdx = i;
  let r0 = -1;
  for (let i = WARMUP_SESSIONS; i < sessions.length; i++) {
    if (sessions[i]! >= WINDOW_START) {
      r0 = i;
      break;
    }
  }
  if (r0 < 0 || endIdx < 0) return [];
  const out: number[] = [];
  for (let r = r0; r + 1 <= endIdx; r += REVIEW_EVERY) out.push(r);
  return out;
}

// ---- regime proxy -----------------------------------------------------------------------------------------------

export const REGIME_WINDOW = 60; // threshold-ok: D-1912 regime window in sessions
/** Volatility values needed before the expanding median is trusted (else the class is "NA"). */
export const REGIME_MIN_VOL_HISTORY = 60; // threshold-ok: D-1912 expanding-median warm-up
/** A regime class needs this many blocks before its net t can veto. */
export const REGIME_MIN_BLOCKS = 8; // threshold-ok: D-1912 minimum blocks for a regime veto
export const RETURN_WINSOR_Q = 0.01; // threshold-ok: D-1905/D-1912 1/99 winsorising

/**
 * SHOCK: 60-session return < 0 and volatility above its expanding median. QUIET_DOWN: return < 0, volatility at or below.
 * TURBULENT_UP: return >= 0, volatility above. CALM_UP: return >= 0, volatility at or below. NA: not enough history.
 */
export type Regime = "SHOCK" | "QUIET_DOWN" | "TURBULENT_UP" | "CALM_UP" | "NA";
export const REGIMES: readonly Regime[] = ["SHOCK", "QUIET_DOWN", "TURBULENT_UP", "CALM_UP"];

/** The equal-weight (winsorised 1/99) one-session return of the regime universe, per session; NaN where undefined. */
export function universeReturns(p: CleanPanel): number[] {
  const byS: number[][] = p.sessions.map(() => []);
  for (const e of p.entities) {
    for (let i = 1; i < e.n; i++) {
      if (e.regimeOk[i] !== 1 || e.isBreak[i] === 1) continue;
      if (e.s[i]! - e.s[i - 1]! !== 1) continue;
      byS[e.s[i]!]!.push(e.c[i]! / e.c[i - 1]! - 1);
    }
  }
  return byS.map((xs) => {
    if (xs.length === 0) return NaN;
    const w = winsorise(xs, RETURN_WINSOR_Q);
    return w.reduce((a, b) => a + b, 0) / w.length;
  });
}

/** The regime class on each session from the daily universe returns (uses data up to and including the session). */
export function regimeSeries(ret: readonly number[]): Regime[] {
  const out: Regime[] = new Array<Regime>(ret.length).fill("NA");
  const vols: number[] = []; // sorted history of the 60-session volatility
  for (let t = REGIME_WINDOW - 1; t < ret.length; t++) {
    let ok = true;
    let sum = 0;
    let logSum = 0;
    for (let j = t - REGIME_WINDOW + 1; j <= t; j++) {
      const r = ret[j]!;
      if (!Number.isFinite(r)) {
        ok = false;
        break;
      }
      sum += r;
      logSum += Math.log1p(r);
    }
    if (!ok) continue;
    const mean = sum / REGIME_WINDOW;
    let ss = 0;
    for (let j = t - REGIME_WINDOW + 1; j <= t; j++) ss += (ret[j]! - mean) ** 2;
    const vol = Math.sqrt(ss / (REGIME_WINDOW - 1));
    // insert into the sorted history first: the median includes today's volatility, never tomorrow's
    let lo = 0;
    let hi = vols.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (vols[mid]! < vol) lo = mid + 1;
      else hi = mid;
    }
    vols.splice(lo, 0, vol);
    if (vols.length < REGIME_MIN_VOL_HISTORY) continue;
    const m =
      vols.length % 2 === 1
        ? vols[(vols.length - 1) / 2]!
        : (vols[vols.length / 2 - 1]! + vols[vols.length / 2]!) / 2;
    const down = logSum < 0;
    const hot = vol > m;
    out[t] = down ? (hot ? "SHOCK" : "QUIET_DOWN") : hot ? "TURBULENT_UP" : "CALM_UP";
  }
  return out;
}
