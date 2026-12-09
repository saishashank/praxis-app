// @vitest-environment node
// D-1878: the calendar flags (expected dividend month, expected report month): yearly and half-yearly windows, the
// boundaries of each, and no data after t.
import { describe, expect, it } from "vitest";
import { addDays } from "@/lib/data/calendar";
import {
  buildHistory,
  calendarFlags,
  daysBetween,
  NO_HISTORY,
  windowStart,
} from "@/lib/scores/calendarFlags";

const T = "2029-06-01"; // a Friday
const START = windowStart(T, []);
const before = (n: number): string => addDays(START, -n);
const flagsFor = (o: { div?: string[]; results?: string[] }, t = T) =>
  calendarFlags(
    buildHistory({
      div: new Map([["AAA", o.div ?? []]]),
      results: new Map([["AAA", o.results ?? []]]),
    }),
    "AAA",
    t,
    [],
  );

describe("calendarFlags (D-1878)", () => {
  it("the window starts on the first session after t", () => {
    expect(START).toBe("2029-06-04"); // Friday -> Monday
    expect(daysBetween("2029-06-01", "2029-06-04")).toBe(3);
  });

  it("divMonth: an ex-date 350 to 395 days before the window start, nothing else", () => {
    for (const lag of [350, 365, 395]) expect(flagsFor({ div: [before(lag)] }).divMonth).toBe(1);
    for (const lag of [349, 396, 182, 30])
      expect(flagsFor({ div: [before(lag)] }).divMonth).toBe(0);
    expect(flagsFor({ div: [before(365)] }).reportMonth).toBe(0);
  });

  it("reportMonth: yearly cycle 350 to 395 days, half-yearly cycle 167 to 212 days", () => {
    for (const lag of [350, 365, 395, 167, 182, 212]) {
      expect(flagsFor({ results: [before(lag)] }).reportMonth).toBe(1);
    }
    for (const lag of [349, 396, 166, 213, 100, 280]) {
      expect(flagsFor({ results: [before(lag)] }).reportMonth).toBe(0);
    }
    expect(flagsFor({ results: [before(182)] }).divMonth).toBe(0);
  });

  it("an unknown code or no history gives no flag", () => {
    expect(calendarFlags(NO_HISTORY, "ZZZ", T, [])).toEqual({ divMonth: 0, reportMonth: 0 });
    const h = buildHistory({ div: new Map([["AAA", [before(365)]]]) });
    expect(calendarFlags(h, "BBB", T, [])).toEqual({ divMonth: 0, reportMonth: 0 });
  });

  it("uses only dates up to t: later dates change nothing", () => {
    const known = { div: [before(365)], results: [before(182)] };
    const base = flagsFor(known);
    expect(base).toEqual({ divMonth: 1, reportMonth: 1 });
    const future = [addDays(T, 1), addDays(T, 30), addDays(T, 200), addDays(T, 400)];
    expect(
      flagsFor({ div: [...known.div, ...future], results: [...known.results, ...future] }),
    ).toEqual(base);
    expect(flagsFor({ div: future, results: future })).toEqual({ divMonth: 0, reportMonth: 0 });
  });

  it("buildHistory sorts and drops duplicates", () => {
    const h = buildHistory({ div: new Map([["A", ["2029-03-01", "2028-01-01", "2029-03-01"]]]) });
    expect(h.div.get("A")).toEqual(["2028-01-01", "2029-03-01"]);
  });
});
