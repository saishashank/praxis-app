// D-1907 step 1: the volatility band reads closes on the basis of D. A recorded consolidation no longer
// reads as a +900 % day; an unexplained break leaves the code without points (no band tonight).
import { describe, expect, it } from "vitest";
import { makeRational } from "@/lib/money/rational";
import { adjustedPoints, volOf } from "@/lib/picks/inputs";

const day = (i: number): string => {
  const t = new Date(Date.UTC(2026, 5, 1));
  let n = 0;
  while (n < i) {
    t.setUTCDate(t.getUTCDate() + 1);
    if (t.getUTCDay() !== 0 && t.getUTCDay() !== 6) n += 1;
  }
  return t.toISOString().slice(0, 10);
};
// a gently moving price, x10 (and volume /10) from day 30: a 1-for-10 consolidation
const pts = Array.from({ length: 60 }, (_, i) => ({
  d: day(i),
  c: BigInt(Math.round((1 + 0.01 * Math.sin(i)) * 1_000_000)) * (i >= 30 ? 10n : 1n),
  volume: i >= 30 ? 1_000n : 10_000n,
}));

describe("adjustedPoints (D-1907)", () => {
  it("a recorded consolidation is adjusted: the volatility stays that of the gentle series", () => {
    const adj = adjustedPoints(pts, [{ exDate: day(30), ratio: makeRational(1n, 10n) }]);
    expect(adj).toHaveLength(60);
    expect(volOf(adj, 20)!).toBeLessThan(0.02);
    // raw, the same window would carry a log(10) jump
    expect(volOf(pts, 40)!).toBeGreaterThan(0.2);
  });

  it("an unexplained break leaves the code without points", () => {
    expect(adjustedPoints(pts, undefined)).toEqual([]);
  });

  it("no re-bases and no break: the points are unchanged", () => {
    const calm = pts.slice(0, 30);
    expect(adjustedPoints(calm, undefined)).toEqual(
      calm.map((p) => ({ c: p.c, volume: p.volume })),
    );
  });
});
