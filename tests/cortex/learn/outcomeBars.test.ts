// D-1905 step 1: the outcome side of the measure test — total return, adjusted, segmented at unexplained
// breaks, a winsorised base over the scored pairs, ties at the tenth edge shared, and the 20-session leg
// scored on its feature night's liquid set.
import { describe, expect, it } from "vitest";
import { makeRational } from "@/lib/money/rational";
import { outcomeBars, winsorise } from "@/lib/cortex/learn/outcomeBars";
import { scorecardNight, tenthMean } from "@/lib/cortex/learn/scorecard";
import { BACK21, bars, codes, D, featureNight, input, PREV } from "./zzLearn";

const day = (i: number): string => {
  const t = new Date(Date.UTC(2026, 0, 5));
  let n = 0;
  while (n < i) {
    t.setUTCDate(t.getUTCDate() + 1);
    if (t.getUTCDay() !== 0 && t.getUTCDay() !== 6) n += 1;
  }
  return t.toISOString().slice(0, 10);
};
const flat = (n: number, c = 10, v = 1000) =>
  Array.from({ length: n }, (_, i) => ({ d: day(i), c, v }));

describe("outcomeBars (D-1905)", () => {
  it("a planted 1-for-10 consolidation with no recorded action is a break: no return spans it", () => {
    // price x10, volume /10 from day 30: the D-1863 signature of a consolidation
    const raw = flat(60).map((b, i) => (i >= 30 ? { ...b, c: 100, v: 100 } : b));
    const out = outcomeBars(raw);
    expect(out[29]!.seg).toBe(0);
    expect(out[30]!.seg).toBe(1);
    // within a segment the index is flat (no fake +900 %)
    expect(out[59]!.c / out[30]!.c).toBe(1);
  });

  it("the same consolidation recorded as an action is adjusted, so the return across it is ~0", () => {
    const raw = flat(60).map((b, i) => (i >= 30 ? { ...b, c: 100, v: 100 } : b));
    const out = outcomeBars(raw, [{ exDate: day(30), ratio: makeRational(1n, 10n) }]);
    expect(out[59]!.seg).toBe(0);
    expect(out[59]!.c / out[0]!.c - 1).toBeCloseTo(0, 12);
  });

  it("credits a dividend on its ex-date: a 2 % drop with a 2 % dividend is a flat total return", () => {
    const raw = flat(10).map((b, i) => (i >= 5 ? { ...b, c: 9.8 } : b));
    const out = outcomeBars(raw, [], [{ exDate: day(5), dps: 0.2 }]);
    expect(out[9]!.c / out[0]!.c - 1).toBeCloseTo(0, 12);
    // without it the same series loses 2 %
    expect(outcomeBars(raw).at(-1)!.c / outcomeBars(raw)[0]!.c - 1).toBeCloseTo(-0.02, 12);
  });

  it("winsorises at the 1st and 99th percentile without reordering", () => {
    const xs = Array.from({ length: 101 }, (_, i) => i);
    xs[100] = 10_000;
    const w = winsorise(xs, 0.01);
    expect(w[100]).toBe(99);
    expect(w[0]).toBe(1);
    expect(w[50]).toBe(50);
  });
});

describe("scorecard money base (D-1905)", () => {
  it("ties at the tenth edge share the slot instead of being broken by code name", () => {
    const sorted = [
      { v: 3, r: 0.3 },
      { v: 1, r: 0.1 },
      { v: 1, r: -0.1 },
      { v: 0, r: 0 },
    ];
    // k = 2: the 3 is in, the two 1s share one slot -> (0.3 + 0.5*0.1 + 0.5*-0.1) / 2
    expect(tenthMean(sorted, 2, true)).toBeCloseTo(0.15, 12);
    expect(tenthMean(sorted, 1, false)).toBeCloseTo(0, 12);
  });

  it("one outlier no longer drags the base: a random-score placebo's top tenth centres near 0", () => {
    // a live-sized cross-section (300 liquid shares; the 1/99 cut needs more than ~50 codes to bite)
    const n = 300;
    const b = bars(n);
    // a fake +900 % on one code at D (an unadjusted consolidation in raw closes)
    const list = b.get("ZZ013")!.map((x) => (x.d === D ? { ...x, c: x.c * 10 } : x));
    b.set("ZZ013", list);
    const night = input({
      bars: b,
      liquidCodes: codes(n),
      featuresPrev: featureNight(PREV, n),
      featuresBack20: featureNight(BACK21, n),
    });
    const r = scorecardNight(night).rows.find((x) => x.angleId === "A-D1-02" && x.horizon === 1)!;
    // returns are k/1000 (mean 15.05 %); the +900 % outlier is capped at the 99th percentile instead
    // of adding ~3 points to every night's base
    expect(r.basePpm!).toBeLessThan(152_000);
    expect(r.basePpm!).toBeGreaterThan(149_000);
  });

  it("the 20-session leg scores the liquid set of its feature night", () => {
    const all = codes(40);
    const late = all.slice(0, 30);
    const a = scorecardNight(input({ liquidCodes: all })).rows.find(
      (x) => x.angleId === "A-D1-02" && x.horizon === 20,
    )!;
    const b = scorecardNight(input({ liquidCodes: all, liquidCodes20: late })).rows.find(
      (x) => x.angleId === "A-D1-02" && x.horizon === 20,
    )!;
    expect(a.n).toBe(40);
    expect(b.n).toBe(30);
    expect(b.featureD).toBe(BACK21);
    // the next-day leg keeps tonight's set
    const c = scorecardNight(input({ liquidCodes: all, liquidCodes20: late })).rows.find(
      (x) => x.angleId === "A-D1-02" && x.horizon === 1,
    )!;
    expect(c.n).toBe(40);
  });
});
