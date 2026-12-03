// @vitest-environment node
// D-1876: relReturn (industry-relative return) and turnoverRatio. Synthetic ZZ data only.
import { describe, expect, it } from "vitest";
import { medianRat, relReturn, relReturns, turnoverRatio } from "@/lib/agents/families/relative";
import { defaultAgentParams } from "@/lib/agents/params";
import type { CodeFacts, Tier } from "@/lib/agents/families/types";
import { cmpRat } from "@/lib/money/rational";
import {
  DOLLAR,
  SESSIONS_N,
  factsOf,
  makeBars,
  override,
  rat,
} from "../../fixtures/agents/families/builders";

const p = defaultAgentParams();
const N = SESSIONS_N;

/** A code flat at A$1.00 then up `pct` % over the last five sessions (so its 5-session return is pct/100). */
const mover = (
  code: string,
  tier: Tier,
  pct: number,
  industry: string | null | undefined,
): CodeFacts =>
  override(
    factsOf(
      code,
      tier,
      makeBars({ close: (i) => (i < N - 5 ? DOLLAR : (DOLLAR * BigInt(100 + pct)) / 100n) }),
      p,
    ),
    { industry },
  );

describe("medianRat", () => {
  it("odd count: the middle value; even count: the mean of the two middle values; empty: null", () => {
    expect(medianRat([rat("3"), rat("1"), rat("2")])).toEqual(rat("2"));
    expect(medianRat([rat("1"), rat("4")])).toEqual(rat("2.5"));
    expect(medianRat([])).toBeNull();
  });
});

describe("relReturn (D-1876)", () => {
  const industryA = (): CodeFacts[] =>
    [1, 2, 3, 4, 10].map((pct, i) => mover(`ZZA${i}`, "U1", pct, "Mining"));

  it("subtracts the industry median when the industry has at least five codes", () => {
    const codes = [...industryA(), mover("ZZB0", "U1", 50, "Banks")];
    expect(relReturn(codes, "ZZA4", 5)).toEqual(rat("0.07")); // 10 % - median 3 %
    expect(relReturn(codes, "ZZA0", 5)).toEqual(rat("-0.02"));
  });

  it("falls back to the U1+U2 median when the industry has fewer than five codes", () => {
    const small = [20, 20, 20, 20].map((pct, i) => mover(`ZZB${i}`, "U2", pct, "Banks"));
    const codes = [...industryA(), ...small];
    // U1+U2 returns: 1,2,3,4,10,20,20,20,20 -> median 10 %
    expect(relReturn(codes, "ZZB0", 5)).toEqual(rat("0.1"));
    expect(relReturn(codes, "ZZA4", 5)).toEqual(rat("0.07")); // Mining still has five codes
  });

  it("counts U3 codes toward the industry size but not toward the U1+U2 fallback median", () => {
    const small = [20, 20, 20, 20].map((pct, i) => mover(`ZZB${i}`, "U2", pct, "Banks"));
    const u3 = mover("ZZB9", "U3", 20, "Banks");
    const codes = [...industryA(), ...small, u3];
    expect(relReturn(codes, "ZZB0", 5)).toEqual(rat("0")); // five Banks codes: 20 % - median 20 %
    // an unknown-industry U3 code uses the U1+U2 median (10 %), which ignores U3 codes
    const lone = mover("ZZU3", "U3", 30, null);
    expect(relReturn([...industryA(), ...small, u3, lone], "ZZU3", 5)).toEqual(rat("0.2"));
  });

  it("an unknown industry (null, undefined or empty) uses the U1+U2 median", () => {
    const codes = [
      ...industryA(),
      mover("ZZN0", "U1", 40, null),
      mover("ZZN1", "U1", 40, undefined),
      mover("ZZN2", "U2", 40, ""),
    ];
    // U1+U2 returns: 1,2,3,4,10,40,40,40 -> median (4 + 10) / 2 = 7 %
    expect(relReturn(codes, "ZZN0", 5)).toEqual(rat("0.33"));
    expect(relReturn(codes, "ZZN1", 5)).toEqual(rat("0.33"));
    expect(relReturn(codes, "ZZN2", 5)).toEqual(rat("0.33"));
  });

  it("is null when the code's own return is null (too few bars) and when it is not in the context", () => {
    const short = override(factsOf("ZZS", "U1", makeBars({ n: 4, close: () => DOLLAR }), p), {
      industry: "Mining",
    });
    const codes = [...industryA(), short];
    expect(relReturn(codes, "ZZS", 5)).toBeNull();
    expect(relReturn(codes, "ZZNONE", 5)).toBeNull();
    // the null code does not move the median of the others
    expect(relReturn(codes, "ZZA4", 5)).toEqual(rat("0.07"));
  });

  it("is null when no median exists (no U1/U2 code has a return and the industry is small)", () => {
    const only = mover("ZZU3", "U3", 30, null);
    expect(relReturn([only], "ZZU3", 5)).toBeNull();
  });

  it("uses the code's own k-session window", () => {
    const codes = industryA();
    const a = relReturns(codes, 5);
    const b = relReturns(codes, 20);
    // the rise sits inside the last 5 sessions, so the 20-session return is the same here
    expect(b.get("ZZA4")).toEqual(a.get("ZZA4"));
    expect(relReturns(codes, 5)).toBe(a); // memoised per context
  });

  it("orders by relative strength", () => {
    const codes = industryA();
    expect(cmpRat(relReturn(codes, "ZZA4", 5)!, relReturn(codes, "ZZA3", 5)!)).toBe(1);
  });
});

describe("turnoverRatio (D-1876)", () => {
  const bars = (n: number, vol: (i: number) => bigint) =>
    makeBars({ n, close: () => DOLLAR, volume: vol });

  it("is the mean of the last 5 sessions over the median of the 60 before them, exactly", () => {
    const b = bars(65, (i) => (i >= 60 ? 300n : 100n));
    expect(turnoverRatio(b)).toEqual(rat("3"));
    const frac = bars(65, (i) => (i === 64 ? 3n : 1n));
    expect(turnoverRatio(frac)).toEqual(rat("1.4"));
  });

  it("uses only the last 65 bars and is robust to a base outlier", () => {
    const b = bars(200, (i) => (i === 100 ? 9_000_000n : i >= 195 ? 200n : 100n));
    expect(turnoverRatio(b)).toEqual(rat("2"));
    const outlier = bars(65, (i) => (i === 10 ? 1_000_000n : i >= 60 ? 200n : 100n));
    expect(turnoverRatio(outlier)).toEqual(rat("2"));
  });

  it("an even base window uses the mean of the two middle volumes", () => {
    const b = bars(65, (i) => (i >= 60 ? 150n : i < 30 ? 100n : 200n));
    expect(turnoverRatio(b)).toEqual(rat("1")); // median (100 + 200) / 2 = 150
  });

  it("is null with fewer than 65 bars", () => {
    expect(turnoverRatio(bars(64, () => 100n))).toBeNull();
    expect(turnoverRatio([])).toBeNull();
  });

  it("is null when the median volume is zero", () => {
    const b = bars(65, (i) => (i >= 60 ? 500n : i % 2 === 0 ? 0n : 100n));
    // 30 zeros and 30 hundreds: median (0 + 100) / 2 = 50, not zero -> a ratio
    expect(turnoverRatio(b)).toEqual(rat("10"));
    const zero = bars(65, (i) => (i >= 60 ? 500n : i < 40 ? 0n : 100n));
    expect(turnoverRatio(zero)).toBeNull();
  });
});
