// @vitest-environment node
// D-1868: the pre-registered forward check of the ML ranker (shadow): pending below 20 counted nights, PASS and the
// two ways to FAIL, the comparison with the universe score and the SL picks, no look-ahead, the stored verdict, and
// the nightly shadow step (stored once, a rerun keeps the first row, a failure of the trial never stops it).
import type { Client, InStatement } from "@libsql/client";
import { afterAll, describe, expect, it } from "vitest";
import { addDays, isWeekend } from "@/lib/data/calendar";
import type { DayBar } from "@/lib/picks/shortlist";
import { barKey, mulberry32, type TrialBar } from "@/lib/picks/unprovenTrial";
import type { LoadedBars } from "@/lib/picks/shortlistLoad";
import {
  ML_SHADOW_JOB,
  ML_TRIAL_JOB,
  ML_TRIAL_NIGHTS,
  loadMlTrialInput,
  mlTrialVerdict,
  readMlVerdict,
  runMlTrial,
  type MlNight,
} from "@/lib/scores/mlTrial";
import { runMlShadowNight } from "@/lib/scores/mlShadowNight";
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

/** Every session's open is OPEN and its close carries the code's return, so a night's trade returns `ret(k)`. */
function bars(ret: (k: number) => number) {
  const out = new Map<string, TrialBar>();
  for (const d of ALL) {
    CODES.forEach((c, k) => {
      out.set(barKey(c, d), { o: OPEN, c: BigInt(Math.round(Number(OPEN) * (1 + ret(k + 1)))) });
    });
  }
  return out;
}
const rising = (k: number) => k * 0.002;
const ranksOf = (f: (k: number) => number) => new Map(CODES.map((c, k) => [c, f(k + 1)] as const));
const nights = (n: number, make: (d: string) => Partial<MlNight>): MlNight[] =>
  ALL.slice(0, n).map((d) => ({ d, ranks: ranksOf((k) => k), universe: null, sl: [], ...make(d) }));
const run = (ns: MlNight[], b: Map<string, TrialBar>, asOfD: string) =>
  runMlTrial({ nights: ns, bars: b, calendar: [], asOfD });
const AS_OF = ALL[24 + 4]!;

describe("runMlTrial (D-1868)", () => {
  const b = bars(rising);
  const good = nights(24, () => ({ universe: ranksOf((k) => (k * 7) % 20) })); // an unrelated universe score

  it("is pending below 20 counted nights and counts only nights whose 5th session is on or before asOf", () => {
    expect(run(good, b, ALL[18 + 5]!)).toEqual({ state: "pending", nights: 19 });
    expect(run(good, b, ALL[18 + 4]!)).toEqual({ state: "pending", nights: 18 });
    expect(run(good, b, ALL[0]!)).toEqual({ state: "pending", nights: 0 });
  });

  it("PASSes when ML beats its bottom fifth, random draws and the universe score", () => {
    const r = run(good, b, AS_OF);
    expect(r.state).toBe("decided");
    if (r.state !== "decided") return;
    expect(r.verdict).toBe("PASS");
    expect(r.nights).toBe(ML_TRIAL_NIGHTS);
    expect(r.meanSpreadPpm).toBeGreaterThan(0);
    expect(r.mlTopPpm).toBeGreaterThanOrEqual(r.p90Ppm);
    expect(r.universeNights).toBe(20);
    expect(r.mlTopOnUniversePpm!).toBeGreaterThanOrEqual(r.universeTopPpm!);
    expect(r.decidedD).toBe(ALL[19 + 5]);
  });

  it("is deterministic and never reads past the window", () => {
    const a = run(good, b, AS_OF);
    expect(run([...good].reverse(), b, AS_OF)).toEqual(a);
    expect(run(good, b, ALL[40]!)).toEqual(a); // later nights change nothing: the first 20 are the window
  });

  it("FAILs when the ranks run against the returns", () => {
    const r = run(
      nights(24, () => ({ ranks: ranksOf((k) => 21 - k), universe: ranksOf((k) => k) })),
      b,
      AS_OF,
    );
    expect(r.state === "decided" && r.verdict).toBe("FAIL");
    if (r.state === "decided") expect(r.meanSpreadPpm).toBeLessThan(0);
  });

  it("FAILs when the universe score's top fifth is better, even if ML beats random", () => {
    // ML is right except that one top-fifth company is swapped with a middle one; the universe score is perfect
    const noisy = ranksOf((k) => (k === 20 ? 10.5 : k === 10 ? 20.5 : k));
    const r = run(
      nights(24, () => ({ ranks: noisy, universe: ranksOf((k) => k) })),
      b,
      AS_OF,
    );
    expect(r.state).toBe("decided");
    if (r.state !== "decided") return;
    expect(r.meanSpreadPpm).toBeGreaterThan(0);
    expect(r.mlTopPpm).toBeGreaterThanOrEqual(r.p90Ppm);
    expect(r.mlTopOnUniversePpm!).toBeLessThan(r.universeTopPpm!);
    expect(r.verdict).toBe("FAIL");
  });

  it("FAILs (not measurable) when no night has stored universe scores", () => {
    const r = run(
      nights(24, () => ({})),
      b,
      AS_OF,
    );
    expect(r.state).toBe("decided");
    if (r.state !== "decided") return;
    expect(r.verdict).toBe("FAIL");
    expect(r.universeNights).toBe(0);
    expect(r.universeTopPpm).toBeNull();
    expect(r.mlTopOnUniversePpm).toBeNull();
  });

  it("reports the SL picks of the nights that have them, without letting them decide", () => {
    const withSl = nights(24, (d) => ({
      universe: ranksOf((k) => (k * 7) % 20),
      sl: d === ALL[0] || d === ALL[1] ? ["Z01", "Z02"] : [],
    }));
    const r = run(withSl, b, AS_OF);
    expect(r.state).toBe("decided");
    if (r.state !== "decided") return;
    expect(r.slNights).toBe(2);
    expect(r.slPpm).toBe(Math.round(((0.002 + 0.004) / 2) * 1_000_000 - 5000));
    expect(r.mlTopOnSlPpm!).toBeGreaterThan(r.slPpm!);
    expect(r.verdict).toBe("PASS");
    const none = run(good, b, AS_OF);
    expect(none.state === "decided" && none.slPpm).toBeNull();
  });

  it("drops a company with a re-base from the pool and a night with fewer than 10 companies", () => {
    const rebased = bars(rising);
    for (const d of ALL) rebased.set(barKey("Z20", d), { o: OPEN, c: OPEN * 5n });
    const r = run(good, rebased, AS_OF);
    expect(r.state).toBe("decided");
    const small = nights(24, () => ({
      ranks: new Map(CODES.slice(0, 9).map((c, k) => [c, k] as const)),
    }));
    expect(run(small, b, AS_OF)).toEqual({ state: "pending", nights: 0 });
  });
});

// ---- the stored parts ----

const M = 1_000_000;
function synthBars(nCodes: number, n: number): { loaded: LoadedBars; days: string[] } {
  const rand = mulberry32(21);
  const days = sessions(n);
  const map = new Map<string, DayBar[]>();
  for (let c = 0; c < nCodes; c += 1) {
    const mu = (rand() - 0.5) * 0.006;
    let px = 5 + rand() * 20;
    map.set(
      `Q${String(c).padStart(3, "0")}`,
      days.map((d, i) => {
        const prev = px;
        px *= 1 + mu + (rand() - 0.5) * 0.03;
        return {
          d,
          openMicro: BigInt(Math.round(prev * M)),
          highMicro: BigInt(Math.round(Math.max(prev, px) * 1.01 * M)),
          lowMicro: BigInt(Math.round(Math.min(prev, px) * 0.99 * M)),
          closeMicro: BigInt(Math.round(px * M)),
          volume: 100_000 + i,
        };
      }),
    );
  }
  return { loaded: { codes: [...map.keys()], bars: map, left: new Set(["Q001"]) }, days };
}

describe("runMlShadowNight (D-1868)", () => {
  it("stores the night once in run_record, keeps the first row on a rerun and skips price-break codes", async () => {
    const db = await freshDb("main");
    const { loaded, days } = synthBars(40, 300);
    const d = days[299]!;
    const o = { market: "AU", d, loaded, now: `${d}T09:00:00.000Z`, calendar: [] };
    const a = await runMlShadowNight(db, o);
    expect(a).toMatchObject({ variant: "ML1", scored: 39, written: 1, trial: "pending 0" });
    expect(a.trainDates).toBe(120);
    const rows = await db.execute(
      "SELECT job, concurrency_key, scheduled_for, items_processed, details_json FROM run_record WHERE job = 'ml-shadow'",
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({
      job: ML_SHADOW_JOB,
      concurrency_key: `ml-shadow:AU:${d}`,
      scheduled_for: d,
      items_processed: 39,
    });
    const v = JSON.parse(String(rows.rows[0]!.details_json)) as {
      version: string;
      codes: string[];
      ranks: number[];
    };
    expect(v.version).toBe("ML.v1");
    expect(v.codes).toHaveLength(39);
    expect(v.codes).not.toContain("Q001");
    expect(v.codes).toEqual([...v.codes].sort());
    expect(v.ranks.every((r) => Number.isInteger(r) && r >= 0 && r <= 100)).toBe(true);
    expect(String(rows.rows[0]!.details_json).length).toBeLessThan(2000);
    const again = await runMlShadowNight(db, o);
    expect(again).toMatchObject({ scored: 39, written: 0 });
    const n = await db.execute("SELECT COUNT(*) AS n FROM run_record WHERE job = 'ml-shadow'");
    expect(Number(n.rows[0]!.n)).toBe(1);
  }, 30_000);

  it("reads no price_bar itself: it trains on the bars the shortlist already loaded", async () => {
    const db = await freshDb("main");
    const { loaded, days } = synthBars(40, 300);
    const seen: string[] = [];
    const spy = {
      execute: (st: string | { sql: string }) => {
        seen.push(typeof st === "string" ? st : st.sql);
        return (db as Client).execute(st as never);
      },
    };
    const d = days[299]!;
    await runMlShadowNight(spy as never, {
      market: "AU",
      d,
      loaded,
      now: `${d}T09:00:00.000Z`,
      calendar: [],
    });
    expect(seen.some((q) => q.includes("price_bar"))).toBe(false);
  }, 30_000);

  it("writes nothing when there is too little history", async () => {
    const db = await freshDb("main");
    const { loaded, days } = synthBars(40, 50);
    const r = await runMlShadowNight(db, {
      market: "AU",
      d: days[49]!,
      loaded,
      now: "2030-03-01T09:00:00.000Z",
      calendar: [],
    });
    expect(r).toMatchObject({ scored: 0, written: 0 });
    const n = await db.execute("SELECT COUNT(*) AS n FROM run_record WHERE job = 'ml-shadow'");
    expect(Number(n.rows[0]!.n)).toBe(0);
  });

  it("reports the trial as error when it cannot run, and still stores the night", async () => {
    const db = await freshDb("main");
    const { loaded, days } = synthBars(40, 300);
    const d = days[299]!;
    let broken = false;
    const wrapped = {
      execute: (s: string | { sql: string; args?: unknown[] }) => {
        const sql = typeof s === "string" ? s : s.sql;
        if (sql.includes("FROM universe_score")) {
          broken = true;
          return Promise.reject(new Error("boom"));
        }
        return (db as Client).execute(s as never);
      },
    };
    // a pending trial reads nothing of universe_score, so give it one stored night that does
    await db.execute({
      sql: `INSERT INTO run_record (job, market, concurrency_key, scheduled_for, started_at, status, items_processed, details_json)
            VALUES ('ml-shadow', 'AU', 'ml-shadow:AU:2030-01-02', '2030-01-02', '2030-01-02T09:00:00Z', 'success', 1, ?)`,
      args: [JSON.stringify({ codes: ["Q000"], ranks: [50] })],
    });
    const r = await runMlShadowNight(wrapped as never, {
      market: "AU",
      d,
      loaded,
      now: `${d}T09:00:00.000Z`,
      calendar: [],
    });
    expect(broken).toBe(true);
    expect(r).toMatchObject({ scored: 39, written: 1, trial: "error" });
  }, 30_000);
});

describe("mlTrialVerdict (D-1868)", () => {
  async function seed(db: Client, nNights: number, universe: boolean) {
    const stmts: InStatement[] = [];
    ALL.slice(0, nNights).forEach((d, i) => {
      stmts.push({
        sql: `INSERT INTO run_record (job, market, concurrency_key, scheduled_for, started_at, status, items_processed, details_json)
              VALUES ('ml-shadow', 'AU', ?, ?, ?, 'success', 20, ?)`,
        args: [
          `ml-shadow:AU:${d}`,
          d,
          `${d}T09:00:00Z`,
          JSON.stringify({ codes: CODES, ranks: CODES.map((_, k) => k * 5) }),
        ],
      });
      if (universe && i % 2 === 0) {
        CODES.forEach((c, k) => {
          stmts.push({
            sql: `INSERT INTO universe_score (market, d, code, score, factors_json, drivers_json, version, created_at)
                  VALUES ('AU', ?, ?, ?, '{}', '[]', 'US1', ?)`,
            args: [d, c, (k * 7) % 100, `${d}T09:00:00Z`],
          });
        });
      }
    });
    for (const d of ALL.slice(0, 40)) {
      CODES.forEach((c, k) => {
        const px = (100 * (1 + rising(k + 1))).toFixed(4);
        stmts.push({
          sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
                VALUES ('AU', ?, ?, '100.0000', '200.0000', '50.0000', ?, 1000, 'test', ?, ?)`,
          args: [c, d, px, `${d}T07:00:00Z`, `${d}T07:00:00Z`],
        });
      });
    }
    await db.batch(stmts, "write");
  }

  it("is pending with too few nights (progress stored per night), decides once and stores one verdict", async () => {
    const db = await freshDb("main");
    await seed(db, 24, true);
    const q = { market: "AU", calendar: [] as never[], now: "2030-03-01T09:00:00Z" };
    const early = await mlTrialVerdict(db, { ...q, asOfD: ALL[10 + 5]! });
    expect(early).toEqual({ state: "pending", nights: 11 });
    const prog = await db.execute(
      "SELECT concurrency_key FROM run_record WHERE job = 'ml-trial-progress'",
    );
    expect(prog.rows).toHaveLength(1);
    expect(await readMlVerdict(db, "AU")).toBeNull();

    const done = await mlTrialVerdict(db, { ...q, asOfD: AS_OF });
    expect(done.state).toBe("decided");
    if (done.state !== "decided") return;
    expect(done.verdict).toBe("PASS");
    expect(done.universeNights).toBe(10); // the universe score is stored every other night
    const stored = await readMlVerdict(db, "AU");
    expect(stored).toEqual(done);
    // a later call returns the stored verdict and writes nothing new, whatever the data says
    const later = await mlTrialVerdict(db, { ...q, asOfD: ALL[45]! });
    expect(later).toEqual(done);
    const v = await db.execute(
      `SELECT COUNT(*) AS n FROM run_record WHERE job = '${ML_TRIAL_JOB}'`,
    );
    expect(Number(v.rows[0]!.n)).toBe(1);
  }, 30_000);

  it("reads at most 30 nights", async () => {
    const db = await freshDb("main");
    await seed(db, 40, false);
    const input = await loadMlTrialInput(db, { market: "AU", asOfD: ALL[59]!, calendar: [] });
    expect(input.nights.length).toBeLessThanOrEqual(30);
    expect(input.nights.length).toBeGreaterThan(0);
  }, 30_000);
});
