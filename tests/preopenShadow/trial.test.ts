// @vitest-environment node
// D-1869: the pre-registered forward check of the pre-open shadow pass: the return math (open of S to the close of
// the 5th session counting S as 1), pending/decided, no look-ahead, the re-base rule, reproducible draws, and the
// stored verdict that never changes.
import type { Client, InStatement } from "@libsql/client";
import { afterAll, describe, expect, it } from "vitest";
import { addDays, isWeekend } from "@/lib/data/calendar";
import { barKey, type TrialBar } from "@/lib/picks/unprovenTrial";
import {
  PREOPEN_TRIAL_JOB,
  PREOPEN_TRIAL_SESSIONS,
  preopenReturn,
  preopenTrialVerdict,
  readPreopenVerdict,
  runPreopenTrial,
  sameDayReturn,
  type ShadowSession,
} from "@/lib/preopenShadow/trial";
import { PREOPEN_SHADOW_JOB } from "@/lib/preopenShadow/store";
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
const ret = (k: number) => k * 0.002; // Z01 +0.2 % ... Z20 +4 %

/** Every session opens at OPEN; the close is OPEN*(1+f(k)), so a trade open(S) -> close(S+4) returns f(k). */
function bars(f: (k: number) => number) {
  const out = new Map<string, TrialBar>();
  for (const d of ALL) {
    CODES.forEach((c, k) => {
      out.set(barKey(c, d), { o: OPEN, c: BigInt(Math.round(Number(OPEN) * (1 + f(k + 1)))) });
    });
  }
  return out;
}
const sess = (n: number, cands: string[] = ["Z20", "Z19"]): ShadowSession[] =>
  ALL.slice(0, n).map((d) => ({ d, candidates: cands, pool: CODES }));
const run = (s: ShadowSession[], b: Map<string, TrialBar>, asOfD: string) =>
  runPreopenTrial({ sessions: s, bars: b, calendar: [], asOfD });
const AS_OF = ALL[19 + 4]!; // the 5th session of the 20th session

describe("preopenReturn (D-1869)", () => {
  const b = bars(ret);
  it("buys at the open of S and sells at the close of the 5th session counting S as 1, less 0.5 %", () => {
    expect(preopenReturn("Z10", ALL[0]!, b, [], ALL[4]!)).toBeCloseTo(0.02 - 0.005, 9);
    expect(preopenReturn("Z10", ALL[0]!, b, [], ALL[3]!)).toBeNull(); // 5th session not yet closed
    expect(sameDayReturn("Z10", ALL[0]!, b)).toBeCloseTo(0.02 - 0.005, 9);
  });
  it("drops a raw 2x jump and a missing bar", () => {
    const m = new Map(b);
    m.set(barKey("Z10", ALL[4]!), { o: OPEN, c: OPEN * 2n });
    expect(preopenReturn("Z10", ALL[0]!, m, [], ALL[4]!)).toBeNull();
    expect(preopenReturn("NOPE", ALL[0]!, m, [], ALL[4]!)).toBeNull();
  });
});

describe("runPreopenTrial (D-1869)", () => {
  const b = bars(ret);
  it("is pending below 20 counted sessions and counts only sessions whose 5th session is on or before asOf", () => {
    const s = sess(24);
    expect(run(s, b, ALL[18 + 4]!)).toEqual({ state: "pending", sessions: 19 });
    expect(run(s, b, ALL[10 + 4]!)).toEqual({ state: "pending", sessions: 11 });
    expect(run(s, b, ALL[0]!)).toEqual({ state: "pending", sessions: 0 });
  });

  it("does not count a session without a candidate that has a return", () => {
    const s = sess(24).map((x, i) => (i < 5 ? { ...x, candidates: [] } : x));
    expect(run(s, b, ALL[23 + 4]!)).toEqual({ state: "pending", sessions: 19 });
  });

  it("PASSes when the candidates beat the 90th percentile of random draws, and reports the same-day mean", () => {
    const r = run(sess(24), b, AS_OF);
    expect(r.state).toBe("decided");
    if (r.state !== "decided") return;
    expect(r.verdict).toBe("PASS");
    expect(r.sessions).toBe(PREOPEN_TRIAL_SESSIONS);
    expect(r.candidates).toBe(40);
    expect(r.meanPpm).toBe(Math.round(((0.04 + 0.038) / 2 - 0.005) * 1e6));
    expect(r.meanPpm).toBeGreaterThanOrEqual(r.p90Ppm);
    expect(r.sameDayMeanPpm).toBe(r.meanPpm); // this synthetic open-to-close is the same on every day
    expect(r.decidedD).toBe(ALL[19 + 4]);
  });

  it("FAILs when the candidates lose money, even though they are the best of the pool", () => {
    const down = bars((k) => -0.06 + k * 0.002); // every name falls, Z20 least
    const r = run(sess(24, ["Z20"]), down, AS_OF);
    expect(r.state === "decided" && r.verdict).toBe("FAIL");
    if (r.state === "decided") {
      expect(r.meanPpm).toBeLessThan(0);
      expect(r.meanPpm).toBeGreaterThanOrEqual(r.p90Ppm); // beats random, still not PASS: the mean is below zero
    }
  });

  it("FAILs when the candidates are the worst names of the pool", () => {
    const r = run(sess(24, ["Z01", "Z02"]), b, AS_OF);
    expect(r.state === "decided" && r.verdict).toBe("FAIL");
  });

  it("is deterministic and the first 20 counted sessions are the window", () => {
    const a = run(sess(24), b, AS_OF);
    expect(run([...sess(24)].reverse(), b, AS_OF)).toEqual(a);
    expect(run(sess(24), b, ALL[40]!)).toEqual(a);
    expect(run(sess(24), b, AS_OF)).toEqual(a);
  });

  it("drops a re-based code from the candidates and from the pool", () => {
    const m = new Map(b);
    m.set(barKey("Z19", ALL[4]!), { o: OPEN, c: OPEN * 3n }); // re-based on the first session
    const r = run(sess(24), m, AS_OF);
    expect(r.state).toBe("decided");
    if (r.state === "decided") expect(r.candidates).toBe(39);
  });
});

describe("preopenTrialVerdict (D-1869)", () => {
  let db: Client;
  const putSession = (d: string) =>
    db.execute({
      sql: `INSERT INTO run_record (job, market, concurrency_key, scheduled_for, started_at, status, items_processed, details_json)
            VALUES (?, 'AU', ?, ?, ?, 'success', 2, ?)`,
      args: [
        PREOPEN_SHADOW_JOB,
        `preopen-shadow:AU:${d}`,
        d,
        `${d}T00:00:00.000Z`,
        JSON.stringify({
          version: "PO.v1",
          d,
          prevD: d,
          status: "candidates",
          candidates: [
            { code: "Z20", tier: "U1", annIds: [1], reason: "ps_after_cutoff" },
            { code: "Z19", tier: "U1", annIds: [2], reason: "ps_after_cutoff" },
          ],
          announcements: 2,
          pool: CODES,
        }),
      ],
    });
  const putBars = async () => {
    const stmts: InStatement[] = [];
    for (const [k, v] of bars(ret)) {
      const [code, d] = k.split("|");
      const o = Number(v.o) / 1e6;
      const c = Number(v.c) / 1e6;
      stmts.push({
        sql: `INSERT OR IGNORE INTO price_bar (market, code, d, o, h, l, c, volume, source, ingested_at, published_at)
              VALUES ('AU', ?, ?, ?, ?, ?, ?, 1000, 'test', ?, ?)`,
        args: [
          code!,
          d!,
          o,
          Math.max(o, c),
          Math.min(o, c),
          c,
          `${d}T00:00:00.000Z`,
          `${d}T00:00:00.000Z`,
        ],
      });
    }
    await db.batch(stmts, "write");
  };

  it("stores progress while pending, decides once from stored rows and never changes the verdict", async () => {
    db = await freshDb("main");
    for (const d of ALL.slice(0, 24)) await putSession(d);
    await putBars();
    const q = { market: "AU", calendar: [], now: "2030-06-01T00:00:00.000Z" };
    const pending = await preopenTrialVerdict(db, { ...q, asOfD: ALL[10 + 4]! });
    expect(pending).toEqual({ state: "pending", sessions: 11 });
    expect(await readPreopenVerdict(db, "AU")).toBeNull();
    const v = await preopenTrialVerdict(db, { ...q, asOfD: AS_OF });
    expect(v.state).toBe("decided");
    expect(await readPreopenVerdict(db, "AU")).toEqual(v);
    // later asOf days change nothing: the stored verdict is returned
    expect(await preopenTrialVerdict(db, { ...q, asOfD: ALL[40]! })).toEqual(v);
    const n = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM run_record WHERE job = ?",
      args: [PREOPEN_TRIAL_JOB],
    });
    expect(Number(n.rows[0]!.n)).toBe(1);
  });
});
