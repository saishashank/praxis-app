// @vitest-environment node
// D-1867: the score loaders read only stored rows: the latest night's score, the stored verdict or the stored count.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "@libsql/client";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { SCORE_PROGRESS_JOB, SCORE_TRIAL_JOB } from "@/lib/scores/scoreTrial";
import { loadScoreColumn, loadScoreTrial, loadScoreView } from "@/lib/ui/loaders/score";
import { cleanupTempDbs, freshDb } from "../db/helpers";

let db: Client;
beforeEach(async () => {
  db = await freshDb("main");
  const ins = (d: string, code: string, score: number) =>
    db.execute({
      sql: `INSERT INTO universe_score (market, d, code, score, factors_json, drivers_json, version, created_at)
            VALUES ('AU', ?, ?, ?, '{}', ?, 'US1', ?)`,
      args: [d, code, score, JSON.stringify(["Calmer than most shares"]), `${d}T09:00:00.000Z`],
    });
  await ins("2030-03-04", "ZZA", 40);
  await ins("2030-03-05", "ZZA", 55);
  await ins("2030-03-05", "ZZB", 91);
});
afterEach(cleanupTempDbs);

const record = (job: string, key: string, details: unknown) =>
  recordSuccessOnce(db, {
    job,
    market: "AU",
    concurrencyKey: key,
    scheduledFor: "2030-03-05",
    now: "2030-03-05T10:00:00.000Z",
    itemsProcessed: 1,
    details,
  });

describe("score loaders (D-1867)", () => {
  it("the company block shows the latest night in trading words, with the unproven count", async () => {
    await record(SCORE_PROGRESS_JOB, `${SCORE_PROGRESS_JOB}:AU:2030-03-05`, { nights: 3 });
    const v = await loadScoreView(db, { market: "AU", code: "ZZA" });
    expect(v).toMatchObject({
      score: 55,
      drivers: ["Calmer than most shares"],
      trial: {
        status: "unproven",
        nights: 3,
        text: "Unproven: the score is being checked against random picks (3 of 20 nights so far)",
      },
    });
    expect(v!.dayText).toMatch(/^End of day, Tue 5 Mar/);
    expect(JSON.stringify(v)).not.toMatch(/T\d\d:\d\d/); // no run time
    expect(await loadScoreView(db, { market: "AU", code: "NONE" })).toBeNull();
  });

  it("a stored verdict decides the label: FAIL says information only", async () => {
    expect((await loadScoreTrial(db, "AU")).status).toBe("unproven");
    await record(SCORE_TRIAL_JOB, `${SCORE_TRIAL_JOB}:AU`, {
      state: "decided",
      verdict: "FAIL",
      nights: 20,
    });
    expect(await loadScoreTrial(db, "AU")).toEqual({
      status: "fail",
      nights: 20,
      text: "The score did not beat random picks in its first test; shown for information only",
    });
  });

  it("the market column gives only the latest night's scores", async () => {
    const c = await loadScoreColumn(db, { market: "AU", codes: ["ZZA", "ZZB", "ZZC"] });
    expect([...c.scores]).toEqual([
      ["ZZA", 55],
      ["ZZB", 91],
    ]);
    expect(c.status).toBe("unproven");
  });
});
