// D-1867: the "Praxis score" block of the company page and the score column of the Market table.
// Trading words only: the night in trading terms, the unproven label with its count, the information-only label.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarketTable } from "@/app/(app)/market/MarketTable";
import { ScoreBlock } from "@/app/(app)/market/ScoreBlock";
import type { MarketRow } from "@/lib/ui/loaders/market";
import { scoreTrialText, type ScoreView } from "@/lib/ui/loaders/score";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/market",
  useSearchParams: () => new URLSearchParams(),
}));
afterEach(cleanup);

const view = (status: "unproven" | "pass" | "fail", nights = 7): ScoreView => ({
  score: 82,
  dayText: "End of day, Fri 27 Nov",
  drivers: [
    "Strong 12-month trend (top 10 %)",
    "Calmer than most shares",
    "Fell over the last week (possible rebound)",
  ],
  trial: { status, nights, text: scoreTrialText(status, nights) },
});

describe("ScoreBlock (D-1867)", () => {
  it("shows the score, the three reasons, the night and the unproven label with its count", () => {
    render(<ScoreBlock view={view("unproven")} />);
    expect(screen.getByRole("heading", { name: "Praxis score" })).toBeInTheDocument();
    expect(screen.getByTestId("praxis-score-value")).toHaveTextContent("82");
    expect(screen.getByText("out of 100")).toBeInTheDocument();
    expect(screen.getByText("End of day, Fri 27 Nov")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByText("Calmer than most shares")).toBeInTheDocument();
    expect(screen.getByTestId("praxis-score-trial")).toHaveTextContent(
      "Unproven: the score is being checked against random picks (7 of 20 nights so far)",
    );
  });

  it("after a FAIL says it is for information only", () => {
    render(<ScoreBlock view={view("fail", 20)} />);
    expect(screen.getByTestId("praxis-score-trial")).toHaveTextContent(
      "The score did not beat random picks in its first test; shown for information only",
    );
  });

  it("after a PASS shows no label", () => {
    render(<ScoreBlock view={view("pass", 20)} />);
    expect(screen.queryByTestId("praxis-score-trial")).toBeNull();
  });

  it("uses no internal words or run times", () => {
    const { container } = render(<ScoreBlock view={view("unproven")} />);
    expect(container.textContent).not.toMatch(/percentile|factor|T\d\d:\d\d/i);
  });
});

const row = (n: number, score: MarketRow["score"]): MarketRow => ({
  stock: `ZZ${n}`,
  slug: `ZZ${n}`,
  name: `Zed ${n}`,
  sector: "Technology",
  close: { micro: "1000000", currency: "AUD", simulated: true },
  changePpm: 10_000,
  volume: 100,
  volumeVsUsualPpm: null,
  sizeGroup: null,
  starred: false,
  live: null,
  score,
});
const table = (rows: MarketRow[], masked = false) =>
  render(
    <MarketTable
      caption="Companies"
      rows={rows}
      masked={masked}
      mode="star"
      starAction={async () => ({ ok: true }) as never}
      empty="none"
    />,
  );

describe("Market table score column (D-1867)", () => {
  it("appears when a row has a score, marked unproven until the check passes", () => {
    const { container } = table([row(1, { value: 77, status: "unproven" }), row(2, null)]);
    expect(screen.getByRole("columnheader", { name: "Praxis score" })).toBeInTheDocument();
    expect(container.textContent).toContain("77");
    expect(screen.getAllByText("unproven").length).toBeGreaterThan(0); // table and stacked card
    const cols = container.querySelectorAll("thead th").length;
    for (const tr of container.querySelectorAll("tbody tr"))
      expect(tr.querySelectorAll("td,th").length).toBe(cols);
  });

  it("shows no label after a pass and the words information only after a fail", () => {
    table([row(1, { value: 60, status: "pass" })]);
    expect(screen.queryAllByText("unproven")).toHaveLength(0);
    cleanup();
    table([row(1, { value: 60, status: "fail" })]);
    expect(screen.getAllByText("information only").length).toBeGreaterThan(0);
  });

  it("is absent when no row has a score and for a masked viewer", () => {
    table([row(1, null)]);
    expect(screen.queryByRole("columnheader", { name: "Praxis score" })).toBeNull();
    cleanup();
    table([row(1, { value: 60, status: "pass" })], true);
    expect(screen.queryByRole("columnheader", { name: "Praxis score" })).toBeNull();
  });
});
