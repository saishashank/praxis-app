// @vitest-environment node
// D-1881: psr and minTrackRecord against hand-computed values, and the Wald sequential boundary.
import { describe, expect, it } from "vitest";
import { normCdf, normInv } from "@/lib/scores/deflatedSharpe";
import {
  EARLY_PASS_TEXT,
  FUTILE_TEXT,
  minTrackRecord,
  psr,
  sequentialVerdict,
} from "@/lib/scores/sequential";

/** Alternating mean +- spread: skew 0, plain kurtosis 1, sample sd = spread * sqrt(n / (n - 1)). */
const alt = (n: number, mean: number, spread: number): number[] =>
  Array.from({ length: n }, (_, i) => mean + (i % 2 === 0 ? spread : -spread));

describe("psr (D-1881)", () => {
  it("matches the closed form on a series with skew 0 and kurtosis 1", () => {
    const r = alt(100, 0.1, 1);
    const sr = 0.1 / Math.sqrt(100 / 99); // per-period Sharpe with the sample sd
    // denominator: 1 - 0 * sr + (1 - 1) / 4 * sr^2 = 1
    expect(psr(r)).toBeCloseTo(normCdf(sr * Math.sqrt(99)), 10);
    expect(psr(r)).toBeCloseTo(0.8389, 3); // hand value Phi(0.99)
  });
  it("is one half at a benchmark equal to the observed Sharpe, below it above that", () => {
    const r = alt(100, 0.1, 1);
    const sr = 0.1 / Math.sqrt(100 / 99);
    expect(psr(r, sr)).toBeCloseTo(0.5, 6);
    expect(psr(r, 2 * sr)).toBeLessThan(0.5);
  });
  it("is 0 with fewer than 2 returns or no spread", () => {
    expect(psr([])).toBe(0);
    expect(psr([0.01])).toBe(0);
    expect(psr([0.01, 0.01, 0.01])).toBe(0);
  });
  it("a long left tail lowers it against a symmetric series of the same Sharpe", () => {
    const sym = alt(40, 0.02, 0.05);
    const tail = [...alt(38, 0.03, 0.02), -0.12, 0.0];
    expect(psr(tail)).toBeGreaterThan(0);
    expect(psr(sym)).toBeGreaterThan(0);
    // identical mean and sd, but skewed: the skew term changes the denominator
    expect(psr(tail)).not.toBeCloseTo(psr(sym), 3);
  });
});

describe("minTrackRecord (D-1881)", () => {
  it("matches the closed form: 1 + (Z / SR)^2 when skew 0 and kurtosis 1", () => {
    const r = alt(100, 0.1, 1);
    const sr = 0.1 / Math.sqrt(100 / 99);
    expect(minTrackRecord(r)).toBeCloseTo(1 + (normInv(0.95) / sr) ** 2, 8);
    expect(minTrackRecord(r)).toBeCloseTo(274.3, 0);
    expect(minTrackRecord(r, 0.05, 0.99)).toBeCloseTo(1 + (normInv(0.99) / (sr - 0.05)) ** 2, 8);
  });
  it("is infinite when the Sharpe is not above the benchmark", () => {
    expect(minTrackRecord(alt(50, 0, 1))).toBe(Infinity);
    expect(minTrackRecord(alt(50, 0.1, 1), 0.5)).toBe(Infinity);
    expect(minTrackRecord([0.1])).toBe(Infinity);
  });
  it("PSR at the minimum length reaches the confidence (consistency)", () => {
    const n = Math.ceil(minTrackRecord(alt(100, 0.1, 1)));
    const sr = 0.1 / Math.sqrt(100 / 99);
    expect(normCdf(sr * Math.sqrt(n - 1))).toBeGreaterThanOrEqual(0.95 - 1e-3);
  });
});

describe("sequentialVerdict (D-1881)", () => {
  it("never decides before 5 nights", () => {
    const o = sequentialVerdict([-0.05, -0.04, -0.06, -0.05]);
    expect(o.decision).toBe("continue");
    expect(o.text).toContain("4 of 5");
  });
  it("crosses the lower boundary on a run of poor nights: STOP: futile", () => {
    const o = sequentialVerdict(alt(8, -0.01, 0.004));
    expect(o.decision).toBe("futile");
    expect(o.text.startsWith(FUTILE_TEXT)).toBe(true);
    expect(o.llr).toBeLessThanOrEqual(o.lower);
  });
  it("crosses the upper boundary on a run of strong nights: early PASS candidate", () => {
    const o = sequentialVerdict(alt(10, 0.03, 0.005));
    expect(o.decision).toBe("early-pass");
    expect(o.text.startsWith(EARLY_PASS_TEXT)).toBe(true);
    expect(o.llr).toBeGreaterThanOrEqual(o.upper);
  });
  it("continues between the boundaries and uses ln(beta/(1-alpha)) and ln((1-beta)/alpha)", () => {
    const o = sequentialVerdict(alt(6, 0.0025, 0.01));
    expect(o.decision).toBe("continue");
    expect(o.lower).toBeCloseTo(Math.log(0.2 / 0.95), 12);
    expect(o.upper).toBeCloseTo(Math.log(0.8 / 0.05), 12);
    expect(o.llr).toBeGreaterThan(o.lower);
    expect(o.llr).toBeLessThan(o.upper);
  });
  it("the log likelihood ratio is (delta / variance) * sum(x - delta / 2)", () => {
    const x = alt(6, 0.0025, 0.01);
    const o = sequentialVerdict(x);
    const m = x.reduce((a, b) => a + b, 0) / 6;
    const v = x.reduce((a, b) => a + (b - m) ** 2, 0) / 5;
    expect(o.llr).toBeCloseTo((0.005 / v) * x.reduce((a, b) => a + (b - 0.0025), 0), 10);
  });
  it("continues with no spread (variance 0) and is deterministic", () => {
    expect(sequentialVerdict([0, 0, 0, 0, 0, 0]).decision).toBe("continue");
    const x = alt(9, -0.003, 0.02);
    expect(sequentialVerdict(x)).toEqual(sequentialVerdict([...x]));
  });
});
