// @vitest-environment node
// D-1867: the pure universe scorer: factor ranks, the score, the three drivers, tie order, the no-score
// reasons and the rule that nothing after the night can change a score. Synthetic bars only.
import { describe, expect, it } from "vitest";
import { addDays } from "@/lib/data/calendar";
import { FACTORS, driverText, scoreUniverse, type ScoreBar } from "@/lib/scores/universeScore";

const START = "2029-01-01";
const N = 300;
const dayOf = (i: number): string => addDays(START, i);
const D = dayOf(N - 1);

/** `n` daily bars: close = 10 AUD * (1 + g)^i with a +/- w wobble on odd days, a constant volume. */
function bars(g: number, w: number, n = N, vol = 1000): ScoreBar[] {
  const out: ScoreBar[] = [];
  for (let i = 0; i < n; i += 1) {
    const wob = i % 2 === 0 ? 1 : 1 + w;
    const c = Math.round(10_000_000 * (1 + g) ** i * wob);
    out.push({ d: dayOf(i + (N - n)), closeMicro: BigInt(c), volume: vol });
  }
  return out;
}

const five = new Map<string, ScoreBar[]>([
  ["AAA", bars(-0.001, 0.05, N, 1000)],
  ["BBB", bars(0, 0.04, N, 2000)],
  ["CCC", bars(0.001, 0.03, N, 3000)],
  ["DDD", bars(0.002, 0.02, N, 4000)],
  ["EEE", bars(0.003, 0.01, N, 5000)],
]);

describe("scoreUniverse (D-1867)", () => {
  it("ranks each factor among the scored codes, 0 to 100, and the score is the mean rounded", () => {
    const r = scoreUniverse({ d: D, codes: [...five.keys()], bars: five });
    expect(r.left).toEqual([]);
    const by = new Map(r.scored.map((s) => [s.code, s]));
    // the trend factors rank by growth: AAA lowest, EEE highest, evenly spaced
    expect(FACTORS.every((f) => by.get("AAA")!.factors[f] !== undefined)).toBe(true);
    expect(["AAA", "BBB", "CCC", "DDD", "EEE"].map((c) => by.get(c)!.factors.mom)).toEqual([
      0, 25, 50, 75, 100,
    ]);
    expect(["AAA", "BBB", "CCC", "DDD", "EEE"].map((c) => by.get(c)!.factors.liq)).toEqual([
      0, 25, 50, 75, 100,
    ]);
    // lower volatility and lower 5-session return rank better
    expect(by.get("EEE")!.factors.calm).toBe(100);
    expect(by.get("AAA")!.factors.calm).toBe(0);
    for (const s of r.scored) {
      expect(Number.isInteger(s.score)).toBe(true);
      expect(s.score).toBeGreaterThanOrEqual(0);
      expect(s.score).toBeLessThanOrEqual(100);
      const have = FACTORS.filter((f) => s.factors[f] !== undefined);
      const mean = have.reduce((a, f) => a + s.factors[f]!, 0) / have.length;
      expect(Math.abs(s.score - mean)).toBeLessThanOrEqual(0.5 + 0.1); // one-decimal factors, then rounded
    }
    expect(r.scored[0]!.code).toBe("EEE");
    expect(r.scored.map((s) => s.score)).toEqual(
      [...r.scored.map((s) => s.score)].sort((a, b) => b - a),
    );
  });

  it("gives three drivers, the factors furthest from 50, in plain words", () => {
    const r = scoreUniverse({ d: D, codes: [...five.keys()], bars: five });
    const eee = r.scored.find((s) => s.code === "EEE")!;
    expect(eee.drivers).toHaveLength(3);
    const text = eee.drivers.map((x) => x.text).join(" | ");
    expect(text).toContain("Strong 12-month trend (top 1 %)");
    expect(text).not.toMatch(/percentile|rank|z-score|factor/i);
    const dist = (f: (typeof FACTORS)[number]) => Math.abs(eee.factors[f]! - 50);
    const picked = eee.drivers.map((x) => x.factor);
    const rest = FACTORS.filter((f) => !picked.includes(f));
    for (const f of rest) expect(Math.min(...picked.map(dist))).toBeGreaterThanOrEqual(dist(f));
  });

  it("words: good and bad side of every factor", () => {
    expect(driverText("mom", 90)).toBe("Strong 12-month trend (top 10 %)");
    expect(driverText("mom", 10)).toBe("Weak 12-month trend (bottom 10 %)");
    expect(driverText("calm", 80)).toBe("Calmer than most shares");
    expect(driverText("calm", 20)).toBe("Bumpier than most shares");
    expect(driverText("rebound", 90)).toBe("Fell over the last week (possible rebound)");
    expect(driverText("rebound", 10)).toBe("Rose over the last week (may pause)");
    expect(driverText("high", 90)).toBe("Close to its 12-month high");
    expect(driverText("liq", 90)).toBe("Traded more than most shares");
    expect(driverText("trend", 10)).toBe("Falling over the last 3 months (bottom 10 %)");
  });

  it("breaks ties by code, whatever the input order", () => {
    const same = bars(0.001, 0.02);
    const m = new Map<string, ScoreBar[]>([
      ["ZZB", same],
      ["ZZA", same],
      ["ZZC", bars(0.002, 0.01)],
    ]);
    const a = scoreUniverse({ d: D, codes: ["ZZB", "ZZA", "ZZC"], bars: m });
    const b = scoreUniverse({ d: D, codes: ["ZZC", "ZZA", "ZZB"], bars: m });
    expect(a).toEqual(b);
    const za = a.scored.find((s) => s.code === "ZZA")!;
    const zb = a.scored.find((s) => s.code === "ZZB")!;
    // identical bars: the earlier code ranks lower in every factor
    for (const f of FACTORS) expect(za.factors[f]!).toBeLessThan(zb.factors[f]!);
    expect(zb.score).toBeGreaterThanOrEqual(za.score);
  });

  it("leaves a code with too little history out with the reason short_history", () => {
    const m = new Map(five);
    m.set("NEW", bars(0.001, 0.01, 50));
    const r = scoreUniverse({ d: D, codes: [...m.keys()], bars: m });
    expect(r.left).toEqual([{ code: "NEW", reason: "short_history" }]);
    expect(r.scored.map((s) => s.code)).not.toContain("NEW");
  });

  it("needs 4 of the 6 factors: a code with a year of bars is scored without the 12-1 month trend", () => {
    const m = new Map(five);
    m.set("YNG", bars(0.001, 0.01, 130)); // no 252-session factors: 4 of 6 remain
    const r = scoreUniverse({ d: D, codes: [...m.keys()], bars: m });
    const yng = r.scored.find((s) => s.code === "YNG")!;
    expect(Object.keys(yng.factors).sort()).toEqual(["calm", "liq", "rebound", "trend"]);
  });

  it("leaves a code in the broken set out with the reason price_break", () => {
    const r = scoreUniverse({
      d: D,
      codes: [...five.keys()],
      bars: five,
      broken: new Set(["CCC"]),
    });
    expect(r.left).toEqual([{ code: "CCC", reason: "price_break" }]);
    expect(r.scored).toHaveLength(4);
  });

  it("a code with no bar on the night is not scored", () => {
    const m = new Map(five);
    m.set("OLD", bars(0.001, 0.01).slice(0, -3));
    const r = scoreUniverse({ d: D, codes: [...m.keys()], bars: m });
    expect(r.left).toEqual([{ code: "OLD", reason: "short_history" }]);
  });

  it("has no look-ahead: a bar after the night changes nothing", () => {
    const base = scoreUniverse({ d: D, codes: [...five.keys()], bars: five });
    const later = new Map<string, ScoreBar[]>();
    for (const [c, b] of five) {
      later.set(c, [
        ...b,
        { d: addDays(D, 1), closeMicro: 99_000_000_000n, volume: 1 },
        { d: addDays(D, 2), closeMicro: 1n, volume: 999_999_999 },
      ]);
    }
    expect(scoreUniverse({ d: D, codes: [...five.keys()], bars: later })).toEqual(base);
  });
});
