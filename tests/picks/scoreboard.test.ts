// @vitest-environment node
// D-1873: the track-record scoreboard maths. Counts include losses; withdrawn and open picks are neither a win nor a
// loss and stay out of the averages; the market side is the stored total-return figure of the same days (DAT-235).
import "../helpers/clock2026";
import { describe, expect, it } from "vitest";
import { buildScoreboard, type ScoreboardRow } from "@/lib/picks/scoreboard";
import { scoreboardCounts, scoreboardIntro, scoreboardVsLine } from "@/app/(app)/picks/text";

const row = (over: Partial<ScoreboardRow> = {}): ScoreboardRow => ({
  d: "2026-11-12",
  state: "closed",
  netPpm: 50_000,
  unproven: false,
  vsMarket: { marketRetPpm: 10_000, missed: false, basis: "total_return" },
  ...over,
});

describe("buildScoreboard", () => {
  it("counts wins, losses, open and withdrawn; losses are in the averages", () => {
    const s = buildScoreboard(
      [
        row({ d: "2026-11-11" }), // +5.0% vs market +1.0%
        row({
          netPpm: -30_000,
          vsMarket: { marketRetPpm: 20_000, missed: false, basis: "total_return" },
        }),
        row({ netPpm: 0, vsMarket: null }),
        row({ state: "waiting", netPpm: null, vsMarket: null }),
        row({ state: "bought", netPpm: null, vsMarket: null, unproven: true }),
        row({
          state: "missed",
          netPpm: null,
          vsMarket: { marketRetPpm: 5_000, missed: true, basis: "total_return" },
        }),
      ],
      200,
    );
    expect(s).toMatchObject({
      total: 6,
      won: 1,
      lost: 1,
      even: 1,
      open: 2,
      withdrawn: 1,
      unproven: 1,
      comparedN: 2,
      avgPickPpm: 10_000, // (50 000 - 30 000) / 2
      avgMarketPpm: 15_000, // (10 000 + 20 000) / 2: the same two picks' windows
      avgVsPpm: -5_000,
      beatMarket: 1,
      basis: "total_return",
      since: "2026-11-11",
      capped: false,
    });
  });

  it("says price only when any compared pick was measured without dividends, and flags a capped list", () => {
    const s = buildScoreboard(
      [row(), row({ vsMarket: { marketRetPpm: 1, missed: false, basis: "price_only" } })],
      2,
    );
    expect(s.basis).toBe("price_only");
    expect(s.capped).toBe(true);
  });

  it("is empty-safe", () => {
    const s = buildScoreboard([], 200);
    expect(s).toMatchObject({
      total: 0,
      comparedN: 0,
      avgPickPpm: null,
      since: null,
      basis: "price_only",
    });
    expect(scoreboardVsLine(s)).toBe("No closed pick has a market comparison yet.");
  });

  it("writes the plain words", () => {
    const s = buildScoreboard([row({ d: "2026-11-11" }), row({ netPpm: -30_000 })], 200);
    expect(scoreboardIntro(s, s.since, false)).toBe(
      "Every pick since Wed 11 Nov, losses included, compared with the ASX 200 with dividends.",
    );
    expect(scoreboardIntro(s, "2026-W46", true)).toContain("since 2026-W46");
    expect(scoreboardCounts(s)).toBe("2 picks: 1 won, 1 lost, 0 still open.");
    expect(scoreboardVsLine(s)).toContain("ended ahead of the market");
  });
});
