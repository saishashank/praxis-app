// D-950 "My portfolio" card: three portfolios side by side; before the first pick, with holdings, the
// split and the latest trades, all in cash, a loss with its worst fall, and a masked viewer (letters
// and percentages, no amounts or dates).
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PortfolioCard } from "@/app/(app)/portfolio/PortfolioCard";
import { StrategyMark } from "@/app/(app)/portfolio/StrategyMark";
import type { MyPortfolio, MyPortfoliosView } from "@/lib/ui/loaders/pickPortfolio";

afterEach(cleanup);

const m = (micro: string) => ({ micro, currency: "AUD" as const, simulated: true as const });
const one = (profile: string, over: Partial<MyPortfolio> = {}): MyPortfolio => ({
  profile,
  started: true,
  holdingsMax: 4,
  asOfD: "2030-03-05",
  seed: m("1000000000"),
  value: m("1012300000"),
  cash: m("600000000"),
  gain: m("12300000"),
  sinceStartPpm: 12_300,
  holdingsCount: 1,
  invested: m("400000000"),
  worthNow: m("420000000"),
  investedGain: m("20000000"),
  investedGainPpm: 50_000,
  cashPpm: 588_235,
  total: m("1020000000"),
  totalSinceStartPpm: 20_000,
  liveLabel: null,
  closeValue: null,
  closeSinceStartPpm: null,
  worstFallPpm: -8_000,
  dayGain: m("8000000"),
  dayGainPpm: 19_417,
  dayLabel: "End of day Mon 4 Mar 2030",
  holdings: [
    {
      stock: "ZZA",
      company: "Zed A Limited",
      strategy: "Follow the trend",
      strategyKey: "F1",
      entryD: "2030-03-04",
      entry: m("10000000"),
      now: m("10500000"),
      changePpm: 50_000,
      qty: 40,
      cost: m("400000000"),
      worth: m("420000000"),
      daysHeld: 1,
      gain: m("20000000"),
      dayGain: m("8000000"),
      dayChangePpm: 19_417,
    },
  ],
  split: "Follow the trend 40%, Nightly shortlist 25%, cash 35%",
  splitWhy: "Nightly shortlist comes in with a new pick.",
  trades: [
    {
      d: "2030-03-04",
      stock: "ZZA",
      company: "Zed A Limited",
      words: "Bought as a Follow the trend pick: 25% of the money.",
    },
  ],
  closed: 4,
  wins: 3,
  ...over,
});
const base: MyPortfoliosView = {
  masked: false,
  seed: m("1000000000"),
  stockMaxPct: 30,
  strategyMaxPct: 40,
  startD: "2030-03-04",
  portfolios: [one("conservative"), one("balanced"), one("aggressive", { holdingsMax: 3 })],
};

describe("PortfolioCard (D-950)", () => {
  it("shows the three profiles side by side with value, profit, worst fall, split and holdings", () => {
    render(<PortfolioCard v={base} />);
    const card = screen.getByTestId("pick-portfolio");
    expect(card).toHaveTextContent("My portfolio");
    expect(card).toHaveTextContent("each started with A$1,000.00");
    expect(card).toHaveTextContent("Started fresh on Mon 4 Mar 2030.");
    expect(card).toHaveTextContent("at most 40% each");
    expect(card).toHaveTextContent("at most 30% in one stock");
    for (const p of ["conservative", "balanced", "aggressive"]) {
      const box = screen.getByTestId(`my-portfolio-${p}`);
      // D-1874: invested, worth now, cash not invested and the total as a small line
      expect(within(box).getByTestId("portfolio-real")).toHaveTextContent(
        "Invested A$400.00 in 1 stock",
      );
      expect(within(box).getByTestId("portfolio-real")).toHaveTextContent(
        "Worth now A$420.00 ▲+A$20.00 (+5.0%)",
      );
      expect(within(box).getByTestId("portfolio-real")).toHaveTextContent(
        "Cash not invested A$600.00 (59% of the total)",
      );
      expect(within(box).getByTestId("portfolio-total")).toHaveTextContent(
        "Total A$1,020.00 of a A$1,000.00 start, +2.0%.",
      );
      expect(within(box).getByTestId("holding-money")).toHaveTextContent(
        "40 shares, cost A$400.00, worth now A$420.00",
      );
      expect(box).toHaveTextContent("Worst fall from a peak: -0.8%.");
      expect(within(box).getByTestId("portfolio-split")).toHaveTextContent(
        "Split: Follow the trend 40%, Nightly shortlist 25%, cash 35%",
      );
      expect(box).toHaveTextContent("Nightly shortlist comes in with a new pick.");
      expect(box).toHaveTextContent(
        "ZZA · Zed A Limited (Follow the trend) bought at A$10.00 on Mon 4 Mar 2030, now A$10.50",
      );
      expect(box).toHaveTextContent("4 sold, 3 with a gain (75%).");
      expect(box).toHaveTextContent(
        "Mon 4 Mar 2030: ZZA · Zed A Limited. Bought as a Follow the trend pick",
      );
      expect(box.textContent ?? "").not.toMatch(/\d{4}-\d{2}-\d{2}/);
    }
    expect(screen.getByRole("heading", { name: "Conservative" })).toBeInTheDocument();
  });

  it("before the first pick, all in cash, nothing sold, no fall yet", () => {
    render(
      <PortfolioCard
        v={{
          ...base,
          portfolios: [
            one("conservative", { started: false, asOfD: null, holdings: [] }),
            one("balanced", {
              holdings: [],
              holdingsCount: 0,
              total: m("1000000000"),
              closed: 0,
              wins: 0,
              worstFallPpm: 0,
              split: null,
              splitWhy: null,
              trades: [],
            }),
            one("aggressive", { total: m("995000000"), totalSinceStartPpm: -5_000 }),
          ],
        }}
      />,
    );
    expect(
      within(screen.getByTestId("my-portfolio-conservative")).getByText(
        "Starts with the first pick.",
      ),
    ).toBeInTheDocument();
    const bal = screen.getByTestId("my-portfolio-balanced");
    expect(within(bal).getByTestId("portfolio-nothing")).toHaveTextContent(
      "Nothing invested yet: all A$1,000.00 in cash, waiting for a good pick.",
    );
    expect(bal).toHaveTextContent("No holding sold in full yet.");
    expect(bal).toHaveTextContent("Worst fall from a peak: none yet.");
    expect(screen.getByTestId("my-portfolio-aggressive")).toHaveTextContent(
      "Total A$995.00 of a A$1,000.00 start, -0.5%.",
    );
  });

  it("a masked viewer sees letters and percentages, no amounts or dates", () => {
    const masked = (p: string) =>
      one(p, {
        asOfD: null,
        seed: null,
        value: null,
        cash: null,
        gain: null,
        invested: null,
        worthNow: null,
        investedGain: null,
        total: null,
        dayGain: null,
        dayLabel: "End of day",
        holdings: [
          {
            stock: "Stock A",
            company: null,
            strategy: "Follow the trend",
            strategyKey: "F1",
            entryD: null,
            entry: null,
            now: null,
            changePpm: 50_000,
            qty: null,
            cost: null,
            worth: null,
            daysHeld: null,
            gain: null,
            dayGain: null,
            dayChangePpm: null,
          },
        ],
        trades: [{ d: null, stock: "Stock A", company: null, words: "Sold at the aim." }],
      });
    const { container } = render(
      <PortfolioCard
        v={{
          ...base,
          masked: true,
          seed: null,
          portfolios: ["conservative", "balanced", "aggressive"].map(masked),
        }}
      />,
    );
    // the one fixed amount is the ASX rule in the help list, not a portfolio figure
    const text = (container.textContent ?? "").replace("at least A$500", "");
    expect(text).toContain("Stock A");
    expect(text).toContain("+5.0%");
    // D-1874: the real picture shows percentages only: gain on the invested money, cash share, total
    expect(text).toContain("in 1 stock");
    expect(text).toContain("(+5.0%)");
    expect(text).toContain("(59% of the total)");
    expect(text).toContain("Total, +2.0%.");
    expect(text).not.toMatch(/A\$|\$\d/);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}|Mar/);
  });

  it("live figures: the live line names the delay and keeps the end-of-day value beside it", () => {
    render(
      <PortfolioCard
        v={{
          ...base,
          portfolios: [
            one("conservative", {
              liveLabel: "Delayed, 13:05",
              closeValue: m("1009000000"),
              closeSinceStartPpm: 9_000,
            }),
            one("balanced", {
              liveLabel: "Delayed, 13:05",
              closeValue: m("1009000000"),
              closeSinceStartPpm: null,
              asOfD: null,
            }),
            one("aggressive", {
              liveLabel: "Delayed, 13:05",
              closeValue: null,
              closeSinceStartPpm: 9_000,
            }),
          ],
        }}
      />,
    );
    const live = (p: string) =>
      within(screen.getByTestId(`my-portfolio-${p}`)).getByTestId("portfolio-live");
    expect(live("conservative").textContent).toBe(
      "Delayed, 13:05. End of day Tue 5 Mar 2030: A$1,009.00 (+0.9%).",
    );
    // no session date and no end-of-day change: just the value
    expect(live("balanced").textContent).toBe("Delayed, 13:05. End of day: A$1,009.00.");
    // no stored end-of-day value: only the end-of-day change
    expect(live("aggressive").textContent).toBe("Delayed, 13:05. End of day: +0.9%.");
  });

  it("a live label with no end-of-day figures at all shows the label alone; none shows no live line", () => {
    render(
      <PortfolioCard
        v={{
          ...base,
          portfolios: [
            one("conservative", { liveLabel: "Delayed, 13:05" }),
            one("balanced"),
            one("custom"),
          ],
        }}
      />,
    );
    expect(
      within(screen.getByTestId("my-portfolio-conservative")).getByTestId("portfolio-live")
        .textContent,
    ).toBe("Delayed, 13:05.");
    expect(
      within(screen.getByTestId("my-portfolio-balanced")).queryByTestId("portfolio-live"),
    ).toBeNull();
    // an unknown profile has no note line text
    expect(screen.getByTestId("my-portfolio-custom")).toHaveTextContent("Custom");
  });

  it("missing pieces are left out: no value, gain, cash, company, entry, current price or change", () => {
    render(
      <PortfolioCard
        v={{
          ...base,
          seed: null,
          portfolios: [
            one("conservative", {
              value: null,
              gain: null,
              sinceStartPpm: null,
              cash: null,
              asOfD: null,
              holdings: [
                {
                  stock: "ZZB",
                  company: null,
                  strategy: "Nightly shortlist",
                  strategyKey: "SL",
                  entryD: null,
                  entry: m("20000000"),
                  now: null,
                  changePpm: null,
                  qty: null,
                  cost: null,
                  worth: null,
                  daysHeld: null,
                  gain: null,
                  dayGain: null,
                  dayChangePpm: null,
                },
              ],
              trades: [{ d: null, stock: "ZZB", company: null, words: "Sold at the stop." }],
            }),
            one("balanced", { gain: null }),
            one("aggressive"),
          ],
        }}
      />,
    );
    const box = screen.getByTestId("my-portfolio-conservative");
    expect(box).not.toHaveTextContent("Cash not invested A$");
    expect(box).not.toHaveTextContent("+1.2%");
    expect(box).toHaveTextContent("ZZB (Nightly shortlist) bought at A$20.00");
    expect(box).not.toHaveTextContent(" on ");
    expect(box).not.toHaveTextContent(", now");
    expect(box).toHaveTextContent("ZZB. Sold at the stop.");
    expect(screen.getByTestId("pick-portfolio")).not.toHaveTextContent("each started with");
  });

  it("the Portfolio page shows each profile's holdings as a table: bought, days held, cost, worth, profit or loss", () => {
    render(<PortfolioCard v={base} headingLevel={1} holdingsTable />);
    const table = screen.getByTestId("holdings-table-balanced");
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(headers).toEqual([
      "Stock",
      "Strategy",
      "Bought",
      "Days held",
      "Shares",
      "Cost",
      "Worth now",
      "Today",
      "Profit or loss",
    ]);
    const row = within(table).getAllByRole("row")[1]!;
    expect(row).toHaveTextContent("ZZA");
    expect(row).toHaveTextContent("Zed A Limited");
    expect(row).toHaveTextContent("40");
    expect(row).toHaveTextContent("+A$20.00 (+5.0%)");
    // D-1896: today's move per holding, and the strategy as its short badge with the full name on hover
    expect(within(row).getByTestId("holding-today")).toHaveTextContent("+A$8.00 (+1.9%)");
    const mark = row.querySelector("[title]")!;
    expect(mark.getAttribute("title")).toBe("Follow the trend");
    expect(mark).toHaveTextContent("BR");
    expect(
      within(screen.getByTestId("my-portfolio-balanced")).getByTestId("portfolio-today"),
    ).toHaveTextContent("Today ▲+A$8.00 (+1.9%) · End of day Mon 4 Mar 2030");
    // the cards drop the short list when the tables are shown
    expect(
      within(screen.getByTestId("my-portfolio-balanced")).queryByRole("list", {
        name: /holdings/,
      }),
    ).toBeNull();
  });

  it("a masked viewer's table has stock, strategy and percentage only", () => {
    const masked = one("conservative", {
      holdings: [
        {
          stock: "Stock A",
          company: null,
          strategy: "Follow the trend",
          strategyKey: "F1",
          entryD: null,
          entry: null,
          now: null,
          changePpm: 50_000,
          qty: null,
          cost: null,
          worth: null,
          daysHeld: null,
          gain: null,
          dayGain: null,
          dayChangePpm: null,
        },
      ],
    });
    render(<PortfolioCard v={{ ...base, masked: true, portfolios: [masked] }} holdingsTable />);
    const table = screen.getByTestId("holdings-table-conservative");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual(["Stock", "Strategy", "Today", "Profit or loss"]);
    expect(table).toHaveTextContent("+5.0%");
    expect(table).not.toHaveTextContent("A$");
  });

  it("the shortlist's holding shows its own short mark with the name on hover", () => {
    render(<StrategyMark strategyKey="SL" name="Nightly shortlist" />);
    const el = screen.getByTitle("Nightly shortlist");
    expect(el).toHaveTextContent("NS");
    expect(el).toHaveTextContent("Nightly shortlist"); // screen-reader text
  });

  it("Home keeps the short holdings list and no tables", () => {
    render(<PortfolioCard v={base} />);
    expect(screen.queryByTestId("holdings-tables")).toBeNull();
  });
});
