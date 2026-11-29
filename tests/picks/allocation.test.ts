// @vitest-environment node
// D-951 strategy split of "My portfolio": the strategy of a pick (candidate-measure picks out, the
// shortlist its own), the record, the empirical-Bayes shrinkage toward equal shares, the risk
// parity tilt, the 40 % cap (water-filled), the weak-record tilt (D-1864: the shares always add up to
// 100 %, never cash), and determinism.
import { describe, expect, it } from "vitest";
import {
  allocate,
  recordOf,
  strategyOf,
  type AllocationInput,
  type AllocationProfile,
  type StrategyKey,
  type StrategyRecord,
} from "@/lib/picks/allocation";

const P: AllocationProfile = { shrinkN: 20, volTilt: 1, weakCash: 0 };
const input = (o: Partial<AllocationInput> & { inPlay: StrategyKey[] }): AllocationInput => ({
  records: new Map(),
  stopDistance: new Map(o.inPlay.map((s) => [s, 0.05])),
  strategyCap: 0.4,
  ...o,
});
const share = (a: ReturnType<typeof allocate>, s: StrategyKey) =>
  a.shares.find((x) => x.strategy === s)?.targetPpm;
const rec = (n: number, mean: number, sd = 0.05): StrategyRecord => ({ n, mean, sd });

describe("strategyOf", () => {
  it("families, the shortlist, and no candidate-measure pick", () => {
    expect(strategyOf("F3", "F3.v2")).toBe("F3");
    expect(strategyOf("F1", "SL.v1")).toBe("SL");
    expect(strategyOf("F2", "CAND.v1")).toBeNull();
    expect(strategyOf("F1", "CAND-mom.v2")).toBeNull();
    expect(strategyOf("F9", "F9.v1")).toBeNull();
    expect(strategyOf("SL", "X.v1")).toBeNull();
  });
});

describe("recordOf", () => {
  it("mean and sample standard deviation", () => {
    expect(recordOf([])).toEqual({ n: 0, mean: 0, sd: 0 });
    expect(recordOf([0.02])).toEqual({ n: 1, mean: 0.02, sd: 0 });
    const r = recordOf([0.01, 0.03]);
    expect(r.n).toBe(2);
    expect(r.mean).toBeCloseTo(0.02, 12);
    expect(r.sd).toBeCloseTo(Math.SQRT2 * 0.01, 12);
  });
});

describe("allocate", () => {
  it("nothing in play: all cash", () => {
    expect(allocate(input({ inPlay: [] }), P)).toEqual({ shares: [], cashPpm: 1_000_000 });
  });

  it("no record and equal stops: equal shares, all of the money (D-1864: 2 x 40 % < 100 %)", () => {
    const a = allocate(input({ inPlay: ["F1", "F2"] }), P);
    expect(share(a, "F1")).toBe(500_000);
    expect(share(a, "F2")).toBe(500_000);
    expect(a.cashPpm).toBe(0);
    expect(a.shares.some((x) => x.capped)).toBe(false);
    const four = allocate(input({ inPlay: ["F1", "F2", "F3", "SL"] }), P);
    expect(four.shares.map((x) => x.targetPpm)).toEqual([250_000, 250_000, 250_000, 250_000]);
    expect(four.cashPpm).toBe(0);
  });

  it("risk parity: a stop twice as far gets half the weight (tilt 1); tilt 0 ignores it", () => {
    const stops = new Map<StrategyKey, number>([
      ["F1", 0.05],
      ["F2", 0.1],
      ["F3", 0.05],
    ]);
    const a = allocate(input({ inPlay: ["F1", "F2", "F3"], stopDistance: stops }), P);
    // weights 1/0.05, 1/0.1, 1/0.05 = 20, 10, 20: 40 %, 20 %, 40 % (at the cap, not over it)
    expect(share(a, "F1")).toBe(400_000);
    expect(share(a, "F2")).toBe(200_000);
    expect(a.cashPpm).toBe(0);
    const flat = allocate(input({ inPlay: ["F1", "F2", "F3"], stopDistance: stops }), {
      ...P,
      volTilt: 0,
    });
    expect(share(flat, "F2")).toBe(333_333);
    // a stronger tilt leans further to the calm strategies (no cap, so the tilt shows)
    const open = {
      inPlay: ["F1", "F2", "F3"] as StrategyKey[],
      stopDistance: stops,
      strategyCap: 1,
    };
    const strong = allocate(input(open), { ...P, volTilt: 2 });
    expect(share(strong, "F2")!).toBeLessThan(share(allocate(input(open), P), "F2")!);
  });

  it("shrinkage: a short record stays near the equal share, a long one moves to the record", () => {
    const rows = (n: number) =>
      allocate(
        input({
          inPlay: ["F1", "F2"],
          records: new Map([
            ["F1", rec(n, 0.04)],
            ["F2", rec(n, 0.01)],
          ]),
          strategyCap: 1,
        }),
        { ...P, volTilt: 0 },
      );
    const short = rows(2);
    const long = rows(200);
    // record share 80/20; lambda 2/22 vs 200/220
    expect(share(short, "F1")! / 1e6).toBeCloseTo((2 / 22) * 0.8 + (20 / 22) * 0.5, 5);
    expect(share(long, "F1")! / 1e6).toBeCloseTo((200 / 220) * 0.8 + (20 / 220) * 0.5, 5);
    // less shrinkage (aggressive) trusts the same record sooner
    const quick = allocate(
      input({
        inPlay: ["F1", "F2"],
        records: new Map([
          ["F1", rec(10, 0.04)],
          ["F2", rec(10, 0.01)],
        ]),
        strategyCap: 1,
      }),
      { ...P, volTilt: 0, shrinkN: 5 },
    );
    const slow = allocate(
      input({
        inPlay: ["F1", "F2"],
        records: new Map([
          ["F1", rec(10, 0.04)],
          ["F2", rec(10, 0.01)],
        ]),
        strategyCap: 1,
      }),
      { ...P, volTilt: 0, shrinkN: 40 },
    );
    expect(share(quick, "F1")!).toBeGreaterThan(share(slow, "F1")!);
  });

  it("a strategy without a record keeps the equal part of its share next to a winner", () => {
    const a = allocate(
      input({ inPlay: ["F1", "SL"], records: new Map([["F1", rec(40, 0.04)]]), strategyCap: 1 }),
      { ...P, volTilt: 0 },
    );
    // F1: 2/3 x 1 + 1/3 x 1/2 = 5/6; SL has no record (lambda 0): the full equal share 1/2;
    // scaled to 100 %: 5/8 and 3/8
    expect(share(a, "F1")! / 1e6).toBeCloseTo(5 / 8, 5);
    expect(share(a, "SL")! / 1e6).toBeCloseTo(3 / 8, 5);
    expect(a.shares[0]!.strategy).toBe("F1");
  });

  it("all records losing: equal weights stay equal, whatever the weak share", () => {
    const records = new Map<StrategyKey, StrategyRecord>([
      ["F1", rec(30, -0.02)],
      ["F2", rec(30, -0.01)],
    ]);
    const none = allocate(input({ inPlay: ["F1", "F2"], records }), P);
    expect(none.shares.some((x) => x.weak)).toBe(false); // weak share 0: no tilt
    expect(share(none, "F1")).toBe(500_000);
    const half = allocate(input({ inPlay: ["F1", "F2"], records }), { ...P, weakCash: 0.5 });
    expect(half.shares.every((x) => x.weak)).toBe(true);
    expect(share(half, "F1")).toBe(500_000);
    expect(half.cashPpm).toBe(0);
  });

  it("one strategy in play, weak or not: 100 %, no cash", () => {
    const a = allocate(input({ inPlay: ["F1"] }), P);
    expect(a.shares[0]).toMatchObject({ strategy: "F1", targetPpm: 1_000_000, capped: false });
    expect(a.cashPpm).toBe(0);
    const weak = allocate(input({ inPlay: ["F1"], records: new Map([["F1", rec(30, -0.03)]]) }), {
      ...P,
      weakCash: 0.9,
    });
    expect(weak.shares[0]).toMatchObject({ targetPpm: 1_000_000, weak: false });
    expect(weak.cashPpm).toBe(0);
  });

  it("weak tilt: a losing strategy's weight is cut by the weak share before scaling", () => {
    const records = new Map<StrategyKey, StrategyRecord>([
      ["F1", rec(30, -0.03)],
      ["F2", rec(30, 0.03)],
    ]);
    const a = allocate(input({ inPlay: ["F1", "F2"], records, strategyCap: 1 }), {
      ...P,
      volTilt: 0,
      weakCash: 0.5,
    });
    const flat = allocate(input({ inPlay: ["F1", "F2"], records, strategyCap: 1 }), {
      ...P,
      volTilt: 0,
    });
    expect(a.shares.find((x) => x.strategy === "F1")!.weak).toBe(true);
    expect(a.shares.find((x) => x.strategy === "F2")!.weak).toBe(false);
    // F1's weight w1 becomes w1 / 2: its share is (w1 / 2) / (w1 / 2 + w2)
    const w1 = a.shares.find((x) => x.strategy === "F1")!.weight;
    const w2 = a.shares.find((x) => x.strategy === "F2")!.weight;
    expect(share(a, "F1")! / 1e6).toBeCloseTo(w1 / 2 / (w1 / 2 + w2), 5);
    expect(share(a, "F1")!).toBeLessThan(share(flat, "F1")!);
    expect(share(a, "F1")! + share(a, "F2")!).toBe(1_000_000);
    expect(a.cashPpm).toBe(0);
    // every weight cut to 0 (weak share 100 %): equal shares
    const zero = allocate(
      input({
        inPlay: ["F1", "F2"],
        records: new Map([
          ["F1", rec(30, -0.03)],
          ["F2", rec(30, -0.01)],
        ]),
      }),
      { ...P, weakCash: 1 },
    );
    expect(zero.shares.map((x) => x.targetPpm)).toEqual([500_000, 500_000]);
  });

  it("the cap is water-filled: the excess goes to the others by weight (3 strategies)", () => {
    // weights by stop distance 0.01 : 0.05 : 0.05 (tilt 1) = 100 : 20 : 20; cap 50 %
    const stops = new Map<StrategyKey, number>([
      ["F1", 0.01],
      ["F2", 0.05],
      ["F3", 0.05],
    ]);
    const a = allocate(
      input({ inPlay: ["F1", "F2", "F3"], stopDistance: stops, strategyCap: 0.5 }),
      P,
    );
    expect(share(a, "F1")).toBe(500_000);
    expect(share(a, "F2")).toBe(250_000);
    expect(share(a, "F3")).toBe(250_000);
    expect(a.cashPpm).toBe(0);
    expect(a.shares.find((x) => x.strategy === "F1")!.capped).toBe(true);
    expect(a.shares.find((x) => x.strategy === "F2")!.capped).toBe(false);
    // a second round: 100 : 60 : 5 : 5 at cap 40 % -> F1 caps; F2 takes 60/70 of the 60 % = 51.4 %,
    // over the cap too, so it is capped and the last two share the remaining 20 %
    const four = allocate(
      input({
        inPlay: ["F1", "F2", "F3", "F4"],
        stopDistance: new Map<StrategyKey, number>([
          ["F1", 0.01],
          ["F2", 1 / 60],
          ["F3", 0.2],
          ["F4", 0.2],
        ]),
        strategyCap: 0.4,
      }),
      P,
    );
    expect(four.shares.map((x) => [x.strategy, x.targetPpm])).toEqual([
      ["F1", 400_000],
      ["F2", 400_000],
      ["F3", 100_000],
      ["F4", 100_000],
    ]);
    expect(four.shares.filter((x) => x.capped)).toHaveLength(2);
  });

  it("k x cap < 1: equal shares of everything, none reported capped", () => {
    const three = allocate(input({ inPlay: ["F1", "F2", "F3"], strategyCap: 0.3 }), P);
    expect(three.shares.map((x) => x.targetPpm)).toEqual([333_334, 333_333, 333_333]);
    expect(three.cashPpm).toBe(0);
    expect(three.shares.some((x) => x.capped)).toBe(false);
    // even with unequal weights
    const stops = new Map<StrategyKey, number>([
      ["F1", 0.01],
      ["F2", 0.1],
    ]);
    const two = allocate(input({ inPlay: ["F1", "F2"], stopDistance: stops, strategyCap: 0.4 }), P);
    expect(two.shares.map((x) => x.targetPpm)).toEqual([500_000, 500_000]);
  });

  it("the shares always add up to exactly 1,000,000 ppm (flooring dust to the largest)", () => {
    for (const set of [
      ["F1", "F2", "F3"],
      ["F1", "F2", "F3", "F4", "F5", "F6", "SL"],
      ["F2", "SL", "F6"],
    ] as StrategyKey[][]) {
      for (const cap of [0.2, 0.4, 0.7, 1]) {
        const stops = new Map(set.map((s, i) => [s, 0.03 + 0.017 * i] as [StrategyKey, number]));
        const a = allocate(input({ inPlay: set, stopDistance: stops, strategyCap: cap }), P);
        expect(
          a.shares.reduce((x, y) => x + y.targetPpm, 0),
          `${set.length} ${cap}`,
        ).toBe(1_000_000);
        expect(a.cashPpm).toBe(0);
      }
    }
  });

  it("a near-zero volatility is floored, so it never takes everything", () => {
    const a = allocate(
      input({
        inPlay: ["F1", "F2"],
        records: new Map([
          ["F1", rec(400, 0.01, 0)],
          ["F2", rec(400, 0.01, 0.05)],
        ]),
        stopDistance: new Map([
          ["F1", 0],
          ["F2", 0.05],
        ]),
        strategyCap: 1,
      }),
      P,
    );
    expect(a.shares[0]!.risk).toBe(0.01);
    expect(share(a, "F2")!).toBeGreaterThan(0);
  });

  it("is deterministic: the order of the strategies does not matter", () => {
    const records = new Map<StrategyKey, StrategyRecord>([
      ["F4", rec(12, 0.03, 0.04)],
      ["SL", rec(25, 0.01, 0.02)],
    ]);
    const one = allocate(input({ inPlay: ["SL", "F4", "F6"], records }), P);
    const two = allocate(input({ inPlay: ["F6", "SL", "F4", "SL"], records }), P);
    expect(two).toEqual(one);
    const sum = one.shares.reduce((a, x) => a + x.targetPpm, 0) + one.cashPpm;
    expect(sum).toBe(1_000_000);
  });
});
