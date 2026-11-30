// @vitest-environment node
// D-1868: the deflated Sharpe ratio against hand-computed values, and the variant registry rules.
import { describe, expect, it } from "vitest";
import {
  deflatedSharpe,
  expectedMaxSharpe,
  normCdf,
  normInv,
  seriesStats,
} from "@/lib/scores/deflatedSharpe";
import { ML_LIVE, ML_LIVE_ID, ML_TRIALS, ML_VARIANTS } from "@/lib/scores/mlVariants";

describe("normal CDF and inverse", () => {
  it("match known values", () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 7);
    expect(normCdf(1.96)).toBeCloseTo(0.9750021, 6);
    expect(normCdf(-1)).toBeCloseTo(0.1586553, 6);
    expect(normInv(0.5)).toBeCloseTo(0, 9);
    expect(normInv(0.975)).toBeCloseTo(1.959964, 5);
    expect(normInv(0.9)).toBeCloseTo(1.281552, 5);
    expect(normInv(0.001)).toBeCloseTo(-3.090232, 5);
    expect(normInv(0.999)).toBeCloseTo(3.090232, 5);
    expect(normInv(0)).toBe(-Infinity);
    expect(normInv(1)).toBe(Infinity);
  });
  it("invert each other", () => {
    for (const p of [0.01, 0.1, 0.3, 0.5, 0.77, 0.95, 0.99])
      expect(normCdf(normInv(p))).toBeCloseTo(p, 6);
  });
});

describe("expectedMaxSharpe", () => {
  it("is 0 for one trial or no spread", () => {
    expect(expectedMaxSharpe(1, 1)).toBe(0);
    expect(expectedMaxSharpe(10, 0)).toBe(0);
  });
  it("matches the hand value for 10 trials and unit variance", () => {
    // (1 - g) * Z(0.9) + g * Z(1 - 1/(10 e)) with g = 0.5772157
    const z2 = normInv(1 - 1 / (10 * Math.E));
    expect(z2).toBeCloseTo(1.7892, 3);
    expect(expectedMaxSharpe(10, 1)).toBeCloseTo(0.4227843 * 1.2815516 + 0.5772157 * z2, 5);
    expect(expectedMaxSharpe(10, 1)).toBeCloseTo(1.5746, 3);
    expect(expectedMaxSharpe(10, 4)).toBeCloseTo(2 * expectedMaxSharpe(10, 1), 9);
  });
  it("grows with the number of trials", () => {
    expect(expectedMaxSharpe(100, 1)).toBeGreaterThan(expectedMaxSharpe(10, 1));
  });
});

describe("deflatedSharpe", () => {
  it("equals the probabilistic Sharpe ratio for one trial (hand value)", () => {
    // SR 0.5, T 25, normal: 0.5 * sqrt(24) / sqrt(1 + 0.5 * 0.25) = 2.4495 / 1.06066 = 2.3094
    const z = (0.5 * Math.sqrt(24)) / Math.sqrt(1 + 0.5 * 0.25);
    expect(z).toBeCloseTo(2.3094, 4);
    const v = deflatedSharpe({ sharpe: 0.5, n: 25, skew: 0, kurt: 3, nTrials: 1, varSharpe: 0 });
    expect(v).toBeCloseTo(normCdf(z), 9);
    expect(v).toBeCloseTo(0.9895, 3);
  });
  it("falls as the number of trials rises", () => {
    const a = deflatedSharpe({ sharpe: 0.5, n: 25, skew: 0, kurt: 3, nTrials: 1, varSharpe: 0.04 });
    const b = deflatedSharpe({ sharpe: 0.5, n: 25, skew: 0, kurt: 3, nTrials: 4, varSharpe: 0.04 });
    expect(b).toBeLessThan(a);
    // 4 trials, V 0.04: SR0 = 0.2 * ((1 - g) Z(0.75) + g Z(1 - 1/(4 e)))
    const sr0 = 0.2 * (0.4227843 * 0.6744898 + 0.5772157 * normInv(1 - 1 / (4 * Math.E)));
    expect(expectedMaxSharpe(4, 0.04)).toBeCloseTo(sr0, 6);
    expect(b).toBeCloseTo(normCdf(((0.5 - sr0) * Math.sqrt(24)) / Math.sqrt(1.125)), 6);
  });
  it("penalises negative skew and fat tails, and is 0 for a short series", () => {
    const base = { sharpe: 0.5, n: 25, nTrials: 1, varSharpe: 0 };
    expect(deflatedSharpe({ ...base, skew: -1, kurt: 3 })).toBeLessThan(
      deflatedSharpe({ ...base, skew: 0, kurt: 3 }),
    );
    expect(deflatedSharpe({ ...base, skew: 0, kurt: 9 })).toBeLessThan(
      deflatedSharpe({ ...base, skew: 0, kurt: 3 }),
    );
    expect(deflatedSharpe({ ...base, n: 1, skew: 0, kurt: 3 })).toBe(0);
  });
});

describe("seriesStats", () => {
  it("computes mean, sd, skew, kurtosis and Sharpe", () => {
    const s = seriesStats([1, 2, 3, 4, 5]);
    expect(s.mean).toBe(3);
    expect(s.sd).toBeCloseTo(Math.sqrt(2.5), 9);
    expect(s.skew).toBeCloseTo(0, 9);
    expect(s.kurt).toBeCloseTo(1.7, 9); // m4 / m2^2 = 6.8 / 4
    expect(s.sharpe).toBeCloseTo(3 / Math.sqrt(2.5), 9);
    expect(seriesStats([]).n).toBe(0);
    expect(seriesStats([2, 2, 2]).sharpe).toBe(0);
  });
});

describe("ML_VARIANTS registry (D-1868)", () => {
  it("has unique ids, ML1 is the live one, and the trial count is the registry length", () => {
    const ids = ML_VARIANTS.map((v) => v.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ML_LIVE_ID).toBe("ML1");
    expect(ML_LIVE).toBe(ML_VARIANTS[0]);
    expect(ML_LIVE).toMatchObject({ trees: 60, depth: 3, learningRate: 0.1, minLeaf: 50 });
    expect(ML_TRIALS).toBe(ML_VARIANTS.length);
  });
  it("only grows: the four registered variants are fixed", () => {
    expect(ML_VARIANTS.length).toBeGreaterThanOrEqual(4);
    expect(
      ML_VARIANTS.slice(0, 4).map((v) => [v.id, v.trees, v.depth, v.learningRate, v.minLeaf]),
    ).toEqual([
      ["ML1", 60, 3, 0.1, 50],
      ["ML2", 60, 2, 0.1, 50],
      ["ML3", 60, 4, 0.1, 50],
      ["ML4", 120, 3, 0.05, 50],
    ]);
  });
});
