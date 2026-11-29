// @vitest-environment node
// D-1863: raw price_bar bars are adjusted for CONFIRMED share re-bases only (DAT-002), bars before the
// ex-date are scaled and later bars are not (DAT-126); an unexplained jump is flagged by the pre-declared
// guard (close x2 and median volume the opposite way x2.8, no confirmed action within +-2 sessions).
// Synthetic ZZ data only.
import { describe, expect, it } from "vitest";
import type { CorpActionRecord } from "@/lib/arena/corpActions";
import {
  adjustSeries,
  priceMultiplier,
  rebasesByCode,
  scaleMicroBy,
  scaleVolumeBy,
  unexplainedBreaks,
  type BreakBar,
  type Rebase,
} from "@/lib/data/adjustBars";
import { makeRational } from "@/lib/money/rational";

const START = Date.parse("2026-01-01T00:00:00Z");
const day = (i: number) => new Date(START + i * 86_400_000).toISOString().slice(0, 10);

/** n sessions at `c` / `v`, with a step at `at`: close x `px`, volume x `vx` from then on. */
function series(n: number, at: number, px: number, vx: number): BreakBar[] {
  return Array.from({ length: n }, (_, i) => ({
    d: day(i),
    c: i >= at ? 2 * px : 2,
    v: (i >= at ? 1000 * vx : 1000) + (i % 3) * 10,
  }));
}
const consolidation = (exIndex: number): Rebase => ({
  exDate: day(exIndex),
  ratio: makeRational(1n, 10n),
});

describe("adjustSeries", () => {
  it("divides earlier prices by the ratio and multiplies volume, leaves ex-date and later bars", () => {
    const bars = [
      { d: day(0), c: 100n, v: 1000 },
      { d: day(1), c: 100n, v: 1000 },
      { d: day(2), c: 1000n, v: 100 },
    ];
    const out = adjustSeries(bars, [consolidation(2)], (b, m) => ({
      d: b.d,
      c: scaleMicroBy(b.c, m),
      v: scaleVolumeBy(b.v, m),
    }));
    expect(out.map((b) => b.c)).toEqual([1000n, 1000n, 1000n]); // continuous
    expect(out.map((b) => b.v)).toEqual([100, 100, 100]); // traded value continuous
    expect(out[2]).toBe(bars[2]); // the ex-date bar is the raw one
  });

  it("a split divides the earlier price and multiplies the volume the other way", () => {
    const split: Rebase = { exDate: day(2), ratio: makeRational(2n, 1n) }; // 2-for-1
    expect(priceMultiplier([split], day(1))).toEqual({ num: 1n, den: 2n });
    expect(scaleMicroBy(1_000_001n, { num: 1n, den: 2n })).toBe(500_001n); // half up
    expect(scaleVolumeBy(1000, { num: 1n, den: 2n })).toBe(2000);
  });

  it("two re-bases compose and no re-base returns a copy", () => {
    const rs = [consolidation(3), { exDate: day(6), ratio: makeRational(1n, 2n) }];
    expect(priceMultiplier(rs, day(1))).toEqual({ num: 20n, den: 1n });
    expect(priceMultiplier(rs, day(4))).toEqual({ num: 2n, den: 1n });
    expect(priceMultiplier(rs, day(6))).toEqual({ num: 1n, den: 1n });
    const bars = [{ d: day(0) }];
    expect(adjustSeries(bars, undefined, (b) => b)).toEqual(bars);
  });
});

describe("rebasesByCode (DAT-126 and GL-02)", () => {
  const rec = (over: Partial<CorpActionRecord>): CorpActionRecord => ({
    id: "1",
    code: "ZZA",
    type: "consolidation",
    exDate: "2026-02-10",
    payload: { old: 10, new: 1 },
    knownAt: "2026-02-09T00:00:00.000Z",
    ...over,
  });

  it("keeps a re-base known by the cut-off and drops one confirmed after it", () => {
    const known = rec({ id: "1" });
    const late = rec({ id: "2", code: "ZZB", knownAt: "2026-02-11T00:00:00.000Z" });
    const out = rebasesByCode([known, late], "2026-02-10", "2026-02-10T00:00:00.000Z");
    expect([...out.keys()]).toEqual(["ZZA"]);
    expect(out.get("ZZA")![0]!.ratio).toEqual({ num: 1n, den: 10n });
  });

  it("drops an ex-date after D, a dividend and an unreadable payload", () => {
    const out = rebasesByCode(
      [
        rec({ id: "1", exDate: "2026-02-11" }),
        rec({ id: "2", type: "cash_dividend" }),
        rec({ id: "3", payload: {} }),
      ],
      "2026-02-10",
      "2026-03-01T00:00:00.000Z",
    );
    expect(out.size).toBe(0);
  });
});

describe("unexplainedBreaks", () => {
  it("flags a consolidation with no confirmed action (price x10, volume /10)", () => {
    expect(unexplainedBreaks(series(60, 40, 10, 0.1), [])).toEqual([day(40)]);
  });

  it("does not flag it when a confirmed action has that ex-date, or within 2 sessions", () => {
    expect(unexplainedBreaks(series(60, 40, 10, 0.1), [consolidation(40)])).toEqual([]);
    expect(unexplainedBreaks(series(60, 40, 10, 0.1), [consolidation(42)])).toEqual([]);
    expect(unexplainedBreaks(series(60, 40, 10, 0.1), [consolidation(43)])).toEqual([day(40)]);
  });

  it("flags a split too: price /10, volume x10 (the other direction)", () => {
    expect(unexplainedBreaks(series(60, 40, 0.1, 10), undefined)).toEqual([day(40)]);
  });

  it("does not flag a real +120 % move on normal volume, or on much more volume", () => {
    expect(unexplainedBreaks(series(60, 40, 2.2, 1), [])).toEqual([]);
    expect(unexplainedBreaks(series(60, 40, 2.2, 5), [])).toEqual([]);
  });

  it("does not flag a price jump whose volume moves only a little the opposite way (< 2.8x)", () => {
    expect(unexplainedBreaks(series(60, 40, 10, 0.5), [])).toEqual([]);
  });

  it("flags a break on the last session (D) from the one session it has, needs 3 sessions before", () => {
    expect(unexplainedBreaks(series(41, 40, 10, 0.1), [])).toEqual([day(40)]);
    expect(unexplainedBreaks(series(3, 2, 10, 0.1), [])).toEqual([]); // 2 sessions before: no volume median
  });
});
