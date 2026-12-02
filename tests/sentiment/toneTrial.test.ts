// @vitest-environment node
// D-1872: the pre-registered forward check of the announcement tone: return math (open of the 1st session after D to the
// close of the 5th), pending/decided, no look-ahead, reproducible draws, and the stored verdict that never changes.
import type { Client, InStatement } from "@libsql/client";
import { afterAll, describe, expect, it } from "vitest";
import { addDays, isWeekend } from "@/lib/data/calendar";
import { barKey, type TrialBar } from "@/lib/picks/unprovenTrial";
import { TONE_SHADOW_JOB } from "@/lib/sentiment/toneNight";
import {
  TONE_TRIAL_JOB,
  TONE_TRIAL_SESSIONS,
  readToneVerdict,
  runToneTrial,
  toneReturn,
  toneTrialVerdict,
  type ToneSession,
} from "@/lib/sentiment/toneTrial";
import { cleanupTempDbs, freshDb } from "../db/helpers";

afterAll(cleanupTempDbs);

const START = "2030-01-02";
const sessions = (n: number): string[] => {
  const out: string[] = [];
  for (let d = START; out.length < n; d = addDays(d, 1)) if (!isWeekend(d)) out.push(d);
  return out;
};
const ALL = sessions(70);
const CODES = Array.from({ length: 20 }, (_, i) => `Z${String(i + 1).padStart(2, "0")}`);
const OPEN = 100_000_000n;
const ret = (k: number) => k * 0.002; // Z01 +0.2 % ... Z20 +4 %

/** Every session opens at OPEN; the close is OPEN*(1+f(k)), so open(D+1) -> close(D+5) returns f(k). */
function bars(f: (k: number) => number) {
  const out = new Map<string, TrialBar>();
  for (const d of ALL) {
    CODES.forEach((c, k) => {
      out.set(barKey(c, d), { o: OPEN, c: BigInt(Math.round(Number(OPEN) * (1 + f(k + 1)))) });
    });
  }
  return out;
}
const sess = (
  n: number,
  pos: string[] = ["Z20", "Z19", "Z18"],
  neg: string[] = ["Z01", "Z02"],
): ToneSession[] => ALL.slice(0, n).map((d) => ({ d, positive: pos, negative: neg, pool: CODES }));
const run = (s: ToneSession[], b: Map<string, TrialBar>, asOfD: string) =>
  runToneTrial({ sessions: s, bars: b, calendar: [], asOfD });
const AS_OF = ALL[19 + 5]!; // the 5th session after the 20th session

describe("toneReturn (D-1872)", () => {
  const b = bars(ret);
  it("buys at the open of the 1st session after D and sells at the close of the 5th, less 0.5 %", () => {
    expect(toneReturn("Z10", ALL[0]!, b, [], ALL[5]!)).toBeCloseTo(0.02 - 0.005, 9);
    expect(toneReturn("Z10", ALL[0]!, b, [], ALL[4]!)).toBeNull(); // the 5th session is not yet closed
  });
  it("uses the entry open and the exit close of the right days", () => {
    const m = new Map(b);
    m.set(barKey("Z10", ALL[1]!), { o: 50_000_000n, c: OPEN }); // entry open of D=ALL[0]
    m.set(barKey("Z10", ALL[5]!), { o: OPEN, c: 60_000_000n });
    expect(toneReturn("Z10", ALL[0]!, m, [], ALL[5]!)).toBeCloseTo(0.2 - 1 - 0.005 + 1, 9);
  });
  it("drops a raw 2x jump and a missing bar", () => {
    const m = new Map(b);
    m.set(barKey("Z10", ALL[5]!), { o: OPEN, c: OPEN * 2n });
    expect(toneReturn("Z10", ALL[0]!, m, [], ALL[5]!)).toBeNull();
    expect(toneReturn("NOPE", ALL[0]!, m, [], ALL[5]!)).toBeNull();
  });
});

describe("runToneTrial (D-1872)", () => {
  const b = bars(ret);
  it("is pending below 20 counted sessions and counts only finished sessions", () => {
    const s = sess(24);
    expect(run(s, b, ALL[18 + 5]!)).toEqual({ state: "pending", sessions: 19 });
    expect(run(s, b, ALL[10 + 5]!)).toEqual({ state: "pending", sessions: 11 });
    expect(run(s, b, ALL[0]!)).toEqual({ state: "pending", sessions: 0 });
  });

  it("does not count a session with fewer than 3 positive-tone codes that have a return", () => {
    const s = sess(24).map((x, i) => (i < 5 ? { ...x, positive: ["Z20", "Z19"] } : x));
    expect(run(s, b, ALL[23 + 5]!)).toEqual({ state: "pending", sessions: 19 });
  });

  it("PASSes when positive beats zero, the 90th percentile of random draws and the negative-tone codes", () => {
    const r = run(sess(24), b, AS_OF);
    expect(r.state).toBe("decided");
    if (r.state !== "decided") return;
    expect(r.verdict).toBe("PASS");
    expect(r.sessions).toBe(TONE_TRIAL_SESSIONS);
    expect(r.positiveCodes).toBe(60);
    expect(r.negativeCodes).toBe(40);
    expect(r.positivePpm).toBe(Math.round(((0.04 + 0.038 + 0.036) / 3 - 0.005) * 1e6));
    expect(r.negativePpm).toBe(Math.round(((0.002 + 0.004) / 2 - 0.005) * 1e6));
    expect(r.positivePpm).toBeGreaterThanOrEqual(r.p90Ppm);
    expect(r.decidedD).toBe(ALL[19 + 5]);
  });

  it("FAILs when the positive codes lose money, even though they are the best of the pool", () => {
    const down = bars((k) => -0.06 + k * 0.002);
    const r = run(sess(24), down, AS_OF);
    expect(r.state === "decided" && r.verdict).toBe("FAIL");
    if (r.state === "decided") expect(r.positivePpm).toBeLessThan(0);
  });

  it("FAILs when the positive codes are the worst names of the pool", () => {
    const r = run(sess(24, ["Z01", "Z02", "Z03"], ["Z20"]), b, AS_OF);
    expect(r.state === "decided" && r.verdict).toBe("FAIL");
  });

  it("FAILs when positive does not beat negative, and when there is no negative-tone return", () => {
    const r1 = run(sess(24, ["Z20", "Z19", "Z18"], ["Z17"]), b, AS_OF);
    expect(r1.state === "decided" && r1.verdict).toBe("PASS"); // Z17 +3.4 % < Z18..Z20
    const r2 = run(sess(24, ["Z20", "Z19", "Z18"], ["Z20"]), b, AS_OF);
    expect(r2.state === "decided" && r2.verdict).toBe("FAIL"); // negative above the positive mean
    const r3 = run(sess(24, ["Z20", "Z19", "Z18"], []), b, AS_OF);
    expect(r3.state === "decided" && r3.verdict).toBe("FAIL");
    if (r3.state === "decided") expect(r3.negativeSessions).toBe(0);
  });

  it("is deterministic, reproducible draws, and the first 20 counted sessions are the window", () => {
    const a = run(sess(24), b, AS_OF);
    expect(run([...sess(24)].reverse(), b, AS_OF)).toEqual(a);
    expect(run(sess(24), b, ALL[40]!)).toEqual(a);
    expect(run(sess(24), b, AS_OF)).toEqual(a);
  });

  it("drops a re-based code from the positive set and from the pool", () => {
    const m = new Map(b);
    m.set(barKey("Z19", ALL[5]!), { o: OPEN, c: OPEN * 3n });
    const r = run(sess(24, ["Z20", "Z19", "Z18", "Z17"]), m, AS_OF);
    expect(r.state).toBe("decided");
    if (r.state === "decided") expect(r.positiveCodes).toBe(79);
  });
});

describe("toneTrialVerdict (D-1872)", () => {
  let db: Client;
  const putSession = (d: string) =>
    db.execute({
      sql: `INSERT INTO run_record (job, market, concurrency_key, scheduled_for, started_at, status, items_processed, details_json)
            VALUES (?, 'AU', ?, ?, ?, 'success', 3, ?)`,
      args: [
        TONE_SHADOW_JOB,
        `tone-shadow:AU:${d}`,
        d,
        `${d}T00:00:00.000Z`,
        JSON.stringify({
          version: "TONE.v1",
          d,
          prevD: d,
          positive: ["Z18", "Z19", "Z20"],
          negative: ["Z01", "Z02"],
          announcements: 5,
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
    const pending = await toneTrialVerdict(db, { ...q, asOfD: ALL[10 + 5]! });
    expect(pending).toEqual({ state: "pending", sessions: 11 });
    expect(await readToneVerdict(db, "AU")).toBeNull();
    const v = await toneTrialVerdict(db, { ...q, asOfD: AS_OF });
    expect(v.state).toBe("decided");
    expect(await readToneVerdict(db, "AU")).toEqual(v);
    expect(await toneTrialVerdict(db, { ...q, asOfD: ALL[40]! })).toEqual(v);
    const n = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM run_record WHERE job = ?",
      args: [TONE_TRIAL_JOB],
    });
    expect(Number(n.rows[0]!.n)).toBe(1);
  });
});
