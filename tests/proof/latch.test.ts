// @vitest-environment node
import { afterAll, describe, expect, it } from "vitest";
import { latchKey, LATCH_JOB, readLatches, rearmKey, setLatch } from "@/lib/proof/latch";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { cleanupTempDbs, freshDb } from "../db/helpers";

const NOW = "2027-03-01T08:00:00.000Z";
afterAll(cleanupTempDbs);

describe("system latches (D-1913)", () => {
  it("is set once, read per market, and only a re-arm record lifts it", async () => {
    const db = await freshDb("main");
    expect((await readLatches(db, "AU")).size).toBe(0);
    await setLatch(db, { market: "AU", id: "harm-alarm", d: "2027-03-01", now: NOW, h: 21 });
    await setLatch(db, { market: "AU", id: "harm-alarm", d: "2027-04-01", now: NOW, h: 30 });
    await setLatch(db, { market: "AU", id: "risk-range", d: "2027-03-02", now: NOW, h: 22 });
    const set = await readLatches(db, "AU");
    expect(set.get("harm-alarm")).toEqual({ id: "harm-alarm", setOn: "2027-03-01" });
    expect(set.size).toBe(2);
    expect((await readLatches(db, "IN")).size).toBe(0);

    const key = rearmKey("AU", "harm-alarm", "D-9999");
    expect(key.startsWith(latchKey("AU", "harm-alarm"))).toBe(true);
    await recordSuccessOnce(db, {
      job: LATCH_JOB,
      market: "AU",
      concurrencyKey: key,
      scheduledFor: "2027-05-01",
      now: NOW,
      itemsProcessed: 1,
      details: { decision: "D-9999" },
    });
    expect([...(await readLatches(db, "AU")).keys()]).toEqual(["risk-range"]);
  });
});
