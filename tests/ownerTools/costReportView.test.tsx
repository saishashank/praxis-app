// D-1920: the cost section in each of its states, from a planted model.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CostReportSection } from "@/components/ownerTools/CostReport";
import {
  auctionMatch,
  spreadReport,
  type CostReport,
  type QuotedFill,
} from "@/lib/ownerTools/tradeLog/costReport";

afterEach(cleanup);

const quoted = (i: number): QuotedFill => ({
  side: i % 2 === 0 ? "buy" : "sell",
  tier: "U1",
  priceMicro: i % 2 === 0 ? 10_060_000n : 9_940_000n,
  bidMicro: 9_990_000n,
  askMicro: 10_010_000n,
});
const model = (n: number): CostReport => ({
  feeCheck: { n: 3, matched: 2 },
  match: auctionMatch([]),
  spread: spreadReport(Array.from({ length: n }, (_, i) => quoted(i))),
});

describe("CostReportSection", () => {
  it("shows the spread, its stress line and the alarm once there are 20 quoted fills", () => {
    render(<CostReportSection model={model(24)} />);
    expect(screen.getByTestId("cost-spread")).toHaveTextContent("Round trip 1.20 %");
    expect(screen.getByTestId("cost-spread")).toHaveTextContent("Size group U1");
    expect(document.body).toHaveTextContent("Cost alarm");
  });

  it("says how many quoted fills there are before that", () => {
    render(<CostReportSection model={model(0)} />);
    expect(screen.getByTestId("cost-spread")).toHaveTextContent("0 of 20 quoted fills");
  });

  it("says when the fills could not be read", () => {
    render(<CostReportSection model={null} />);
    expect(document.body).toHaveTextContent("Your fills could not be checked.");
  });
});
