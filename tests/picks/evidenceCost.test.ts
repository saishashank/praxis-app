// @vitest-environment node
import { afterAll, describe, expect, it } from "vitest";
import { setConfig } from "@/lib/config/store";
import { evidenceCostProfile } from "@/lib/picks/shortlistLoad";
import { cleanupTempDbs, freshDb } from "../db/helpers";

afterAll(cleanupTempDbs);

describe("the fee profile of the shortlist's past-setup figures (picks_evidence_cost_p6)", () => {
  it("keeps the default until the key is on", async () => {
    const db = await freshDb("main");
    expect(await evidenceCostProfile(db)).toBeUndefined();
    await setConfig(db, {
      key: "picks_evidence_cost_p6",
      value: 1,
      userId: null,
      now: "2027-01-05T08:00:00.000Z",
    });
    expect(await evidenceCostProfile(db)).toBe("P6");
  });
});
