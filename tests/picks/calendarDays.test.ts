// Owner 2026-12-07: days held on the Portfolio table are calendar days from the buy to the portfolio's day.
import { describe, expect, it } from "vitest";
import { calendarDays } from "@/lib/ui/loaders/pickPortfolio";

describe("calendarDays", () => {
  it("counts calendar days, 0 on the buy date", () => {
    expect(calendarDays("2026-12-04", "2026-12-04")).toBe(0);
    expect(calendarDays("2026-12-04", "2026-12-07")).toBe(3);
    expect(calendarDays("2026-11-30", "2027-01-02")).toBe(33);
  });
  it("is null for a bad date or a negative span", () => {
    expect(calendarDays("", "2026-12-07")).toBeNull();
    expect(calendarDays("2026-12-08", "2026-12-07")).toBeNull();
  });
});
