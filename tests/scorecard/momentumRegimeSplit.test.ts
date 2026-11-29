// @vitest-environment node
// D-1866 validation: the SL.v1 evidence trades split by the regime of their decision day (RISK-OFF against
// the rest) and the scaled against unscaled equal-risk sizing. Synthetic ZZ bars; the stored-label path.
import { describe, expect, it } from "vitest";
import type { DayBar } from "@/lib/picks/shortlist";
import type { Tier } from "@/lib/picks/types";
import { momentumRegimeSplit } from "@/lib/scorecard/momentumRegimeSplit";

const M = 1_000_000;
const START = Date.parse("2025-01-01T00:00:00Z");
const day = (i: number) => new Date(START + i * 86_400_000).toISOString().slice(0, 10);
const N = 340;

function bars(n: number, g: number, phase = 0): DayBar[] {
  return Array.from({ length: n }, (_, i) => {
    const c = 10 * (1 + g) ** i * (1 + 0.01 * Math.sin(i / 3 + phase));
    const m = (x: number) => BigInt(Math.round(x * M));
    return {
      d: day(i),
      openMicro: m(c * 0.998),
      highMicro: m(c * 1.015),
      lowMicro: m(c * 0.985),
      closeMicro: m(c),
      volume: 100_000,
    };
  });
}
const codes = ["ZZUP0", "ZZUP1", "ZZUP2", "ZZUP3", "ZZUP4", "ZZUP5"];
const base = {
  codes,
  tierOf: new Map<string, Tier>(codes.map((c) => [c, "U1"])),
  bars: new Map(codes.map((c, k) => [c, bars(N, 0.004 - k * 0.0003, k)])),
  indexBars: [],
  calendar: [],
};

describe("momentumRegimeSplit (D-1866)", () => {
  it("with no regime at all every trade is in the rest, counted unknown; sizing is unchanged", () => {
    const r = momentumRegimeSplit(base);
    expect(r.all.n).toBeGreaterThan(30);
    expect(r.riskOff.n).toBe(0);
    expect(r.rest.n).toBe(r.all.n);
    expect(r.unknownTrades).toBe(r.all.n);
    expect(r.sizing.meanScaledMilliR).toBe(r.sizing.meanUnscaledMilliR);
  });

  it("splits by the label of the decision day; the two buckets add up to all", () => {
    const cut = day(270);
    const regimeByDay = new Map<string, string>();
    for (let i = 0; i < N; i++) regimeByDay.set(day(i), day(i) >= cut ? "RISK-OFF" : "RISK-ON");
    const r = momentumRegimeSplit({ ...base, regimeByDay });
    const none = momentumRegimeSplit(base);
    expect(r.riskOff.n).toBeGreaterThan(0);
    expect(r.rest.n).toBeGreaterThan(0);
    expect(r.riskOff.n + r.rest.n).toBe(none.all.n);
    expect(r.all).toEqual(none.all);
    expect(r.unknownTrades).toBe(0);
    expect(r.riskOff.hitPpm).toBeGreaterThanOrEqual(0);
    expect(r.riskOff.hitPpm).toBeLessThanOrEqual(1_000_000);
    // halving the RISK-OFF trades halves their part of the total, so the scaled total is smaller
    expect(Math.abs(r.sizing.sumScaledMilliR)).toBeLessThan(Math.abs(r.sizing.sumUnscaledMilliR));
  });

  it("a label dated after every decision day does not label any of them", () => {
    const regimeByDay = new Map([[day(N - 1), "RISK-OFF"]]);
    const r = momentumRegimeSplit({ ...base, regimeByDay });
    expect(r.riskOff.n).toBe(0);
  });
});
