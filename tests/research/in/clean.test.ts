// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  BREAK_EXCLUDE_SESSIONS,
  cleanEntity,
  cleanPanel,
  LIQUID_MEDIAN_VALUE_INR,
  LISTED_MIN_DAYS,
  MIN_HISTORY_ROWS,
  rowAt,
  rowAtOrBefore,
} from "@/lib/research/in/clean";
import { path, synthDates, synthEntity } from "./synth";

const N = 620;
const dates = synthDates(900);

describe("adjustment chain", () => {
  it("removes a planted 1:2 split (PREVCLOSE halves) so the adjusted series is continuous", () => {
    const base = path(N, 100, 0, 0.003);
    const closes = base.map((c, i) => (i >= 300 ? c * 0.5 : c));
    const raw = synthEntity({ id: "S", closes, prev: { 300: base[299]! * 0.5 } });
    const e = cleanEntity(raw, dates);
    expect(e.event[300]).toBe(1);
    expect(e.event.reduce((a, b) => a + b, 0)).toBe(1);
    expect(e.c[299]).toBeCloseTo(base[299]! * 0.5, 9);
    expect(e.c[N - 1]).toBeCloseTo(closes[N - 1]!, 9);
    for (let i = 1; i < N; i++) expect(Math.abs(e.c[i]! / e.c[i - 1]! - 1)).toBeLessThan(0.02);
    expect(e.isBreak.reduce((a, b) => a + b, 0)).toBe(0);
    // opens, highs and lows are on the same basis as the close
    expect(e.o[299]! / e.c[299]!).toBeCloseTo(raw.open[299]! / closes[299]!, 9);
    expect(e.h[299]! / e.c[299]!).toBeCloseTo(raw.high[299]! / closes[299]!, 9);
  });

  it("chains two events (a bonus 1:4 then a split 1:5)", () => {
    const base = path(N, 100, 0, 0.003);
    const closes = base.map((c, i) => c * (i >= 200 ? 0.8 : 1) * (i >= 400 ? 0.2 : 1));
    const e = cleanEntity(
      synthEntity({
        id: "B",
        closes,
        prev: { 200: base[199]! * 0.8, 400: base[399]! * 0.8 * 0.2 },
      }),
      dates,
    );
    expect(e.event[200]! + e.event[400]!).toBe(2);
    expect(e.c[0]).toBeCloseTo(base[0]! * 0.8 * 0.2, 9);
    for (let i = 1; i < N; i++) expect(Math.abs(e.c[i]! / e.c[i - 1]! - 1)).toBeLessThan(0.02);
  });

  it("ignores a PREVCLOSE gap inside the tolerance (0.3 %)", () => {
    const closes = path(N, 100, 0, 0.003);
    const e = cleanEntity(
      synthEntity({ id: "T", closes, prev: { 300: closes[299]! * 1.003 } }),
      dates,
    );
    expect(e.event[300]).toBe(0);
  });
});

describe("unexplained break", () => {
  const closes = path(N, 100, 0, 0.003).map((c, i) => (i >= 300 ? c * 0.55 : c)); // -45 %, PREVCLOSE not re-based
  const e = cleanEntity(synthEntity({ id: "K", closes }), dates);
  it("flags the break and excludes the share for the fixed number of sessions", () => {
    expect(e.isBreak[300]).toBe(1);
    expect(e.isBreak.reduce((a, b) => a + b, 0)).toBe(1);
    expect(e.excludedByBreak[299]).toBe(0);
    expect(e.excludedByBreak[300]).toBe(1);
    expect(e.excludedByBreak[300 + BREAK_EXCLUDE_SESSIONS - 1]).toBe(1);
    expect(e.excludedByBreak[300 + BREAK_EXCLUDE_SESSIONS]).toBe(0);
  });
  it("restarts the history at the break: not scored again until a full look-back exists", () => {
    expect(e.segStart[N - 1]).toBe(300);
    expect(e.eligible[299]).toBe(1);
    expect(e.eligible[300]).toBe(0);
    expect(e.eligible[300 + MIN_HISTORY_ROWS - 2]).toBe(0);
    expect(e.eligible[300 + MIN_HISTORY_ROWS - 1]).toBe(1);
    expect(e.regimeOk[300 + BREAK_EXCLUDE_SESSIONS]).toBe(1);
  });
  it("a bad factor (PREVCLOSE re-based but the move still beyond the bound) is a break too", () => {
    const base = path(N, 100, 0, 0.003);
    const c2 = base.map((c, i) => (i >= 300 ? c * 0.2 : c));
    const e2 = cleanEntity(
      synthEntity({ id: "K2", closes: c2, prev: { 300: base[299]! * 0.5 } }),
      dates,
    );
    expect(e2.event[300]).toBe(1);
    expect(e2.isBreak[300]).toBe(1);
  });
});

describe("circuit-lock rule", () => {
  const flat100 = Array.from({ length: 10 }, () => 100);
  const lockAt = (
    row: number,
    o: {
      close?: Record<number, number>;
      open?: Record<number, number>;
      high?: Record<number, number>;
      low?: Record<number, number>;
    },
  ): number =>
    cleanEntity(
      synthEntity({
        id: "L",
        closes: flat100.map((c, i) => o.close?.[i] ?? c),
        open: o.open,
        high: o.high,
        low: o.low,
      }),
      dates,
    ).noFill[row]!;

  it("OPEN = HIGH = LOW is a lock in either direction", () => {
    expect(lockAt(5, { open: { 5: 90 }, high: { 5: 90 }, low: { 5: 90 }, close: { 5: 90 } })).toBe(
      1,
    );
  });
  it("open at the previous high and close >= +19.5 % above PREVCLOSE is an upper lock", () => {
    expect(lockAt(5, { high: { 4: 102 }, open: { 5: 102 }, close: { 5: 120 } })).toBe(1);
  });
  it("the same open with a 5 % move is a normal day", () => {
    expect(lockAt(5, { high: { 4: 102 }, open: { 5: 102 }, close: { 5: 105 } })).toBe(0);
  });
  it("open at the previous low and close <= -19.5 % is a lower lock; a -19 % move is not", () => {
    expect(lockAt(5, { low: { 4: 98 }, open: { 5: 98 }, close: { 5: 80 } })).toBe(1);
    expect(lockAt(5, { low: { 4: 98 }, open: { 5: 98 }, close: { 5: 81 } })).toBe(0);
  });
  it("compares on the re-based price when the day carries a factor", () => {
    const closes = [200, 200, 200, 200, 200, 120, 120];
    const mk = (c5: number) =>
      cleanEntity(
        synthEntity({
          id: "F",
          closes: closes.map((c, i) => (i === 5 ? c5 : i > 5 ? c5 : c)),
          prev: { 5: 100 },
          high: { 4: 200 },
          open: { 5: 100 },
        }),
        dates,
      );
    const up = mk(120); // previous high 200 x factor 0.5 = 100 = the open; +20 % on PREVCLOSE 100
    expect(up.event[5]).toBe(1);
    expect(up.noFill[5]).toBe(1);
    expect(mk(105).noFill[5]).toBe(0);
  });
});

describe("liquid universe and floors", () => {
  it("needs the median value, 54 rows, the price floor and a listing age", () => {
    const closes = path(N, 100, 0, 0.002);
    const rich = cleanEntity(synthEntity({ id: "R", closes }), dates);
    expect(rich.liquid[52]).toBe(0);
    expect(rich.liquid[53]).toBe(1);
    const poor = cleanEntity(
      synthEntity({ id: "P", closes, value: LIQUID_MEDIAN_VALUE_INR - 1 }),
      dates,
    );
    expect(poor.liquid.reduce((a, b) => a + b, 0)).toBe(0);
    const cheap = cleanEntity(synthEntity({ id: "C", closes: path(N, 40, 0, 0.002) }), dates);
    expect(cheap.liquid[100]).toBe(1);
    expect(cheap.regimeOk[100]).toBe(0);
    expect(cheap.eligible[N - 1]).toBe(0);
    // listed after the first loaded day: not old until LISTED_MIN_DAYS calendar days have passed
    const young = cleanEntity(
      synthEntity({ id: "Y", closes: path(500, 100, 0, 0.002), start: 10 }),
      dates,
    );
    expect(young.liquid[100]).toBe(0);
    expect(young.liquid[LISTED_MIN_DAYS - 1]).toBe(0);
    expect(young.liquid[LISTED_MIN_DAYS]).toBe(1);
  });
  it("is eligible only after the full look-back", () => {
    const e = cleanEntity(synthEntity({ id: "E", closes: path(N, 100, 0, 0.002) }), dates);
    expect(e.eligible[MIN_HISTORY_ROWS - 2]).toBe(0);
    expect(e.eligible[MIN_HISTORY_ROWS - 1]).toBe(1);
  });
});

describe("panel", () => {
  it("counts events and breaks and finds rows", () => {
    const base = path(N, 100, 0, 0.003);
    const split = synthEntity({
      id: "A",
      closes: base.map((c, i) => (i >= 300 ? c / 2 : c)),
      prev: { 300: base[299]! / 2 },
    });
    const brk = synthEntity({ id: "B", closes: base.map((c, i) => (i >= 300 ? c * 0.5 : c)) });
    const gap = synthEntity({ id: "G", closes: [100, 101, 102, 103], start: 5 });
    const p = cleanPanel({ sessions: dates.slice(0, N), entities: [split, brk, gap] });
    expect(p.factorEvents).toBe(1);
    expect(p.breaks).toBe(1);
    const g = p.entities[2]!;
    expect(rowAt(g, 6)).toBe(1);
    expect(rowAt(g, 4)).toBe(-1);
    expect(rowAtOrBefore(g, 4)).toBe(-1);
    expect(rowAtOrBefore(g, 100)).toBe(3);
  });
});

describe("split / bonus detector (PREVCLOSE is not re-based)", () => {
  const base = path(N, 100, 0, 0.003);
  const mk = (ratio: number, qtyMul: number, opts: { closeMul?: number; prev?: boolean } = {}) => {
    const closes = base.map((c, i) => (i >= 300 ? c * (opts.closeMul ?? ratio) : c));
    const qty = Object.fromEntries(
      Array.from({ length: N }, (_, i) => [i, i >= 300 ? 1_000_000 * qtyMul : 1_000_000]),
    );
    return cleanEntity(
      synthEntity({
        id: "D",
        closes,
        qty,
        open: { 300: base[299]! * ratio },
        prev: opts.prev ? { 300: base[299]! * ratio } : undefined,
      }),
      dates,
    );
  };
  it("confirms a 1:2 split, a 1:4 bonus and a 5:1 consolidation and removes them from the series", () => {
    for (const [ratio, q] of [
      [0.5, 2],
      [0.8, 1.25],
      [5, 0.2],
    ] as const) {
      const e = mk(ratio, q);
      expect(e.split[300], String(ratio)).toBe(1);
      expect(e.isBreak[300]).toBe(0);
      expect(e.c[299]).toBeCloseTo(base[299]! * ratio, 9);
      for (let i = 1; i < N; i++) expect(Math.abs(e.c[i]! / e.c[i - 1]! - 1)).toBeLessThan(0.02);
    }
  });
  it("leaves a gap without the quantity change a split brings as a break", () => {
    const e = mk(0.5, 0.9);
    expect(e.split[300]).toBe(0);
    expect(e.isBreak[300]).toBe(1);
  });
  it("leaves a demerger-like day (close well off the open ratio) as a break", () => {
    const e = mk(0.5, 2.5, { closeMul: 0.57 });
    expect(e.split[300]).toBe(0);
    expect(e.isBreak[300]).toBe(1);
  });
  it("never adjusts a day PREVCLOSE already re-based", () => {
    const e = mk(0.5, 2, { prev: true });
    expect(e.event[300]).toBe(1);
    expect(e.split[300]).toBe(0);
    expect(e.isBreak[300]).toBe(0);
  });
  it("does not fire on a ratio away from the list", () => {
    const e = mk(0.6, 1.67, { closeMul: 0.6 });
    expect(e.split[300]).toBe(0);
    expect(e.isBreak[300]).toBe(1);
  });
});

describe("funds are out of the universe", () => {
  it("an INF ISIN is liquid by value but never eligible or a regime member", () => {
    const closes = path(N, 100, 0, 0.002);
    const fund = cleanEntity(synthEntity({ id: "INF204KB14I2", closes }), dates);
    const share = cleanEntity(synthEntity({ id: "INE002A01018", closes }), dates);
    expect(fund.fund).toBe(true);
    expect(share.fund).toBe(false);
    expect(fund.liquid[N - 1]).toBe(1);
    expect(fund.regimeOk[N - 1]).toBe(0);
    expect(fund.eligible[N - 1]).toBe(0);
    expect(share.eligible[N - 1]).toBe(1);
  });
});
