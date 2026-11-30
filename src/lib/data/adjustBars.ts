// D-1863: price_bar holds RAW bars, so a share consolidation looks like a huge one-day gain (ZIP 1.685 ->
// 7.81 on 23 Nov 2026, CMW, GBM, OEL; 122 such breaks in the offline review). This module is the pure
// part of the fix: it adjusts a code's raw bars for its CONFIRMED share re-bases, and it flags a price
// break no confirmed action explains. The raw bars are never changed and nothing is stored (DAT-002:
// factors come only from recorded corporate actions, never from a vendor series).
//
// Rules (spec/06_data_layer.md DAT-126, quoted in corporateActions/rules.mjs):
//   - a decision on D uses only actions with ex-date <= D that were known by the decision cut-off (GL-02);
//     the caller passes the re-bases already cut that way (`rebasesByCode`).
//   - bars BEFORE an ex-date have prices divided by the quantity ratio and volume multiplied by it, so
//     traded value is continuous; bars ON or AFTER the ex-date are unchanged, so tonight's bar stays RAW.
//     Tier, tick, parcel and stop computations keep using raw prices; only indicator inputs are adjusted.
import { quantityRatio, knownBy, type CorpActionRecord } from "@/lib/arena/corpActions";
import { makeRational, mulRat, type Rational } from "@/lib/money/rational";

/** One confirmed share re-base: the ex-date and the quantity ratio (split n/o > 1, consolidation < 1). */
export type Rebase = { readonly exDate: string; readonly ratio: Rational };

const QTY_TYPES = ["split", "consolidation", "bonus_issue"];

/**
 * The confirmed share re-bases per code usable on decision `d`: ex-date <= d (DAT-126) and known by
 * `cutoffIso` (GL-02). A record whose payload cannot be read is skipped (the guard then decides).
 */
export function rebasesByCode(
  records: readonly CorpActionRecord[],
  d: string,
  cutoffIso: string,
): Map<string, Rebase[]> {
  const out = new Map<string, Rebase[]>();
  const usable = knownBy(
    records.filter((a) => QTY_TYPES.includes(a.type) && a.exDate <= d),
    cutoffIso,
  );
  for (const a of usable) {
    try {
      const list = out.get(a.code) ?? [];
      list.push({ exDate: a.exDate, ratio: quantityRatio(a) });
      out.set(a.code, list);
    } catch {
      // an unreadable payload adjusts nothing; an unexplained jump is then left out by the guard
    }
  }
  for (const list of out.values()) list.sort((x, y) => (x.exDate < y.exDate ? -1 : 1));
  return out;
}

/** Price multiplier of a bar dated `barD`: the product of 1/ratio over every re-base with ex-date after it. */
export function priceMultiplier(rebases: readonly Rebase[], barD: string): Rational {
  let m = makeRational(1n);
  for (const r of rebases)
    if (r.exDate > barD) m = mulRat(m, makeRational(r.ratio.den, r.ratio.num));
  return m;
}

/** value x num / den rounded half up (values here are positive micro prices). */
export function scaleMicroBy(value: bigint, f: Rational): bigint {
  const n = value * f.num;
  return (2n * n + f.den) / (2n * f.den);
}

/** A share count scaled by the quantity ratio (the inverse of a price multiplier); whole shares. */
export function scaleVolumeBy(volume: number, m: Rational): number {
  // money-float-ok: a share count for volume ratios and averages, never money
  return Math.round((volume * Number(m.den)) / Number(m.num));
}

/**
 * Bars on the basis of D: each bar is handed to `scale` with its price multiplier when that is not 1.
 * Bars on or after the last ex-date come back untouched (the same object).
 */
export function adjustSeries<T extends { readonly d: string }>(
  bars: readonly T[],
  rebases: readonly Rebase[] | undefined,
  scale: (bar: T, mult: Rational) => T,
): T[] {
  if (rebases === undefined || rebases.length === 0) return [...bars];
  return bars.map((b) => {
    const m = priceMultiplier(rebases, b.d);
    return m.num === m.den ? b : scale(b, m);
  });
}

// ---- the unexplained-jump guard (D-1863) ---------------------------------------------------------------

export const BREAK_RATIO = 2; // threshold-ok: D-1863 close-to-close ratio >= 2 (or <= 1/2) marks a candidate break
export const BREAK_VOLUME_FACTOR = 2.8; // threshold-ok: D-1863 median volume must move the opposite way by at least 2.8x
export const BREAK_VOLUME_SESSIONS = 20; // threshold-ok: D-1863 sessions either side of the break for the median volume
export const BREAK_MIN_BEFORE = 3; // threshold-ok: D-1863 fewest sessions before the break for a volume median
export const BREAK_EXPLAIN_SESSIONS = 2; // threshold-ok: D-1863 a confirmed action within +-2 sessions explains the break
/** The fixed reason code a consumer reports when a code is left out for an unexplained break. */
export const PRICE_BREAK = "price_break";
export const PRICE_BREAK_WORDS =
  "left out: an unexplained price jump (likely a share consolidation not yet recorded)";

export type BreakBar = { readonly d: string; readonly c: number; readonly v: number };

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2; // threshold-ok: median of an even count
};

/**
 * The sessions of RAW `bars` (oldest first, up to D only) whose close moved by >= 2x (or <= 1/2) while the
 * median volume of the 20 sessions from it on (the break session counts, so a break on D has one) moved
 * the OPPOSITE way by >= 2.8x against the 20 sessions before it (at least 3 of them), and that no
 * re-base's ex-date explains within +-2 sessions. A real +120 % move on normal volume (or on more volume)
 * is never a break; a consolidation (price up, volume down) and a split (price down, volume up) are.
 */
export function unexplainedBreaks(
  bars: readonly BreakBar[],
  rebases: readonly Rebase[] | undefined,
): string[] {
  const out: string[] = [];
  const n = bars.length;
  for (let i = 1; i < n; i++) {
    const prev = bars[i - 1]!.c;
    const cur = bars[i]!.c;
    if (!(prev > 0) || !(cur > 0)) continue;
    const r = cur / prev;
    const up = r >= BREAK_RATIO;
    const down = r <= 1 / BREAK_RATIO;
    if (!up && !down) continue;
    const before = bars.slice(Math.max(0, i - BREAK_VOLUME_SESSIONS), i).map((b) => b.v);
    if (before.length < BREAK_MIN_BEFORE) continue;
    const after = bars.slice(i, i + BREAK_VOLUME_SESSIONS).map((b) => b.v);
    const mb = median(before);
    const ma = median(after);
    if (!(mb > 0)) continue;
    const opposite = up ? ma * BREAK_VOLUME_FACTOR <= mb : ma >= mb * BREAK_VOLUME_FACTOR;
    if (!opposite) continue;
    const lo = bars[Math.max(0, i - BREAK_EXPLAIN_SESSIONS)]!.d;
    const hi = bars[Math.min(n - 1, i + BREAK_EXPLAIN_SESSIONS)]!.d;
    if ((rebases ?? []).some((x) => x.exDate >= lo && x.exDate <= hi)) continue;
    out.push(bars[i]!.d);
  }
  return out;
}
