// D-1917 (design G5 to G7): a stop closer than one tick, or a few ticks, is flagged on the card and never passes as clean.
import { describe, expect, it } from "vitest";
import { TICK_TABLE } from "@/lib/money/tick";
import { buildCard, type CardInput } from "@/lib/ownerTools/pickCard";
import { NO_LIMITS } from "@/lib/preferences/ownerLimits";
import { stopOnGrid } from "@/lib/ownerTools/preTrade";
import { currencyFormatFor } from "@/lib/view/format";

const card = (limitMicro: bigint, storedStopMicro: bigint) => {
  const stopMicro = stopOnGrid(storedStopMicro, TICK_TABLE);
  const input: CardInput = {
    code: "ZZZ",
    company: null,
    strategy: "Test",
    rank: 1,
    of: 1,
    now: new Date("2027-01-05T09:00:00Z"),
    health: null,
    createdAt: "2027-01-05T08:00:00Z",
    publishedBeforeOpen: true,
    limitMicro,
    stopMicro,
    tickTable: TICK_TABLE,
    tier: "U1",
    shareChange: false,
    withdrawn: false,
    haltKnown: true,
    advMicro: 50_000_000_000_000n,
    parcel: {
      kind: "ok",
      shares: 100n,
      valueMicro: 100n * limitMicro,
      riskMicro: 100n * (limitMicro - stopMicro),
      riskBp: 10n,
    },
    feesMicro: 6_000_000n,
    limits: NO_LIMITS,
    held: false,
    exDividend: null,
    raiseFlagged: false,
    short: null,
    swing: null,
    moveInTen: null,
    liquidityFit: false,
    hideParcel: false,
    fmt: currencyFormatFor("AUD"),
    paperFeeNote: false,
    links: [],
    statusPage: false,
  };
  const view = buildCard(input);
  return { view, stop: view.buy!.find((l) => l.label === "Stop")! };
};

describe("a stop within a few ticks of the limit", () => {
  it("rounds a sub-tick stop down to a real price one tick away and flags it", () => {
    // 10.00 limit, stop 9.996: less than one cent below, so the nearest valid price is 9.99
    const { view, stop } = card(10_000_000n, 9_996_000n);
    expect(stop.text).toContain("(1 tick below the limit), very few ticks");
    expect(stop.flag).toBe(true);
    expect(view.allPassed).toBe(false);
  });

  it("flags two ticks and not three", () => {
    expect(card(10_000_000n, 9_980_000n).stop.flag).toBe(true);
    expect(card(10_000_000n, 9_970_000n).stop.flag).toBe(false);
  });
});
