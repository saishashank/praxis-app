// D-1917, D-1918: the pure pieces of the pick card: price-grid stop, data faults, usual swing, the move rate, the
// Owner's loss brake and the limits form.
import { describe, expect, it } from "vitest";
import {
  adjustedCloses,
  basketVol,
  dataFault,
  expectedExDividend,
  moveInTen,
  pctText,
  stopOnGrid,
  stopTicks,
  swingPercent,
  verifiedLine,
  volOf,
} from "@/lib/ownerTools/preTrade";
import {
  atPositionLimit,
  bookOf,
  brakeFired,
  lossMicro,
  parseLimitsForm,
} from "@/lib/ownerTools/limits";
import { meanPairCorrelation } from "@/lib/ownerTools/pickChecks";
import { nightLabel, pageGates } from "@/lib/ownerTools/pickCard";
import { NO_LIMITS, parseOwnerLimits } from "@/lib/preferences/ownerLimits";
import { TICK_TABLE } from "@/lib/money/tick";
import { currencyFormatFor } from "@/lib/view/format";
import { makeRational } from "@/lib/money/rational";
import type { LogTrade } from "@/lib/ownerTools/tradeLog/match";
import { COMPLETE } from "./checksWorld";

const day = (i: number) =>
  new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
const closes = (n: number, f: (i: number) => number) =>
  Array.from({ length: n }, (_, i) => ({ d: day(i), closeMicro: BigInt(Math.round(f(i) * 1e6)) }));
const zig = (i: number) => (i % 2 === 0 ? 10 : 10.2);

describe("price grid", () => {
  it("rounds a stop down onto the tick grid and counts ticks", () => {
    expect(stopOnGrid(9_204_000n, TICK_TABLE)).toBe(9_200_000n);
    expect(stopOnGrid(1_003_000n, TICK_TABLE)).toBe(1_000_000n);
    expect(stopTicks(10_050_000n, 9_200_000n, TICK_TABLE)).toBe(85n);
    expect(pctText(1n, 3n, 2)).toBe("33.33");
    expect(pctText(1n, 3n, 0)).toBe("33");
    expect(pctText(1n, 0n, 2)).toBe("0.00");
  });
});

describe("data faults (G3b)", () => {
  const bars = (f: (i: number) => number) =>
    Array.from({ length: 40 }, (_, i) => ({ d: day(i), c: f(i), v: 1000 }));
  it("needs the bar of the night", () => {
    expect(dataFault([], undefined, day(39))).toEqual({ kind: "missing", on: day(39) });
    expect(dataFault(bars(zig), undefined, day(41))?.kind).toBe("missing");
    expect(dataFault(bars(zig), undefined, day(39))).toBeNull();
  });
  it("catches a 4-fold jump whatever the volume, unless a recorded share action explains it", () => {
    const jumped = bars((i) => (i < 30 ? 10 : 40));
    expect(dataFault(jumped, undefined, day(39))).toEqual({ kind: "jump", on: day(30) });
    expect(
      dataFault(jumped, [{ exDate: day(30), ratio: makeRational(1n, 4n) }], day(39)),
    ).toBeNull();
    expect(
      dataFault(
        bars((i) => (i < 30 ? 40 : 10)),
        undefined,
        day(39),
      )?.kind,
    ).toBe("jump");
  });
});

describe("usual swing and move rate", () => {
  it("adjusts closes for a share action before measuring volatility", () => {
    // a 2:1 consolidation at day 60: raw prices double, the adjusted series does not
    const raw = closes(90, (i) => (i < 60 ? zig(i) : zig(i) * 2));
    const adjusted = adjustedCloses(raw, [{ exDate: day(60), ratio: makeRational(1n, 2n) }]);
    expect(volOf(adjusted)!).toBeLessThan(volOf(raw)! / 3);
    expect(adjustedCloses(raw, [])).toEqual(raw);
    expect(volOf(closes(30, zig))).toBeNull();
    expect(volOf(closes(90, () => 5))).toBeNull();
  });
  it("uses q x sigma x sqrt(20), and the band of k for the rate", () => {
    expect(swingPercent(1, 0.02)).toBe(9);
    const v = { edge1: 0.5, edge2: 1, rate1: 0.8, rate2: 0.6, rate3: 0.4 };
    // sigma 2 % a day: sqrt(20) x 0.02 = 0.0894; a 3 % distance is k 0.34, 6 % is 0.67, 10 % is 1.12
    expect(moveInTen(100n, 97n, 0.02, v)).toBe(8);
    expect(moveInTen(100n, 94n, 0.02, v)).toBe(6);
    expect(moveInTen(100n, 90n, 0.02, v)).toBe(4);
    expect(moveInTen(100n, 100n, 0.02, v)).toBeNull();
    expect(moveInTen(100n, 90n, 0.02, {})).toBeNull();
    expect(moveInTen(100n, 90n, 0.02, undefined)).toBeNull();
  });
  it("needs the same 61 sessions for every basket member", () => {
    const a = closes(90, zig);
    expect(basketVol([a, a])!).toBeGreaterThan(0);
    expect(basketVol([a, closes(70, zig)])).toBeNull();
    expect(basketVol([a.slice(0, 20)])).toBeNull();
    expect(basketVol([])).toBeNull();
    expect(meanPairCorrelation([a, a])!).toBeCloseTo(1, 6);
    expect(meanPairCorrelation([a, closes(90, () => 3)])).toBeNull();
    expect(meanPairCorrelation([a])).toBeNull();
  });
});

it("expects last year's ex-date plus a year inside the window only", () => {
  expect(expectedExDividend(["2025-10-29"], "2026-10-19", "2026-11-16")).toBe("2026-10-29");
  expect(expectedExDividend(["2025-09-01"], "2026-10-19", "2026-11-16")).toBeNull();
});

it("a verified line needs its key, a PASS and no latch", () => {
  const pass = [
    {
      test: "T2",
      measure: null,
      claim: "range" as const,
      preregSha256: "x",
      window: "W1",
      verdict: "PASS" as const,
      lookedOn: "2026-01-01",
    },
  ];
  const latched = new Map([
    ["risk-range" as const, { id: "risk-range" as const, setOn: "2026-01-01" }],
  ]);
  expect(verifiedLine(true, "T2", "risk-range", new Map(), pass)).toBe(pass[0]);
  expect(verifiedLine(false, "T2", "risk-range", new Map(), pass)).toBeNull();
  expect(verifiedLine(true, "T2", "risk-range", latched, pass)).toBeNull();
  expect(verifiedLine(true, "T2", null, latched, [])).toBeNull();
});

const trade = (
  id: number,
  side: "buy" | "sell",
  d: string,
  qty: bigint,
  price: bigint,
  fees = 0n,
  voided: string | null = null,
): LogTrade => ({
  id,
  market: "AU",
  code: "ZZ",
  side,
  d,
  qty,
  priceMicro: price,
  feesMicro: fees,
  note: null,
  source: "typed",
  voidReason: voided,
});

describe("the Owner's own limits", () => {
  it("adds the realised result of sales since the date to the open result, fees included", () => {
    const log = [
      trade(1, "buy", "2026-01-01", 10n, 100n, 10n),
      trade(2, "sell", "2026-01-02", 4n, 90n, 2n), // before the date: not counted
      trade(3, "sell", "2026-02-02", 3n, 80n, 1n),
      trade(4, "buy", "2026-02-03", 5n, 500n, 0n, "typo"),
      trade(5, "sell", "2026-02-04", 99n, 80n), // only the 3 left are matched
    ];
    const book = bookOf(log, "2026-02-01", "2026-03-01");
    expect(book.trades).toBe(4);
    expect(book.open).toEqual([]);
    expect(book.realisedMicro).toBeLessThan(0n);
    expect(lossMicro(book, new Map()).loss).toBe(-book.realisedMicro);
  });
  it("re-bases held shares for a share action, and counts unpriced positions", () => {
    const rebases = new Map([["ZZ", [{ exDate: "2026-02-01", ratio: makeRational(1n, 2n) }]]]);
    const book = bookOf(
      [trade(1, "buy", "2026-01-01", 10n, 100n)],
      "2026-01-01",
      "2026-03-01",
      rebases,
    );
    expect(book.open).toEqual([{ code: "ZZ", qty: 5n, costMicro: 1000n }]);
    expect(lossMicro(book, new Map([["ZZ", 150n]]))).toEqual({ loss: 250n, unpriced: 0 });
    expect(lossMicro(book, new Map([["ZZ", 900n]]))).toEqual({ loss: 0n, unpriced: 0 });
    expect(lossMicro(book, new Map())).toEqual({ loss: 0n, unpriced: 1 });
    const two = {
      ...NO_LIMITS,
      maxOpenPositions: 1,
      lossBrakeAmount: 1,
      lossBrakeFrom: "2026-01-01",
    };
    expect(atPositionLimit(book, two)).toBe(true);
    expect(atPositionLimit(book, NO_LIMITS)).toBe(false);
    expect(brakeFired(1_000_000n, two)).toBe(true);
    expect(brakeFired(999_999n, two)).toBe(false);
    expect(brakeFired(10n ** 12n, NO_LIMITS)).toBe(false);
  });
  it("says when a priced loss may be understated", () => {
    const limits = { ...NO_LIMITS, lossBrakeAmount: 5, lossBrakeFrom: "2026-01-01" };
    const g = pageGates({
      d: null,
      now: new Date("2026-03-01T00:00:00Z"),
      health: COMPLETE,
      healthOn: false,
      harmOn: false,
      latches: new Map(),
      owner: {
        limits,
        book: { trades: 1, open: [], realisedMicro: 0n },
        lossMicro: 0n,
        unpriced: 1,
      },
      fmt: currencyFormatFor("AUD"),
    });
    expect(g.banners.map((b) => b.text)).toEqual([
      "Some logged positions have no stored price, so the loss so far may be understated.",
    ]);
    expect(nightLabel({ ...COMPLETE, parityPending: true })).toBe(
      "night complete, replay check pending",
    );
    expect(nightLabel({ ...COMPLETE, state: "reduced" })).toBe("night reduced");
  });
  it("reads a typed form: empty or 0 is off, percents as basis points, a brake needs a date", () => {
    const form = (o: Record<string, string | undefined>) =>
      parseLimitsForm(
        (n) =>
          ({
            max_open_positions: "",
            loss_brake_amount: "",
            loss_brake_from: "",
            max_round_trip_percent: "",
            max_adv_percent: "",
            max_loss_at_stop: "",
            ...o,
          })[n],
      );
    expect(form({})).toEqual({ ok: true, limits: NO_LIMITS });
    expect(
      form({
        max_open_positions: "6",
        max_round_trip_percent: "0.25",
        max_adv_percent: "1",
        loss_brake_amount: "1,000",
        loss_brake_from: "2026-01-05",
        max_loss_at_stop: "300",
      }),
    ).toEqual({
      ok: true,
      limits: {
        maxOpenPositions: 6,
        lossBrakeAmount: 1000,
        lossBrakeFrom: "2026-01-05",
        maxRoundTripBp: 25,
        maxAdvBp: 100,
        maxLossAtStop: 300,
      },
    });
    for (const bad of [
      { max_open_positions: "201" },
      { max_open_positions: "1.5" },
      { loss_brake_amount: "-1" },
      { max_loss_at_stop: "abc" },
      { max_round_trip_percent: "101" },
      { max_adv_percent: "0.123" },
      { loss_brake_from: "2026-13-40" },
      { loss_brake_amount: "100" },
    ]) {
      expect(form(bad).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(parseLimitsForm(() => null)).toMatchObject({ ok: false });
  });
  it("refuses a stored or patched value that is not the whole valid set", () => {
    expect(parseOwnerLimits(NO_LIMITS)).toEqual(NO_LIMITS);
    for (const bad of [
      null,
      [],
      {},
      { ...NO_LIMITS, extra: 1 },
      { ...NO_LIMITS, maxAdvBp: -1 },
      { ...NO_LIMITS, lossBrakeFrom: 3 },
    ]) {
      expect(parseOwnerLimits(bad)).toBeNull();
    }
  });
});
