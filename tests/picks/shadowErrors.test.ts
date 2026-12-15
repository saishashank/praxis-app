// @vitest-environment node
// D-1899: every shadow step beside the nightly picks that throws is reported as "failed" AND leaves a log-safe note
// (`step=Class(phrase)`) in shadowErrors; the night itself still publishes. The steps are stubbed to throw here; each
// runs for real in its own test file.
import { afterAll, describe, expect, it, vi } from "vitest";
import { cleanupTempDbs } from "../db/helpers";
import { D, MARKET, NOW, addBars, addUniverse, params, world } from "./harness";

const { boom } = vi.hoisted(() => ({
  boom: (name: string) => () => Promise.reject(new RangeError(`${name} broke: ABC 2026-12-02`)),
}));
const index = vi.hoisted(() => ({ fail: false }));

vi.mock("@/lib/scores/universeScoreNight", () => ({
  runUniverseScoreNight: boom("universe"),
}));
vi.mock("@/lib/scores/mlShadowNight", () => ({ runMlShadowNight: boom("ml") }));
vi.mock("@/lib/picks/nightIndex", () => ({
  loadNightIndexBars: () =>
    index.fail ? Promise.reject(new TypeError("index read")) : Promise.resolve({ bars: [] }),
}));
vi.mock("@/lib/picks/slResNight", () => ({ runSlResShadow: boom("slres") }));
vi.mock("@/lib/picks/overnightNight", () => ({ runOvernightGateNight: boom("overnight") }));
vi.mock("@/lib/picks/crashGateNight", () => ({ runCrashGateNight: boom("crash") }));
vi.mock("@/lib/picks/turnoverNight", () => ({ runTurnoverNight: boom("turnover") }));
vi.mock("@/lib/picks/raiseFlagNight", () => ({ runRaiseFlagNight: boom("raise") }));
vi.mock("@/lib/picks/shortMarketNight", () => ({ runShortMarketNight: boom("short") }));
vi.mock("@/lib/picks/industryMomNight", () => ({ runIndustryMomNight: boom("industry") }));
vi.mock("@/lib/picks/netCostTrial", () => ({ runNetCostNight: boom("netcost") }));
vi.mock("@/lib/picks/metaLabelNight", () => ({ runMetaLabelNight: boom("meta") }));
vi.mock("@/lib/preopenShadow/trial", () => ({ preopenTrialVerdict: boom("preopen") }));
vi.mock("@/lib/sentiment/toneNight", () => ({ runToneShadow: boom("tone") }));

import { runPicksNight } from "@/lib/picks/nightly";

afterAll(cleanupTempDbs);

describe("the nightly shadow steps' error notes (D-1899)", () => {
  it("name each failing step with a log-safe note, and the night still publishes", async () => {
    const { db, run } = await world();
    const specs = [
      { code: "ZZA2", tier: "U2" as const, base: 10_000_000n, step: 0n },
      { code: "ZZB1", tier: "U1" as const, base: 10_000_000n, step: 0n },
    ];
    for (const s of specs) await addBars(run, s, 0, 60);
    await addUniverse(run, D, specs);

    index.fail = false;
    const night = await runPicksNight(db, { market: MARKET, d: D, params, calendar: [], now: NOW });
    const notes = night.shadowErrors ?? [];
    for (const step of [
      "universeScore",
      "mlShadow",
      "slResShadow",
      "overnightGate",
      "crashGate",
      "turnoverBand",
      "raiseFlag",
      "shortMarket",
      "industryMom",
      "netCost",
      "metaLabel",
      "preopenShadow",
      "toneShadow",
    ]) {
      expect(
        notes.some(
          (n) => /^[a-zA-Z]+=RangeError\([a-z]+ broke\)$/.test(n) && n.startsWith(`${step}=`),
        ),
        step,
      ).toBe(true);
    }
    expect(night.mlShadow).toBe("failed");
    // the value after the colon (a stock code, a date) never reaches the note
    expect(notes.join(" ")).not.toMatch(/ABC|2026/);

    index.fail = true;
    const noIndex = await runPicksNight(db, {
      market: MARKET,
      d: D,
      params,
      calendar: [],
      now: NOW,
    });
    expect(noIndex.shadowErrors).toContain("slResShadow=TypeError(index read)");
    expect(noIndex.overnightGate).toBe("failed");
    expect(noIndex.published).toBe(night.published);
  });
});
