// D-1874: the tile's headline money lines (invested, worth now, cash not invested, total as context),
// the nothing-invested wording and the masked viewer (percentages and counts only).
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StrategyTile } from "@/app/(app)/strategies/StrategyTile";
import { holdingOf, type StrategyTile as Tile } from "@/lib/ui/loaders/strategies";

afterEach(cleanup);

const m = (micro: number) => ({ micro, currency: "AUD", simulated: true as const });
const tile = (holding: Tile["holding"]): Tile => ({
  currency: "AUD",
  execution: "E01",
  family: "F1",
  variant: "U",
  name: "Follow the trend",
  oneLiner: "Buys what is rising.",
  moneyType: "Plain shares",
  hasCohort: true,
  round: 1,
  startD: "2026-10-12",
  sessions: 3,
  live: true,
  seed: m(1_000_000_000),
  nav: m(1_005_000_000),
  returnPpm: 5_000,
  day: null,
  positionPpm: 400_000,
  bust: m(500_000_000),
  target: m(2_000_000_000),
  stage: "seed",
  bustDistancePpm: 500_000,
  label: null,
  regime: "NEUTRAL",
  control: "enabled",
  needsAttention: false,
  attention: [],
  spark: [],
  holding,
});
const text = () => (screen.getByTestId("tile-holding").textContent ?? "").replace(/ /g, " ");
const draw = (t: Tile) => render(<StrategyTile tile={t} name={undefined} extra={undefined} />);

describe("StrategyTile holding lines (D-1874)", () => {
  it("shows invested, worth now with the gain on it, cash and the total of the start", () => {
    draw(
      tile(
        holdingOf(
          {
            count: 2,
            cost: 200_000_000,
            worth: 210_000_000,
            total: 1_005_000_000,
            seed: 1_000_000_000,
          },
          "AUD",
          false,
        ),
      ),
    );
    const t = text();
    expect(t).toContain("InvestedA$200.00 in 2 stocks");
    expect(t).toContain("Worth nowA$210.00");
    expect(t).toContain("+A$10.00 (+5.0%)");
    expect(t).toContain("Cash not investedA$795.00 (79.1% of the total)");
    expect(t).toContain("Total A$1,005.00 of a A$1,000.00 start, +0.5%");
  });

  it("nothing held: says so in plain words", () => {
    draw(
      tile(
        holdingOf(
          { count: 0, cost: 0, worth: 0, total: 1_000_000_000, seed: 1_000_000_000 },
          "AUD",
          false,
        ),
      ),
    );
    expect(text()).toBe("Nothing invested yet: all A$1,000.00 in cash, waiting for a good pick.");
  });

  it("a masked viewer sees no amount, only counts and percentages", () => {
    draw(
      tile(
        holdingOf(
          {
            count: 2,
            cost: 200_000_000,
            worth: 210_000_000,
            total: 1_005_000_000,
            seed: 1_000_000_000,
          },
          "AUD",
          true,
        ),
      ),
    );
    const t = text();
    expect(t).toContain("in 2 stocks");
    expect(t).toContain("+5.0%");
    expect(t).toContain("79.1% of the total");
    expect(t).not.toMatch(/A\$|\$\d/);
  });
});
