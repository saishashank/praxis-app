// @vitest-environment node
// D-1883: isotonic fit (PAV), Brier decomposition (Murphy 1973), range coverage.
import { describe, expect, it } from "vitest";
import { ISOTONIC_MIN_NEFF } from "@/lib/stats/calibration";
import {
  brierDecomposition,
  isotonicFit,
  kishNEff,
  rangeCoverage,
  type IsotonicPoint,
} from "@/lib/stats/calibrationExt";
import { scopedPrng, uniform01 } from "@/lib/stats/rng";

function sample(n: number, scope: string): { p: number[]; y: (0 | 1)[] } {
  const rng = scopedPrng(scope);
  const p: number[] = [];
  const y: (0 | 1)[] = [];
  for (let i = 0; i < n; i += 1) {
    const pi = uniform01(rng);
    p.push(pi);
    y.push(uniform01(rng) < pi ? 1 : 0);
  }
  return { p, y };
}

describe("isotonicFit", () => {
  it("returns null below the effective-n floor", () => {
    const { p, y } = sample(ISOTONIC_MIN_NEFF - 1, "iso-small");
    expect(isotonicFit(p.map((v, i) => ({ p: v, y: y[i]! })))).toBeNull();
    expect(isotonicFit([])).toBeNull();
  });

  it("pools violators into a monotone step map", () => {
    const pts: IsotonicPoint[] = [
      { p: 0.1, y: 0 },
      { p: 0.2, y: 1 },
      { p: 0.3, y: 0 },
      { p: 0.4, y: 1 },
      { p: 0.5, y: 1 },
    ];
    const m = isotonicFit(pts, 1)!;
    const values = m.blocks.map((b) => b.value);
    for (let i = 1; i < values.length; i += 1)
      expect(values[i]!).toBeGreaterThanOrEqual(values[i - 1]!);
    // 0.2 and 0.3 pool to 0.5; 0.1 stays 0; 0.4 and 0.5 stay 1
    expect(m.apply(0.1)).toBe(0);
    expect(m.apply(0.25)).toBe(0.5);
    expect(m.apply(0.3)).toBe(0.5);
    expect(m.apply(0.45)).toBe(1);
    expect(m.apply(0)).toBe(0); // clamped low
    expect(m.apply(1)).toBe(1); // clamped high
  });

  it("honours weights", () => {
    const m = isotonicFit(
      [
        { p: 0.2, y: 1, w: 3 },
        { p: 0.3, y: 0, w: 1 },
      ],
      1,
    )!;
    expect(m.blocks).toHaveLength(1);
    expect(m.blocks[0]!.value).toBeCloseTo(0.75, 12);
  });

  it("recovers a calibrated curve on a large sample and stays monotone", () => {
    const { p, y } = sample(4000, "iso-big");
    const m = isotonicFit(p.map((v, i) => ({ p: v, y: y[i]! })))!;
    expect(m).not.toBeNull();
    expect(m.nEff).toBe(4000);
    let prev = -1;
    for (let q = 0; q <= 1; q += 0.01) {
      const v = m.apply(q);
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
    expect(Math.abs(m.apply(0.5) - 0.5)).toBeLessThan(0.1);
  });

  it("rejects bad input and computes Kish n_eff", () => {
    expect(() => isotonicFit([{ p: 2, y: 1 }], 1)).toThrow(RangeError);
    expect(() => isotonicFit([{ p: 0.5, y: 1, w: 0 }], 1)).toThrow(RangeError);
    expect(kishNEff([1, 1, 1, 1])).toBe(4);
    expect(kishNEff([3, 1])).toBeCloseTo(16 / 10, 12);
    expect(kishNEff([])).toBe(0);
  });
});

describe("brierDecomposition", () => {
  it("is exact when p sits on bin values (rel - res + unc = brier)", () => {
    const rng = scopedPrng("brier-exact");
    const p: number[] = [];
    const y: (0 | 1)[] = [];
    for (let i = 0; i < 5000; i += 1) {
      const pi = (Math.floor(uniform01(rng) * 10) + 0.5) / 10;
      p.push(pi);
      y.push(uniform01(rng) < pi ? 1 : 0);
    }
    const d = brierDecomposition(p, y, 10);
    expect(d.binningError).toBeCloseTo(0, 12);
    expect(d.reliability - d.resolution + d.uncertainty).toBeCloseTo(d.brier, 12);
    expect(d.reliability).toBeLessThan(0.005); // calibrated forecasts
    expect(d.resolution).toBeGreaterThan(0.05);
  });

  it("is close for continuous p (binning error small)", () => {
    const { p, y } = sample(20000, "brier-cont");
    const d = brierDecomposition(p, y);
    expect(Math.abs(d.binningError)).toBeLessThan(0.01);
    expect(d.brier).toBeCloseTo(1 / 6, 1);
  });

  it("a constant forecast has zero resolution and reliability = (p - base)^2", () => {
    const y: (0 | 1)[] = [1, 0, 0, 0];
    const d = brierDecomposition([0.5, 0.5, 0.5, 0.5], y);
    expect(d.resolution).toBe(0);
    expect(d.reliability).toBeCloseTo((0.5 - 0.25) ** 2, 12);
    expect(d.uncertainty).toBeCloseTo(0.1875, 12);
  });

  it("rejects bad input", () => {
    expect(() => brierDecomposition([], [])).toThrow(RangeError);
    expect(() => brierDecomposition([0.5], [1, 0])).toThrow(RangeError);
    expect(() => brierDecomposition([1.5], [1])).toThrow(RangeError);
    expect(() => brierDecomposition([0.5], [1], 0)).toThrow(RangeError);
  });
});

describe("rangeCoverage", () => {
  it("counts covered ranges (bounds inclusive) with a Wilson interval", () => {
    const r = rangeCoverage([
      { lo: 0, hi: 1, actual: 0.5 },
      { lo: 0, hi: 1, actual: 1 },
      { lo: 0, hi: 1, actual: 1.2 },
      { lo: 0, hi: 1, actual: -0.1 },
    ]);
    expect(r.n).toBe(4);
    expect(r.covered).toBe(2);
    expect(r.share).toBe(0.5);
    expect(r.ci.lower).toBeLessThan(0.5);
    expect(r.ci.upper).toBeGreaterThan(0.5);
  });

  it("handles an empty list", () => {
    const r = rangeCoverage([]);
    expect(r.n).toBe(0);
    expect(Number.isNaN(r.share)).toBe(true);
    expect(r.ci).toEqual({ lower: 0, upper: 1 });
  });
});
