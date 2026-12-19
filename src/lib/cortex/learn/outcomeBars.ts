// D-1905 step 1: the OUTCOME side of the measure test (forward returns), never a decision input. A raw
// close series turns a consolidation into a fake several-hundred-percent gain and drops every dividend,
// so the money base was pulled up by outliers and yield measures were charged the ex-date drop. Here a
// code's raw bars become a total-return index:
//   - confirmed share re-bases (splits, consolidations, bonus issues) are applied (adjustBars), so the
//     series is continuous across them;
//   - a cash dividend with ex-date t adds dps to the day's gross return, on the bar's own share basis:
//     g(t) = (c(t) + dps(t)) / c(t-1) on the adjusted series (dps scaled by the same multiplier);
//   - a break no confirmed action explains (D-1863 guard) starts a new segment: a forward return across
//     it is "no return" (the code drops out of that window), never a guessed factor (DAT-002).
// Pure. Features are untouched (they keep their own adjusted inputs); only what is measured changes.
import type { CloseBar } from "./scorecard";
import { priceMultiplier, unexplainedBreaks, type Rebase } from "@/lib/data/adjustBars";

export type RawBar = { readonly d: string; readonly c: number; readonly v: number };
export type Dividend = { readonly exDate: string; readonly dps: number };

const ratio = (r: { num: bigint; den: bigint }): number => Number(r.num) / Number(r.den);

/** The total-return index of one code (oldest first), segmented at unexplained breaks. */
export function outcomeBars(
  raw: readonly RawBar[],
  rebases: readonly Rebase[] = [],
  dividends: readonly Dividend[] = [],
): CloseBar[] {
  const bars = [...raw].filter((b) => b.c > 0).sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  if (bars.length === 0) return [];
  const breaks = new Set(unexplainedBreaks(bars, rebases));
  const divOn = new Map<string, number>();
  for (const x of dividends) if (x.dps > 0) divOn.set(x.exDate, (divOn.get(x.exDate) ?? 0) + x.dps);
  const out: CloseBar[] = [];
  let seg = 0;
  let idx = 1;
  let prevAdj = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]!;
    const mult = ratio(priceMultiplier(rebases, b.d));
    const adj = b.c * mult;
    if (i > 0 && breaks.has(b.d)) {
      seg += 1; // a new segment: no return spans the break
      idx = 1;
    } else if (i > 0) {
      const dps = (divOn.get(b.d) ?? 0) * mult;
      idx *= (adj + dps) / prevAdj;
    }
    prevAdj = adj;
    out.push({ d: b.d, c: idx, seg });
  }
  return out;
}

/** Winsorise a cross-section at the q and 1-q quantiles (nearest rank); the input is not changed. */
export function winsorise(xs: readonly number[], q: number): number[] {
  if (xs.length === 0) return [];
  const s = [...xs].sort((a, b) => a - b);
  const at = (p: number): number =>
    s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))]!;
  const lo = at(q);
  const hi = at(1 - q);
  return xs.map((x) => (x < lo ? lo : x > hi ? hi : x));
}
