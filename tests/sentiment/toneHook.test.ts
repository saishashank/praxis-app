// @vitest-environment node
// D-1872: a throwing tone step never stops the nightly picks; it is reported as "failed".
import { afterAll, describe, expect, it, vi } from "vitest";
import { runPicksNight } from "@/lib/picks/nightly";
import { cleanupTempDbs } from "../db/helpers";
import { D, MARKET, NOW, params, world } from "../picks/harness";

vi.mock("@/lib/sentiment/toneNight", () => ({
  runToneShadow: () => Promise.reject(new Error("boom")),
}));

afterAll(cleanupTempDbs);

describe("the tone step beside the nightly picks (D-1872)", () => {
  it("reports failed and still returns the night's result", async () => {
    const { db } = await world();
    const r = await runPicksNight(db, { market: MARKET, d: D, params, calendar: [], now: NOW });
    expect(r.toneShadow).toBe("failed");
    expect(r.published).toBe(0);
    expect(r.noPicksLine).not.toBeNull();
  });
});
