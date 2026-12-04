// @vitest-environment node
// D-1878 offline report: the calendar premium on a synthetic set (flagged codes drift up, the rest are flat).
import { describe, expect, it } from "vitest";
import { addDays, isWeekend } from "@/lib/data/calendar";
import type { DayBar } from "@/lib/picks/shortlist";
import { buildHistory, windowStart } from "@/lib/scores/calendarFlags";
import { indexBars } from "@/lib/scores/mlFeatures";
import { calendarPremium, forwardReturn21 } from "@/lib/scorecard/calendarPremium";

const M = 1_000_000;
const days: string[] = [];
for (let d = "2029-01-01"; days.length < 120; d = addDays(d, 1)) if (!isWeekend(d)) days.push(d);

function bars(drift: number): DayBar[] {
  let px = 10;
  return days.map((d) => {
    const prev = px;
    px *= 1 + drift;
    return {
      d,
      openMicro: BigInt(Math.round(prev * M)),
      highMicro: BigInt(Math.round(Math.max(prev, px) * M)),
      lowMicro: BigInt(Math.round(Math.min(prev, px) * M)),
      closeMicro: BigInt(Math.round(px * M)),
      volume: 1000,
    };
  });
}

const codes = Array.from({ length: 10 }, (_, i) => `C${i}`);
const flagged = codes.slice(0, 3);
const index = indexBars(new Map(codes.map((c) => [c, bars(flagged.includes(c) ? 0.004 : 0)])));
const nights = [days[30]!, days[31]!, days[32]!];
const results = new Map(
  flagged.map((c) => [c, nights.map((t) => addDays(windowStart(t, []), -365))] as const),
);

describe("calendarPremium (D-1878)", () => {
  it("flagged codes beat the night's median; unflagged sit below it", () => {
    const r = calendarPremium({
      index,
      codes,
      history: buildHistory({ results }),
      calendar: [],
      nights,
    });
    expect(r.nights).toBe(3);
    expect(r.codeDays).toBe(30);
    const rep = r.flags.find((f) => f.flag === "reportMonth")!;
    expect(rep.flagged).toBe(9);
    expect(rep.unflagged).toBe(21);
    expect(rep.flaggedMeanPpm).toBeGreaterThan(0);
    expect(rep.diffPpm).toBeGreaterThan(0);
    // the median code of every night is a flat code: flat codes have excess 0
    expect(rep.unflaggedMeanPpm).toBe(0);
    const div = r.flags.find((f) => f.flag === "divMonth")!;
    expect(div.flagged).toBe(0);
    expect(div.unflagged).toBe(30);
    expect(div.flaggedMeanPpm).toBe(0);
    expect(div.diffPpm).toBe(-div.unflaggedMeanPpm); // an empty flagged group has mean 0
  });

  it("is deterministic and skips nights without a complete 21-session window", () => {
    const o = {
      index,
      codes,
      history: buildHistory({ results }),
      calendar: [],
      nights: [...nights, days[110]!],
    };
    const a = calendarPremium(o);
    expect(a.nights).toBe(3);
    expect(calendarPremium(o)).toEqual(a);
  });

  it("forwardReturn21 reads the open of the next session and the close of the 21st", () => {
    const cb = index.get("C0")!;
    const r = forwardReturn21(cb, days[30]!, []);
    const expected = Number(cb.bars[51]!.closeMicro) / Number(cb.bars[31]!.openMicro) - 1;
    expect(r).toBeCloseTo(expected, 12);
    expect(Number.isNaN(forwardReturn21(cb, days[110]!, []))).toBe(true);
  });
});
