import { describe, expect, it } from "vitest";
import {
  dividendsFromAdjClose,
  dividendsFromEvents,
  marketDay,
} from "@/lib/replay/derivedDividends";

// 10:00 AEDT on 2025-11-05 is 23:00Z on 2025-11-04; 10:00 AEST on 2025-08-20 is 00:00Z the same day
const SUMMER = Date.parse("2025-11-04T23:00:00Z") / 1000;
const WINTER = Date.parse("2025-08-20T00:00:00Z") / 1000;
const DAY = 86_400;

describe("derived dividends (D-1903)", () => {
  it("dates a bar on the exchange's own day, never the UTC one", () => {
    expect(marketDay(SUMMER)).toBe("2025-11-05");
    expect(marketDay(WINTER)).toBe("2025-08-20");
  });

  it("recovers a cash dividend from the step in adjclose / close", () => {
    // close 40 then 39.2 on the ex-date; the 0.80 dividend back-adjusts the earlier adjclose by 1 - 0.8/40
    const f = 1 - 0.8 / 40;
    const out = dividendsFromAdjClose("WBC", {
      timestamps: [SUMMER - DAY, SUMMER, SUMMER + DAY],
      close: [40, 39.2, 39.5],
      adjclose: [40 * f, 39.2, 39.5],
    });
    expect(out).toHaveLength(1);
    expect(out[0]!.exDate).toBe("2025-11-05");
    expect(out[0]!.type).toBe("cash_dividend");
    expect(Number(out[0]!.payload.dps)).toBeCloseTo(0.8, 6);
    expect(out[0]!.knownAt).toBe("2025-11-05T00:00:00.000Z");
  });

  it("ignores rounding noise, capital events and dates before `from`", () => {
    const h = {
      timestamps: [0, DAY, 2 * DAY, 3 * DAY].map((x) => WINTER + x),
      close: [10, 10, 10, 10],
      // 0.01 % noise, then a 40 % step (a capital event, not a dividend), then nothing
      adjclose: [9.999 * 0.6, 10 * 0.6, 10, 10],
    };
    expect(dividendsFromAdjClose("X", h)).toEqual([]);
    const f = 1 - 0.5 / 10;
    const g = { ...h, adjclose: [10 * f, 10, 10, 10] };
    expect(dividendsFromAdjClose("X", g)).toHaveLength(1);
    expect(dividendsFromAdjClose("X", g, "2025-09-01")).toEqual([]);
  });

  it("reads Yahoo's explicit events, oldest first, on the market day", () => {
    const out = dividendsFromEvents("NAB", {
      [String(SUMMER)]: { amount: 0.85, date: SUMMER },
      [String(WINTER)]: { amount: 0.84, date: WINTER },
      bad: { amount: 0, date: WINTER },
    });
    expect(out.map((a) => [a.exDate, a.payload.dps])).toEqual([
      ["2025-08-20", 0.84],
      ["2025-11-05", 0.85],
    ]);
  });
});
