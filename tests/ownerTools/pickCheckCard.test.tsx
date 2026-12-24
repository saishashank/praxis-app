// D-1917: the card prints every part of its view model: rows with their mark and class, the buy block, the verified
// lines, the dated facts and the paper rule.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { PickCheckCard } from "@/components/ownerTools/PickCheckCard";
import type { PickCardView } from "@/lib/ownerTools/pickCard";

afterEach(cleanup);

const card: PickCardView = {
  code: "ZZUP",
  company: "Zed Upward",
  strategy: "Shortlist",
  heading: "idea 1 of 1",
  profit: "Profit: not proven.",
  checks: [
    { mark: "ok", text: "Price data complete", klass: "Certain", note: null },
    { mark: "flag", text: "No halt", klass: "Certain", note: "a share change" },
    { mark: "not_checked", text: "Fits your limits", klass: "Your settings", note: null },
  ],
  buy: [
    { label: "Buy limit", text: "A$1.00", klass: null, flag: false },
    { label: "Stop", text: "A$0.90", klass: "Certain", flag: true },
  ],
  noBuy: null,
  verified: [{ label: "Usual swing", text: "± 9 %", klass: "Verified on history", flag: false }],
  facts: ["Short position 6.2 %."],
  paperRule: "The paper portfolio buys at the open.",
  unknown: "What is not known: whether this pick will make money.",
  allPassed: false,
  statusPage: true,
  links: [],
};

it("renders every block of a card with a parcel", () => {
  render(<PickCheckCard card={card} />);
  expect(screen.getByTestId("buy-block").textContent).toContain("Flag: Stop A$0.90");
  expect(screen.getByTestId("verified").textContent).toContain("Verified on history");
  expect(screen.getByTestId("facts").textContent).toContain("Facts, not tested as signals");
  const marks = screen.getAllByTestId("check-row").map((r) => r.textContent);
  expect(marks[0]).toContain("✓ Price data complete");
  expect(marks[1]).toContain("Flag: No halt (a share change)");
  expect(marks[2]).toContain("Not checked: Fits your limits");
  expect(screen.queryByTestId("no-buy")).toBeNull();
});

it("says why there is no parcel, and leaves empty blocks out", () => {
  render(
    <PickCheckCard
      card={{
        ...card,
        company: null,
        buy: null,
        noBuy: "Not actionable.",
        verified: [],
        facts: [],
      }}
    />,
  );
  expect(screen.getByTestId("no-buy").textContent).toBe("Not actionable.");
  expect(screen.queryByTestId("verified")).toBeNull();
  expect(screen.queryByTestId("facts")).toBeNull();
});
