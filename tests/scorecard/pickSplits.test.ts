// @vitest-environment node
// D-1885: pick splitters (buckets, hit rate vs base, Welch t) and the named research-round-3 splits.
import { describe, expect, it } from "vitest";
import {
  byOvernightShare,
  f3ByCluster,
  f3ByRunUp,
  f4ByNews,
  f4ByPriceFloor,
  f4ByTier,
  overnightIntraday,
  preAnnouncementRunUp,
  quantile,
  splitOutcomes,
  welchT,
  type F3Row,
  type F4Row,
} from "@/lib/scorecard/pickSplits";

const M = 1_000_000n;

describe("welchT", () => {
  it("known answer", () => {
    const a = [1, 2, 3, 4, 5];
    const b = [3, 4, 5, 6, 7];
    const w = welchT(a, b)!;
    // means 3 and 5, both variances 2.5 -> se2 = 1, t = -2, df = 8
    expect(w.t).toBeCloseTo(-2, 12);
    expect(w.df).toBeCloseTo(8, 12);
    expect(w.diffPpm).toBe(-2);
    expect(w.p).toBeGreaterThan(0.07);
    expect(w.p).toBeLessThan(0.1); // two-sided p of t=-2, df 8 is about 0.0805
  });
  it("is null for tiny or zero-variance samples", () => {
    expect(welchT([1], [1, 2])).toBeNull();
    expect(welchT([1, 1], [2, 2])).toBeNull();
  });
});

describe("splitOutcomes", () => {
  it("gives n, mean, median, hit rate and hit minus base per bucket", () => {
    const rows = [
      { retPpm: 100, k: "a" },
      { retPpm: 300, k: "a" },
      { retPpm: -200, k: "b" },
      { retPpm: 400, k: "b" },
      { retPpm: -100, k: "b" },
      { retPpm: 50, k: "x" },
    ];
    const r = splitOutcomes("t", rows, (x) => (x.k === "x" ? null : x.k));
    expect(r.unplaced).toBe(1);
    expect(r.n).toBe(5);
    expect(r.baseHitRate).toBeCloseTo(4 / 6, 12); // base over all rows given
    const a = r.buckets.find((b) => b.key === "a")!;
    const b = r.buckets.find((x) => x.key === "b")!;
    expect(a).toMatchObject({ n: 2, meanPpm: 200, medianPpm: 200, hitRate: 1 });
    expect(a.hitMinusBase).toBeCloseTo(1 - 4 / 6, 12);
    expect(b).toMatchObject({ n: 3, medianPpm: -100 });
    expect(b.meanPpm).toBeCloseTo(100 / 3, 12);
    expect(b.hitRate).toBeCloseTo(1 / 3, 12);
    expect(r.pairs).toHaveLength(1);
    expect(r.pairs[0]).toMatchObject({ a: "a", b: "b" });
  });
  it("accepts an explicit base rate and an empty input", () => {
    const r = splitOutcomes("t", [{ retPpm: 1 }], () => "a", 0.25);
    expect(r.buckets[0]!.hitMinusBase).toBeCloseTo(0.75, 12);
    const e = splitOutcomes("t", [], () => "a");
    expect(e.buckets).toEqual([]);
    expect(e.baseHitRate).toBe(0);
  });
});

function f4(ret: number, tier: string, news: boolean, price: bigint): F4Row {
  return { retPpm: ret, tier, newsOnDropDay: news, entryPriceMicro: price };
}

describe("F4 splitters", () => {
  const rows = [
    f4(100, "U1", false, M),
    f4(200, "U1", true, M / 4n),
    f4(-50, "U2", false, M / 2n),
    f4(300, "U3", false, M / 10n),
    f4(-300, "U3", true, 2n * M),
  ];
  it("by tier", () => {
    const r = f4ByTier(rows);
    expect(r.buckets.map((b) => `${b.key}:${b.n}`)).toEqual(["U1:2", "U2:1", "U3:2"]);
    expect(r.pairs).toHaveLength(3);
  });
  it("by news state", () => {
    const r = f4ByNews(rows);
    expect(r.buckets.find((b) => b.key === "news")!.n).toBe(2);
    expect(r.buckets.find((b) => b.key === "no_news")!.n).toBe(3);
  });
  it("by price floor: A$0.50 itself is at or above", () => {
    const r = f4ByPriceFloor(rows);
    expect(r.buckets.find((b) => b.key === "below_0.50")!.n).toBe(2); // 0.25 and 0.10
    expect(r.buckets.find((b) => b.key === "at_or_above_0.50")!.n).toBe(3); // 1.00, 0.50, 2.00
  });
});

describe("F3 splitters", () => {
  it("preAnnouncementRunUp is the stock return minus the index return over 5 sessions", () => {
    const stock = [100n, 100n, 100n, 100n, 100n, 100n, 120n, 130n].map((v) => v * M);
    const index = [100n, 100n, 100n, 100n, 100n, 100n, 110n, 110n].map((v) => v * M);
    // day0 = 7: from = 1, to = 6 -> stock +20 %, index +10 %
    expect(preAnnouncementRunUp(stock, index, 7)).toBeCloseTo(0.1, 12);
    expect(Number.isNaN(preAnnouncementRunUp(stock, index, 3))).toBe(true);
    expect(Number.isNaN(preAnnouncementRunUp([0n, 1n, 1n, 1n, 1n, 1n, 1n], index, 6))).toBe(true);
  });
  it("top quintile of run-up vs the rest; unknown run-ups are unplaced", () => {
    const rows: F3Row[] = Array.from({ length: 10 }, (_, i) => ({
      retPpm: i < 2 ? -100 : 100,
      runUp: i / 10,
      announcementsDay0: 1,
    }));
    rows.push({ retPpm: 5, runUp: NaN, announcementsDay0: 1 });
    const r = f3ByRunUp(rows);
    expect(r.unplaced).toBe(1);
    const top = r.buckets.find((b) => b.key === "top_quintile")!;
    expect(top.n).toBe(2);
    expect(r.buckets.find((b) => b.key === "rest")!.n).toBe(8);
  });
  it("clustered when 3 or more announcements on day 0", () => {
    const rows: F3Row[] = [1, 2, 3, 5].map((c) => ({
      retPpm: c * 10,
      runUp: 0,
      announcementsDay0: c,
    }));
    const r = f3ByCluster(rows);
    expect(r.buckets.find((b) => b.key === "clustered")!.n).toBe(2);
    expect(r.buckets.find((b) => b.key === "single")!.n).toBe(2);
  });
});

describe("overnight vs intraday", () => {
  const px = (xs: number[]): bigint[] => xs.map((v) => BigInt(Math.round(v * 1_000_000)));
  it("splits the log return into close-to-open and open-to-close sums", () => {
    // session 0: open 10 close 10; session 1: open 11 close 11; session 2: open 12.1 close 12.1
    const row = {
      retPpm: 0,
      opensMicro: px([10, 11, 12.1]),
      closesMicro: px([10, 11, 12.1]),
      entryIdx: 0,
      exitIdx: 2,
    };
    const d = overnightIntraday(row)!;
    expect(d.intraday).toBeCloseTo(0, 12);
    expect(d.overnight).toBeCloseTo(Math.log(12.1 / 10), 12);
  });
  it("overnight plus intraday equals the total log return from entry open to exit close", () => {
    const row = {
      retPpm: 0,
      opensMicro: px([10, 10.5, 10.2]),
      closesMicro: px([10.4, 10.1, 11]),
      entryIdx: 0,
      exitIdx: 2,
    };
    const d = overnightIntraday(row)!;
    expect(d.overnight + d.intraday).toBeCloseTo(Math.log(11 / 10), 12);
  });
  it("returns null for bad indices or bars; buckets rows by what led", () => {
    const base = { retPpm: 1, opensMicro: px([10, 11]), closesMicro: px([10, 11]) };
    expect(overnightIntraday({ ...base, entryIdx: 1, exitIdx: 0 })).toBeNull();
    expect(overnightIntraday({ ...base, entryIdx: 0, exitIdx: 5 })).toBeNull();
    expect(
      overnightIntraday({ ...base, opensMicro: [0n, 1n], entryIdx: 0, exitIdx: 1 }),
    ).toBeNull();
    const overnightLed = { ...base, entryIdx: 0, exitIdx: 1 };
    const intradayLed = {
      retPpm: -1,
      opensMicro: px([10, 10]),
      closesMicro: px([11, 11]),
      entryIdx: 0,
      exitIdx: 1,
    };
    const bad = { ...base, entryIdx: 3, exitIdx: 4 };
    const r = byOvernightShare([overnightLed, intradayLed, bad]);
    expect(r.unplaced).toBe(1);
    expect(r.buckets.map((b) => b.key)).toEqual(["intraday_led", "overnight_led"]);
  });
});

describe("quantile", () => {
  it("interpolates", () => {
    expect(quantile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(quantile([1, 2], 0.5)).toBe(1.5);
    expect(Number.isNaN(quantile([], 0.5))).toBe(true);
  });
});
