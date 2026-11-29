// @vitest-environment node
// D-1867: the pre-registered forward check of the universe score: pending below 20 counted nights, PASS and FAIL,
// the no-look-ahead rule, a re-base is not a gain, and the verdict stored once. Synthetic data only.
import { afterAll, describe, expect, it } from "vitest";
import { addDays, isWeekend } from "@/lib/data/calendar";
import { nthSessionAfter } from "@/lib/picks/generate";
import { barKey, type TrialBar } from "@/lib/picks/unprovenTrial";
import {
  SCORE_TRIAL_NIGHTS,
  readScoreProgress,
  readScoreVerdict,
  runScoreTrial,
  scoreReturn,
  scoreTrialVerdict,
  type ScoredNight,
} from "@/lib/scores/scoreTrial";
import { cleanupTempDbs, freshDb } from "../db/helpers";

afterAll(cleanupTempDbs);

const START = "2030-01-02";
const sessions = (n: number): string[] => {
  const out: string[] = [];
  for (let d = START; out.length < n; d = addDays(d, 1)) if (!isWeekend(d)) out.push(d);
  return out;
};
const ALL = sessions(60);
const CODES = Array.from({ length: 20 }, (_, i) => `Z${String(i + 1).padStart(2, "0")}`);
const OPEN = 100_000_000n;

/** `nights` scored nights; the 20 codes score 1..20; `ret(score)` is the code's gross 5-session return. */
function world(nights: number, ret: (score: number) => number) {
  const ns: ScoredNight[] = [];
  const bars = new Map<string, TrialBar>();
  for (let i = 0; i < nights; i += 1) {
    const d = ALL[i]!;
    ns.push({ d, scores: new Map(CODES.map((c, k) => [c, k + 1])) });
  }
  // every session's open is OPEN and its close carries the code's return: a night's trade (open of the 1st session,
  // close of the 5th) then returns exactly `ret(score)`
  for (const d of ALL) {
    CODES.forEach((c, k) => {
      bars.set(barKey(c, d), { o: OPEN, c: BigInt(Math.round(Number(OPEN) * (1 + ret(k + 1)))) });
    });
  }
  return { nights: ns, bars };
}
const run = (w: ReturnType<typeof world>, asOfD: string) =>
  runScoreTrial({ nights: w.nights, bars: w.bars, calendar: [], asOfD });

describe("runScoreTrial (D-1867)", () => {
  const rising = world(24, (s) => s * 0.002); // the higher the score, the higher the return
  const AS_OF_24 = ALL[24 + 4]!;

  it("is pending below 20 counted nights, counting only nights whose 5th session is on or before asOf", () => {
    // the 5th session of night index 18 (the 19th night)
    expect(run(rising, ALL[18 + 5]!)).toEqual({ state: "pending", nights: 19 });
    expect(run(rising, ALL[18 + 4]!)).toEqual({ state: "pending", nights: 18 });
    expect(run(rising, ALL[0]!)).toEqual({ state: "pending", nights: 0 });
  });

  it("PASSes when the top fifth beats the bottom fifth and the 90th percentile of random draws", () => {
    const r = run(rising, AS_OF_24);
    expect(r.state).toBe("decided");
    if (r.state !== "decided") return;
    expect(r.verdict).toBe("PASS");
    expect(r.nights).toBe(SCORE_TRIAL_NIGHTS);
    expect(r.meanSpreadPpm).toBeGreaterThan(0);
    expect(r.topMeanPpm).toBeGreaterThanOrEqual(r.p90Ppm);
    expect(r.beatMedianPct).toBe(100);
    // the window is the first 20 nights: the 5th session after the 20th night
    expect(r.decidedD).toBe(ALL[19 + 5]);
  });

  it("FAILs when the high scores did worse", () => {
    const r = run(
      world(24, (s) => -s * 0.002),
      AS_OF_24,
    );
    expect(r).toMatchObject({ state: "decided", verdict: "FAIL" });
    if (r.state === "decided") expect(r.meanSpreadPpm).toBeLessThan(0);
  });

  it("FAILs a positive spread when the top fifth stays below the random draws' 90th percentile", () => {
    // top fifth -1 %, bottom fifth -5 %, everything in between +5 %
    const w = world(24, (s) => (s > 16 ? -0.01 : s <= 4 ? -0.05 : 0.05));
    const r = run(w, AS_OF_24);
    expect(r).toMatchObject({ state: "decided", verdict: "FAIL" });
    if (r.state === "decided") expect(r.meanSpreadPpm).toBeGreaterThan(0);
  });

  it("is the same every time (seeded) and later nights or bars never change the decided window", () => {
    const a = run(rising, AS_OF_24);
    expect(run(rising, AS_OF_24)).toEqual(a);
    // more nights after the window, and bars after asOf, change nothing
    const more = world(30, (s) => s * 0.002);
    expect(run(more, ALL[30 + 4]!)).toEqual(a);
    const cut = new Map([...rising.bars].filter(([k]) => k.split("|")[1]! <= AS_OF_24));
    expect(runScoreTrial({ ...rising, bars: cut, calendar: [], asOfD: AS_OF_24 })).toEqual(a);
  });

  it("scoreReturn: not finished is null, a missing bar is null, a 2x re-base is not a gain, cost is 0.5 %", () => {
    const bars = new Map<string, TrialBar>();
    const d = ALL[0]!;
    const first = nthSessionAfter(d, 1, []);
    const fifth = nthSessionAfter(d, 5, []);
    bars.set(barKey("ZZ", first), { o: OPEN, c: OPEN });
    expect(scoreReturn("ZZ", d, bars, [], fifth)).toBeNull(); // the 5th bar is missing
    bars.set(barKey("ZZ", fifth), { o: OPEN, c: OPEN * 2n });
    expect(scoreReturn("ZZ", d, bars, [], fifth)).toBeNull(); // a re-base
    bars.set(barKey("ZZ", fifth), { o: OPEN, c: (OPEN * 11n) / 10n });
    expect(scoreReturn("ZZ", d, bars, [], addDays(fifth, -1))).toBeNull(); // not finished
    expect(scoreReturn("ZZ", d, bars, [], fifth)).toBeCloseTo(0.1 - 0.005, 9);
  });

  it("needs at least 10 companies with both bars to count a night", () => {
    const w = world(24, (s) => s * 0.002);
    const thin = new Map(w.bars);
    for (const c of CODES.slice(0, 12)) for (const d of ALL) thin.delete(barKey(c, d)); // 8 left
    expect(runScoreTrial({ nights: w.nights, bars: thin, calendar: [], asOfD: AS_OF_24 })).toEqual({
      state: "pending",
      nights: 0,
    });
  });
});

describe("scoreTrialVerdict (the stored verdict, D-1867)", () => {
  async function seeded(nights: number) {
    const db = await freshDb("main");
    const w = world(nights, (s) => s * 0.002);
    const stmts = [];
    for (const n of w.nights) {
      for (const [code, score] of n.scores) {
        stmts.push({
          sql: `INSERT INTO universe_score (market, d, code, score, factors_json, drivers_json, version, created_at)
                VALUES ('AU', ?, ?, ?, '{}', '[]', 'US1', ?)`,
          args: [n.d, code, score, `${n.d}T09:00:00.000Z`],
        });
      }
    }
    for (const [k, b] of w.bars) {
      const [code, d] = k.split("|") as [string, string];
      stmts.push({
        sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
              VALUES ('AU', ?, ?, ?, ?, ?, ?, 1000, 'test', ?, ?)`,
        args: [
          code,
          d,
          Number(b.o) / 1e6,
          Number(b.c > b.o ? b.c : b.o) / 1e6,
          Number(b.c < b.o ? b.c : b.o) / 1e6,
          Number(b.c) / 1e6,
          `${d}T07:00:00.000Z`,
          `${d}T07:00:00.000Z`,
        ],
      });
    }
    await db.batch(stmts, "write");
    return db;
  }

  it("stores the progress while pending and the verdict once when decided; a rerun keeps the first", async () => {
    const db = await seeded(24);
    const q = (asOfD: string) => ({
      market: "AU",
      asOfD,
      calendar: [],
      now: `${asOfD}T10:00:00.000Z`,
    });
    expect(await scoreTrialVerdict(db, q(ALL[16 + 5]!))).toEqual({ state: "pending", nights: 17 });
    expect(await readScoreProgress(db, "AU")).toBe(17);
    expect(await readScoreVerdict(db, "AU")).toBeNull();
    const first = await scoreTrialVerdict(db, q(ALL[19 + 5]!));
    expect(first).toMatchObject({ state: "decided", verdict: "PASS" });
    expect(await readScoreVerdict(db, "AU")).toEqual(first);
    // later days: the stored verdict is returned and no second verdict row exists
    expect(await scoreTrialVerdict(db, q(ALL[28]!))).toEqual(first);
    const n = await db.execute("SELECT COUNT(*) AS n FROM run_record WHERE job = 'score-trial'");
    expect(Number(n.rows[0]!.n)).toBe(1);
  }, 120_000);
});
