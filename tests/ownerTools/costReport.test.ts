// @vitest-environment node
// D-1920: fee arithmetic, note tags, the auction match and the quoted spread, on planted fills only.
import { describe, expect, it } from "vitest";
import {
  auctionMatch,
  feeCheck,
  feeLine,
  feeTable,
  isAuctionMatch,
  placeboRates,
  spreadReport,
  tickSharePct,
  type AuctionFill,
  type QuotedFill,
} from "@/lib/ownerTools/tradeLog/costReport";
import { parseNoteTags } from "@/lib/ownerTools/tradeLog/parse";
import type { LogTrade } from "@/lib/ownerTools/tradeLog/match";

describe("C0 arithmetic", () => {
  it("is the P6 table", () => {
    expect(feeTable().map((l) => [l.feeSideMicro, l.roundTripPct.toFixed(2)])).toEqual([
      [1_000_000n, "0.40"],
      [1_000_000n, "0.20"],
      [1_000_000n, "0.10"],
      [1_500_000n, "0.06"],
      [3_000_000n, "0.06"],
    ]);
    expect(feeLine(3_000_000_000n).feeSideMicro).toBe(1_000_000n);
    expect(tickSharePct(46_800_000n)).toBeCloseTo((0.01 / 46.8) * 100, 6);
  });
});

describe("note tags", () => {
  it("reads the tags and a quote", () => {
    expect(parseNoteTags("#open bid=10.00 ask=10.02, t=9:55")).toEqual({
      open: true,
      mkt: false,
      lim: false,
      bidMicro: 10_000_000n,
      askMicro: 10_020_000n,
      time: "09:55",
    });
    expect(parseNoteTags("#MKT #lim").mkt).toBe(true);
    expect(parseNoteTags("#opening").open).toBe(false);
  });

  it("needs both sides of a sane quote", () => {
    for (const n of ["bid=10", "ask=10", "bid=10 ask=9", "bid=0 ask=1", null, "rebid=1 task=2"]) {
      expect(parseNoteTags(n).bidMicro).toBeNull();
    }
  });
});

const day = (i: number): string => `2027-01-${String(i + 1).padStart(2, "0")}`;
const fill = (i: number, over: Partial<AuctionFill> = {}): AuctionFill => {
  const price = 10_000_000n + BigInt(i) * 100_000n;
  return {
    id: i,
    code: `ZZ${i % 6}`,
    d: day(i),
    qty: 100n,
    priceMicro: price,
    feesMicro: 1_000_000n,
    openMicro: price,
    nearby: [1, 2, 3, 4].map((k) => ({ d: day(i + k), openMicro: price + BigInt(k) * 50_000n })),
    ...over,
  };
};
const fills = (n: number, missAt: number[] = []): AuctionFill[] =>
  Array.from({ length: n }, (_, i) => fill(i, missAt.includes(i) ? { openMicro: 1_000_000n } : {}));

describe("C1 auction match", () => {
  it("waits for ten buys on five companies and five sessions", () => {
    expect(auctionMatch(fills(9)).state).toBe("waiting");
    const oneCode = fills(10).map((f) => ({ ...f, code: "ZZ" }));
    expect(auctionMatch(oneCode).state).toBe("waiting");
  });

  it("passes on 10 of 10, never saying the cost is measured", () => {
    const r = auctionMatch(fills(10));
    expect(r.state).toBe("pass");
    expect(r.text).toContain("(10 of 10)");
    expect(r.text).toContain("Those buys cost the fee.");
    expect(r.text.toLowerCase()).not.toContain("cost measured");
    expect(r.placeboMax).toBe(0);
  });

  it("allows one miss only as 21 of the first 22", () => {
    expect(auctionMatch(fills(10, [3])).state).toBe("waiting");
    const r = auctionMatch(fills(22, [3]));
    expect([r.state, r.matched, r.n]).toEqual(["pass", 21, 22]);
  });

  it("fails on two misses, or one fee off by more than 5 cents", () => {
    expect(auctionMatch(fills(10, [1, 2])).state).toBe("fail");
    expect(auctionMatch(fills(22, [1, 20])).state).toBe("fail");
    const bad = fills(10);
    bad[0] = { ...bad[0]!, feesMicro: 1_060_000n };
    expect(auctionMatch(bad).state).toBe("fail");
    expect(isAuctionMatch({ ...fill(0), feesMicro: 1_020_000n })).toBe(false);
    expect(isAuctionMatch({ ...fill(0), openMicro: null })).toBe(false);
  });

  it("is inconclusive when the placebo sessions match too", () => {
    const flat = fills(10).map((f) => ({
      ...f,
      nearby: [{ d: day(20), openMicro: f.priceMicro }],
    }));
    expect(auctionMatch(flat).state).toBe("inconclusive");
    expect(placeboRates([])).toEqual([]);
    expect(placeboRates([{ ...fill(0), nearby: [] }])[0]).toBe(0);
  });

  it("withdraws the label when the last 20 fall below 80 percent", () => {
    expect(auctionMatch(fills(40, [20, 21, 22, 23, 24])).state).toBe("withdrawn");
  });
});

describe("C2 quoted spread", () => {
  const quoted = (i: number, halfBp: number): QuotedFill => {
    const noise = (i % 5) - 2; // +/- 2 bp of noise, mean zero
    const mid = 10_000_000n;
    const off = BigInt((halfBp + noise) * 1000);
    return {
      side: i % 2 === 0 ? "buy" : "sell",
      tier: "U1",
      priceMicro: i % 2 === 0 ? mid + off : mid - off,
      bidMicro: mid - 10_000n,
      askMicro: mid + 10_000n,
    };
  };
  const many = (n: number, halfBp: number) =>
    Array.from({ length: n }, (_, i) => quoted(i, halfBp));

  it("recovers a planted 20 bp shortfall within 2 bp", () => {
    const r = spreadReport(many(40, 20));
    expect(r.all.halfSpread! * 1e4).toBeGreaterThan(18);
    expect(r.all.halfSpread! * 1e4).toBeLessThan(22);
    expect(r.buys.n + r.sells.n).toBe(40);
    expect(r.tiers[0]!.tier).toBe("U1");
    expect(r.roundTrip!.stress).toBeCloseTo(2 * r.roundTrip!.mean, 10);
    expect([r.alarm, r.lowCost]).toEqual([false, false]);
  });

  it("gives no verdict below 20 quoted fills", () => {
    const r = spreadReport(many(19, 100));
    expect([r.verdictReady, r.alarm]).toEqual([false, false]);
    expect(spreadReport([]).all.halfSpread).toBeNull();
    expect(spreadReport(many(1, 5)).all.lower).toBeNull();
  });

  it("raises the cost alarm above 0.80 percent and flags a cheap round trip", () => {
    expect(spreadReport(many(30, 60)).alarm).toBe(true);
    expect(spreadReport(many(30, 5)).lowCost).toBe(true);
  });
});

describe("fee check", () => {
  it("counts fills within one cent of the calculated fee", () => {
    const t = (fees: bigint): LogTrade => ({
      id: 1,
      market: "AU",
      code: "ZZ",
      side: "sell",
      d: "2027-01-04",
      qty: 100n,
      priceMicro: 10_000_000n,
      feesMicro: fees,
      note: null,
      source: "typed",
      voidReason: null,
    });
    expect(feeCheck([t(1_000_000n), t(5_000_000n)])).toEqual({ n: 2, matched: 1 });
  });
});
