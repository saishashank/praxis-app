// @vitest-environment node
// D-1871: replay scorecard of stop and hold-band variants (offline, no live change). `current` must equal the
// SL.v1 evidence trades; each variant exits where expected on hand-built bars; no look-ahead; deterministic.
import { describe, expect, it } from "vitest";
import { getCostProfile } from "@/lib/arena/costs";
import { isTradingDay } from "@/lib/data/calendar";
import type { DayBar } from "@/lib/picks/shortlist";
import { shortlistEvidenceFromBars } from "@/lib/picks/shortlistLoad";
import type { Tier } from "@/lib/picks/types";
import {
  replayVariant,
  stopVariants,
  stopVariantTrades,
  type ReplayContext,
  type ReplayEntry,
} from "@/lib/scorecard/stopVariants";

const M = 1_000_000;
const m = (x: number) => BigInt(Math.round(x * M));
const START = Date.parse("2025-01-01T00:00:00Z");
const day = (i: number) => new Date(START + i * 86_400_000).toISOString().slice(0, 10);

function bar(i: number, o: number, h: number, l: number, c: number): DayBar {
  return {
    d: day(i),
    openMicro: m(o),
    highMicro: m(h),
    lowMicro: m(l),
    closeMicro: m(c),
    volume: 100_000,
  };
}

// decision at index 0 (close 10); entry at the open of index 1 (10); ATR 0.2 -> SL.v1 stop 9.6
const ctx = (rank: ReadonlySet<string> = new Set()): ReplayContext => ({
  profile: getCostProfile("P5"),
  advMicro: 10_000_000_000_000n,
  lastD: day(500),
  rankedAt: () => rank,
});
const entry = (bars: DayBar[]): ReplayEntry => ({
  code: "ZZ1",
  bars,
  i: 0,
  atr: 0.2,
  stopMicro: m(9.6),
});

// a trend then a drop: rises 10 -> 11.4 over 14 sessions, then falls hard
function trendThenDrop(): DayBar[] {
  const out: DayBar[] = [bar(0, 10, 10.1, 9.9, 10)];
  for (let k = 1; k <= 14; k += 1) {
    const c = 10 + 0.1 * k;
    out.push(bar(k, k === 1 ? 10 : c - 0.02, c + 0.05, c - 0.05, c));
  }
  out.push(bar(15, 11.4, 11.4, 10.7, 10.8)); // low 10.7: below the atr3_trail stop 11.4 - 0.6 = 10.8
  for (let k = 16; k < 60; k += 1) out.push(bar(k, 9, 9.1, 8.9, 9));
  return out;
}

function choppy(): DayBar[] {
  const out: DayBar[] = [bar(0, 10, 10.1, 9.9, 10)];
  for (let k = 1; k < 60; k += 1) {
    const c = 10 + (k % 2 === 0 ? 0.15 : -0.15);
    out.push(bar(k, 10, c + 0.1, c - 0.1, c));
  }
  return out;
}

describe("replayVariant (D-1871)", () => {
  it("trend then a drop: the trailing stop exits high, the fixed stops exit at the stop", () => {
    const bars = trendThenDrop();
    const trail = replayVariant(entry(bars), "atr3_trail", ctx());
    expect(trail).not.toBe("open");
    expect(trail).not.toBeNull();
    if (typeof trail === "string" || trail === null) return;
    // close high 11.4 at k = 14 -> trail 10.8 from k = 15; the bar 15 low 10.7 stops it at 10.8
    expect(trail.exitD).toBe(day(15));
    expect(trail.stopped).toBe(true);
    expect(trail.netPpm).toBeGreaterThan(50_000);

    const cur = replayVariant(entry(bars), "current", ctx());
    if (typeof cur === "string" || cur === null) throw new Error("current");
    expect(cur.exitD).toBe(day(16)); // gap down to 9 at k = 16 fills at the open
    expect(cur.stopped).toBe(true);
    expect(cur.netPpm).toBeLessThan(-80_000);

    const a2 = replayVariant(entry(bars), "atr2", ctx());
    if (typeof a2 === "string" || a2 === null) throw new Error("atr2");
    expect(a2.exitD).toBe(day(16));
    // atr2 initial stop = buy 10 - 0.4 = 9.6 -> distance 4 %; atr3 = 6 %
    expect(a2.stopPpm).toBe(40_000);
    const a3 = replayVariant(entry(bars), "atr3", ctx());
    if (typeof a3 === "string" || a3 === null) throw new Error("atr3");
    expect(a3.stopPpm).toBe(60_000);
  });

  it("choppy series: the 3 x ATR stop is not hit, the time stop closes it; the 2 x ATR stop is", () => {
    const bars = choppy().map((b, k) => (k === 1 ? { ...b, lowMicro: m(9.55) } : b));
    const a2 = replayVariant(entry(bars), "atr2", ctx());
    const a3 = replayVariant(entry(bars), "atr3", ctx());
    if (typeof a2 === "string" || a2 === null) throw new Error("atr2");
    if (typeof a3 === "string" || a3 === null) throw new Error("atr3");
    expect(a2.stopped).toBe(true); // 9.6 hit by 9.55
    expect(a2.hold).toBe(1);
    expect(a3.stopped).toBe(false); // stop 9.4 not hit
    expect(a3.hold).toBe(20);
  });

  it("band: held at the time stop while still ranked, once only; sold when not ranked", () => {
    const bars = choppy();
    const plain = replayVariant(entry(bars), "band", ctx());
    if (typeof plain === "string" || plain === null) throw new Error("plain");
    expect(plain.hold).toBe(20);
    const held = replayVariant(entry(bars), "band", ctx(new Set(["ZZ1"])));
    if (typeof held === "string" || held === null) throw new Error("held");
    expect(held.hold).toBe(40); // extended once by the original hold, then sold even though still ranked
  });

  it("no look-ahead: appending future bars does not change an earlier exit", () => {
    const bars = trendThenDrop();
    const longer = [...bars, bar(60, 50, 60, 1, 5)];
    for (const v of ["current", "atr2", "atr3", "atr3_trail", "band"] as const) {
      expect(replayVariant(entry(longer), v, ctx())).toEqual(replayVariant(entry(bars), v, ctx()));
    }
  });

  it("a trade still open at lastD is not counted", () => {
    const r = replayVariant(entry(choppy()), "atr3", { ...ctx(), lastD: day(5) });
    expect(r).toBe("open");
  });
});

function trendBars(n: number, g: number, phase = 0): DayBar[] {
  return Array.from({ length: n }, (_, i) => {
    const c = 10 * (1 + g) ** i * (1 + 0.01 * Math.sin(i / 3 + phase));
    return bar(i, c * 0.998, c * 1.015, c * 0.985, c);
  });
}
const N = 340;
const codes = ["ZZUP0", "ZZUP1", "ZZUP2", "ZZUP3", "ZZUP4", "ZZUP5"];
const base = {
  codes,
  tierOf: new Map<string, Tier>(codes.map((c) => [c, "U1"])),
  bars: new Map(codes.map((c, k) => [c, trendBars(N, 0.004 - k * 0.0003, k)])),
  indexBars: [],
  calendar: [],
};

describe("stopVariants over the rule's own selection (D-1871)", () => {
  it("`current` reproduces the SL.v1 evidence trades exactly", () => {
    const ev = shortlistEvidenceFromBars({
      lastD: day(N - 1),
      tierOf: base.tierOf,
      codes: base.codes,
      bars: base.bars,
    }).filter((t) => isTradingDay(t.d, []));
    const cur = stopVariantTrades({ ...base, lastD: day(N - 1) }).trades.current;
    expect(ev.length).toBeGreaterThan(30);
    expect(
      cur.map((t) => ({
        d: t.d,
        code: t.code,
        netPpm: t.netPpm,
        hold: t.hold,
        stopPpm: t.stopPpm,
      })),
    ).toEqual(
      ev.map((t) => ({ d: t.d, code: t.code, netPpm: t.netPpm, hold: t.hold, stopPpm: t.stopPpm })),
    );
  });

  it("is deterministic and splits by regime; band never trades more than current", () => {
    const cut = day(270);
    const regimeByDay = new Map<string, string>();
    for (let i = 0; i < N; i++) regimeByDay.set(day(i), day(i) >= cut ? "RISK-OFF" : "RISK-ON");
    const a = stopVariants({ ...base, regimeByDay });
    const b = stopVariants({ ...base, regimeByDay });
    expect(a).toEqual(b);
    for (const v of Object.values(a.variants)) {
      expect(v.riskOff.n + v.rest.n).toBe(v.all.n);
    }
    expect(a.sessions.riskOff + a.sessions.rest).toBe(a.sessions.all);
    expect(a.variants.band.all.n).toBeLessThanOrEqual(a.variants.current.all.n);
    expect(a.variants.current.all.turnoverPer100).toBeGreaterThan(0);
  });
});
