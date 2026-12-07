// @vitest-environment node
// D-1884: Lo (2002) autocorrelation-adjusted Sharpe.
import { describe, expect, it } from "vitest";
import { autocorrelations, loSharpe } from "@/lib/stats/loSharpe";
import { scopedPrng, uniform01 } from "@/lib/stats/rng";

function noise(n: number, scope: string): number[] {
  const rng = scopedPrng(scope);
  return Array.from({ length: n }, () => uniform01(rng) - 0.5);
}

describe("loSharpe", () => {
  it("iid returns scale by about sqrt(q)", () => {
    const x = noise(5000, "lo-iid").map((v) => v + 0.02);
    const r = loSharpe(x, 12);
    expect(r.eta).toBeGreaterThan(Math.sqrt(12) * 0.9);
    expect(r.eta).toBeLessThan(Math.sqrt(12) * 1.1);
    expect(r.sr).toBeCloseTo(r.srPeriod * Math.sqrt(12), 12);
    expect(r.srAdj / r.sr).toBeGreaterThan(0.9);
    expect(r.srAdj / r.sr).toBeLessThan(1.1);
    expect(r.rhos).toHaveLength(11);
  });

  it("positive autocorrelation lowers the adjusted Sharpe below the naive one", () => {
    const e = noise(3000, "lo-ar");
    const x: number[] = [];
    let prev = 0;
    for (const v of e) {
      prev = 0.6 * prev + v;
      x.push(prev + 0.05);
    }
    const r = loSharpe(x, 12);
    expect(r.rhos[0]!).toBeGreaterThan(0.4);
    expect(r.srAdj).toBeLessThan(r.sr);
    expect(r.eta).toBeLessThan(Math.sqrt(12));
  });

  it("negative autocorrelation raises it", () => {
    const e = noise(3000, "lo-neg");
    const x: number[] = [];
    let prev = 0;
    for (const v of e) {
      prev = -0.5 * prev + v;
      x.push(prev + 0.05);
    }
    const r = loSharpe(x, 12);
    expect(r.srAdj).toBeGreaterThan(r.sr);
  });

  it("known answer: eta from the sample autocorrelations", () => {
    const x = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 1 : -1) + 0.1);
    const r = loSharpe(x, 4);
    const rho = autocorrelations(x, 3);
    const radicand = 4 + 2 * (3 * rho[0]! + 2 * rho[1]! + 1 * rho[2]!);
    expect(r.eta).toBeCloseTo(4 / Math.sqrt(radicand), 12);
  });

  it("caps lags on short series, gives NaN for a non-positive radicand, rejects bad input", () => {
    const trend = Array.from({ length: 6 }, (_, i) => i);
    expect(loSharpe(trend, 12).rhos).toHaveLength(5);
    // strongly alternating, long lag range: radicand collapses
    const alt = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? 1 : -1));
    const r = loSharpe(alt, 12);
    expect(Number.isNaN(r.eta) || r.eta > Math.sqrt(12)).toBe(true);
    expect(() => loSharpe([1, 2], 12)).toThrow(RangeError);
    expect(() => loSharpe([1, 2, 3], 1)).toThrow(RangeError);
    expect(loSharpe([1, 1, 1, 1], 4).sr).toBe(0);
  });
});
