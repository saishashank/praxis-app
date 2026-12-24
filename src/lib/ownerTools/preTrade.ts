// D-1917: the per-pick gates and facts of the Owner's pick card (design G1 to G14). Pure: no database, no clock, and
// no forward return anywhere. Every number here is arithmetic on stored prices, the Owner's settings, or a constant of a
// history test that PASSED (the evidence row's `values`). Money is exact integer micro; the usual-swing figures are
// statistics on returns (floats), never money.
import {
  priceMultiplier,
  scaleMicroBy,
  unexplainedBreaks,
  type Rebase,
} from "@/lib/data/adjustBars";
import { divFloor, makeRational } from "@/lib/money/rational";
import { roundToTick } from "@/lib/money/round";
import { tickFor, type TickBand } from "@/lib/money/tick";
import { passedTest, type EvidenceRow } from "@/lib/proof/evidence";
import type { LatchId, LatchRow } from "@/lib/proof/latch";
import { dailyVol60, VOL_SESSIONS } from "@/lib/picks/volSizing";
import { addDays } from "@/lib/data/calendar";

export const JUMP_SESSIONS = 252; // threshold-ok: design G3b, sessions searched for an unexplained jump
export const EXTREME_JUMP = 4; // threshold-ok: a close-to-close ratio of 4 (+300 %) or 1/4 needs a recorded share action
export const SWING_SESSIONS = 20; // threshold-ok: design 3.5, the sessions a range is about
export const MIN_STOP_TICKS = 3n; // threshold-ok: design G6
export const TICK_FLAG_BP = 50n; // threshold-ok: design G7, one tick above 0.5 % of the price
export const LIQUIDITY_FIT_MULTIPLE = 200n; // threshold-ok: design L-fit, traded value at least 200 x the parcel
export const SHORT_FLAG_PPM = 50_000; // threshold-ok: design G13, short position at or above 5 %
export const RAISE_SESSIONS = 5; // threshold-ok: design G9, sessions looked back for a capital raising
const YEAR_DAYS = 365; // threshold-ok: "last year's ex-date plus one year"
const PERCENT = 100; // threshold-ok: percent base

/** `num / den` as a percentage with `dp` decimals, rounded half up: (1, 3, 2) is "33.33". Zero den gives "0". */
export function pctText(num: bigint, den: bigint, dp: number): string {
  const scale = 10n ** BigInt(dp);
  if (den <= 0n || num < 0n) return (0).toFixed(dp);
  const v = divFloor(num * 100n * scale * 2n + den, den * 2n);
  if (dp === 0) return v.toString();
  return `${(v / scale).toString()}.${(v % scale).toString().padStart(dp, "0")}`;
}

/** The stop rounded DOWN to the price grid (the stored stop is not always a valid price). */
export function stopOnGrid(stopMicro: bigint, table: readonly TickBand[]): bigint {
  return roundToTick(makeRational(stopMicro), tickFor(stopMicro, table), "down");
}

/** Whole ticks (of the limit's band) between the limit and the stop. */
export function stopTicks(
  limitMicro: bigint,
  stopMicro: bigint,
  table: readonly TickBand[],
): bigint {
  return divFloor(limitMicro - stopMicro, tickFor(limitMicro, table));
}

export type FaultBar = { readonly d: string; readonly c: number; readonly v: number };

export type DataFault = { readonly kind: "missing" | "jump"; readonly on: string };

/**
 * G3b: the bar of night `d` must be there, and the last 252 sessions must hold no price jump a recorded share action
 * does not explain (the D-1863 guard, plus any 4-fold move whatever the volume). Raw bars, oldest first.
 */
export function dataFault(
  bars: readonly FaultBar[],
  rebases: readonly Rebase[] | undefined,
  d: string,
): DataFault | null {
  const upto = bars.filter((b) => b.d <= d).slice(-(JUMP_SESSIONS + 1));
  if (upto.length === 0 || upto[upto.length - 1]!.d !== d) return { kind: "missing", on: d };
  const jumps = unexplainedBreaks(upto, rebases);
  for (let i = 1; i < upto.length; i += 1) {
    const prev = upto[i - 1]!.c;
    const cur = upto[i]!.c;
    if (!(prev > 0) || !(cur > 0)) continue;
    if (cur / prev < EXTREME_JUMP && prev / cur < EXTREME_JUMP) continue;
    const near = [upto[i - 1]!.d, upto[i]!.d];
    if ((rebases ?? []).some((r) => r.exDate >= near[0]! && r.exDate <= near[1]!)) continue;
    jumps.push(upto[i]!.d);
  }
  if (jumps.length === 0) return null;
  return { kind: "jump", on: [...jumps].sort().at(-1)! };
}

export type CloseBar = { readonly d: string; readonly closeMicro: bigint };

/** Closes on the basis of the newest bar (D-1863): a share action never looks like a move. */
export function adjustedCloses(
  bars: readonly CloseBar[],
  rebases: readonly Rebase[] | undefined,
): CloseBar[] {
  if (rebases === undefined || rebases.length === 0) return [...bars];
  return bars.map((b) => ({
    d: b.d,
    closeMicro: scaleMicroBy(b.closeMicro, priceMultiplier(rebases, b.d)),
  }));
}

/** Daily volatility of the last 60 sessions of ADJUSTED closes, or null with fewer. */
export function volOf(closes: readonly CloseBar[]): number | null {
  const v = dailyVol60(
    closes.map((b) => b.closeMicro),
    closes.length - 1,
  );
  return v !== null && Number.isFinite(v) && v > 0 ? v : null;
}

/** "± X %": the usual 20-session swing q x sigma x sqrt(20), as a whole percent. */
export function swingPercent(q: number, vol: number): number {
  return Math.round(q * vol * Math.sqrt(SWING_SESSIONS) * PERCENT);
}

/**
 * The daily volatility of an equal-weight basket (the square root of w'Sw): the sample deviation of the mean daily
 * return over the last 60 sessions. Every member needs the SAME 61 session dates, else null.
 */
export function basketVol(members: readonly (readonly CloseBar[])[]): number | null {
  if (members.length === 0) return null;
  const tails = members.map((m) => m.slice(-(VOL_SESSIONS + 1)));
  const dates = tails[0]!.map((b) => b.d).join();
  if (tails.some((t) => t.length !== VOL_SESSIONS + 1 || t.map((b) => b.d).join() !== dates)) {
    return null;
  }
  const mean: number[] = [];
  for (let j = 1; j <= VOL_SESSIONS; j += 1) {
    let s = 0;
    for (const t of tails) {
      const a = t[j - 1]!.closeMicro;
      if (a <= 0n) return null;
      s += Number(t[j]!.closeMicro) / Number(a) - 1; // money-float-ok: return statistic
    }
    mean.push(s / tails.length);
  }
  const m = mean.reduce((x, y) => x + y, 0) / mean.length;
  return Math.sqrt(mean.reduce((x, y) => x + (y - m) ** 2, 0) / (mean.length - 1));
}

export type MoveValues = Readonly<Record<string, number>>;

/**
 * S-move: of 10 past cases like this one, in how many did a move of the stop distance (up or down) happen. The band
 * comes from k = (stop distance as a share of the close) / (sigma x sqrt(20)); edges and rates are W0/W1 constants.
 * Null when a constant is missing or the distance is not positive.
 */
export function moveInTen(
  closeMicro: bigint,
  stopMicro: bigint,
  vol: number,
  values: MoveValues | undefined,
): number | null {
  const { edge1, edge2, rate1, rate2, rate3 } = values ?? {};
  if ([edge1, edge2, rate1, rate2, rate3].some((x) => typeof x !== "number")) return null;
  if (closeMicro <= 0n || stopMicro >= closeMicro) return null;
  const share = Number(closeMicro - stopMicro) / Number(closeMicro); // money-float-ok: a ratio for a statistic
  const k = share / (vol * Math.sqrt(SWING_SESSIONS));
  const rate = k <= edge1! ? rate1! : k <= edge2! ? rate2! : rate3!;
  return Math.round(rate * 10); // threshold-ok: "N of 10"
}

/**
 * G10: the first expected ex-dividend date in (d, horizonEnd]: a past ex-date plus one year. A date estimate, never a
 * promise of a dividend.
 */
export function expectedExDividend(
  pastExDates: readonly string[],
  d: string,
  horizonEnd: string,
): string | null {
  const hits = pastExDates
    .map((e) => addDays(e, YEAR_DAYS))
    .filter((x) => x > d && x <= horizonEnd)
    .sort();
  return hits[0] ?? null;
}

/**
 * A verified line shows only when its display key is on AND its history test passed AND no latch covers it. Returns the
 * evidence row (its constants) or null.
 */
export function verifiedLine(
  keyOn: boolean,
  test: string,
  latch: LatchId | null,
  latches: ReadonlyMap<LatchId, LatchRow>,
  rows?: readonly EvidenceRow[],
): EvidenceRow | null {
  if (!keyOn || (latch !== null && latches.has(latch))) return null;
  return passedTest(test, rows);
}
