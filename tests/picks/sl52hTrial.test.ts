// @vitest-environment node
// D-1908: the pre-registered SL.52h forward trial: non-overlapping blocks, the predictable bet fraction, the planted
// +5 % / -5 % edges, the zero-difference rule, the clip, and the verdict stored once. Synthetic data only.
import type { Client } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nthSessionAfter } from "@/lib/picks/generate";
import {
  blockValue,
  buildBlocks,
  clipY,
  eProcess,
  HARM_H,
  lambdaOf,
  nwLower90,
  PASS_K,
  readSl52hVerdict,
  runSl52hTrial,
  SL_52H_SHADOW_JOB,
  SL_52H_TRIAL_JOB,
  sl52hTrialKey,
  sl52hTrialVerdict,
  type StoredSl52h,
} from "@/lib/picks/sl52hTrial";
import { barKey, type TrialBar } from "@/lib/picks/unprovenTrial";
import { pruneRuns, recordSuccessOnce } from "@/lib/runs/runRecord";
import { cleanupTempDbs } from "../db/helpers";
import { MARKET, NOW, sessionList, world, type Sql } from "./harness";

const S = sessionList(3000);
const OPEN = 1_000_000n;
const OURS = ["A1", "A2", "A3", "A4", "A5"];
const THEIRS = ["B1", "B2", "B3", "B4", "B5"];
const night = (d: string, codes = OURS, v1 = THEIRS): StoredSl52h => ({
  version: "t",
  d,
  codes,
  v1,
  pool: [...codes, ...v1],
});

/** Every date's bar: open 1.0; the close of an A code is 1 + edge, of a B code 1 (so every block's x is `edge`). */
function edgeBars(dates: readonly string[], edge: number): Map<string, TrialBar> {
  const bars = new Map<string, TrialBar>();
  for (const d of dates) {
    for (const c of OURS)
      bars.set(barKey(c, d), { o: OPEN, c: BigInt(Math.round(Number(OPEN) * (1 + edge))) });
    for (const c of THEIRS) bars.set(barKey(c, d), { o: OPEN, c: OPEN });
  }
  return bars;
}
const free = (): number => 0;
const LAST = S[S.length - 1]!;
const trial = (nights: StoredSl52h[], edge: number, asOfD = LAST) =>
  runSl52hTrial({ nights, bars: edgeBars(S, edge), calendar: [], asOfD, costOf: free });
const run = (n: number, edge: number, asOfD = LAST) =>
  trial(
    S.slice(0, n).map((d) => night(d)),
    edge,
    asOfD,
  );

describe("blocks (D-1908)", () => {
  it("never overlap: the next block starts on the first night on or after the previous exit", () => {
    for (const every of [1, 3, 7, 20, 25]) {
      const nights = S.filter((_, i) => i % every === 0).slice(0, 400);
      const blocks = buildBlocks(nights, [], LAST);
      expect(blocks.length).toBeGreaterThan(3);
      expect(blocks[0]!.d).toBe(nights[0]);
      for (const [i, b] of blocks.entries()) {
        expect(b.entryD).toBe(nthSessionAfter(b.d, 1, []));
        expect(b.exitD).toBe(nthSessionAfter(b.d, 20, []));
        if (i === 0) continue;
        const prev = blocks[i - 1]!;
        expect(b.d >= prev.exitD).toBe(true);
        expect(nights.filter((n) => n >= prev.exitD)[0]).toBe(b.d); // and it is the FIRST such night
      }
    }
  });

  it("counts a block only once its exit session is on or before the as-of day", () => {
    const exit0 = nthSessionAfter(S[0]!, 20, []);
    const before = S[S.indexOf(exit0) - 1]!;
    expect(buildBlocks(S.slice(0, 30), [], before)).toHaveLength(0);
    expect(buildBlocks(S.slice(0, 30), [], exit0)).toHaveLength(1);
  });
});

describe("the e-process (D-1908)", () => {
  it("lambda is predictable: changing y_i changes neither lambda_i nor the earlier wealth", () => {
    const ys = [0.1, -0.05, 0.2, 0.15, -0.1, 0.3, 0.05];
    for (let i = 0; i < ys.length; i += 1) {
      const alt = ys.map((y, j) => (j === i ? -y + 0.4 : y));
      expect(lambdaOf(alt.slice(0, i))).toBe(lambdaOf(ys.slice(0, i)));
      expect(eProcess(alt).slice(0, i)).toEqual(eProcess(ys).slice(0, i));
    }
    expect(lambdaOf([])).toBe(0); // the prior pseudo-observation has mean 0
  });

  it("lambda is clamped to [0, 0.5]", () => {
    expect(lambdaOf([1, 1, 1, 1])).toBe(0.5);
    expect(lambdaOf([-1, -1, -1, -1])).toBe(0);
  });

  it("PASS at K >= 120 is the e-BH threshold 6 / 0.05, and harm stops at 20", () => {
    expect(PASS_K).toBeCloseTo(120, 9);
    expect(HARM_H).toBe(20);
  });

  it("a planted +5 % per block edge PASSes", () => {
    const s = run(2600, 0.05);
    expect(s.result).toMatchObject({ state: "decided", verdict: "PASS" });
    expect(s.result.state === "decided" && s.result.K).toBeGreaterThanOrEqual(PASS_K);
    expect(s.report.blockMeanX).toBeCloseTo(0.05, 9);
  });

  it("a planted -5 % per block edge stops as HARM, long before any PASS", () => {
    const s = run(2600, -0.05);
    expect(s.result).toMatchObject({ state: "decided", verdict: "HARM" });
    expect(s.result.state === "decided" && s.result.H).toBeGreaterThanOrEqual(HARM_H);
    expect(s.result.state === "decided" && s.result.blocks).toBeLessThan(100);
  });

  it("no edge stays pending, and the decision never looks ahead of the as-of day", () => {
    const flat = run(600, 0);
    expect(flat.result.state).toBe("pending");
    expect(flat.report.K).toBeCloseTo(1, 9);
    const full = run(2600, 0.05).result;
    expect(full.state).toBe("decided");
    const dated = full.state === "decided" ? full.decidedD : "";
    const early = S[S.indexOf(dated) - 1]!;
    expect(run(2600, 0.05, early).result.state).toBe("pending");
    expect(run(2600, 0.05, dated).result).toEqual(full);
  });
});

describe("block value (D-1908)", () => {
  const d0 = "2030-01-03";
  const d1 = "2030-01-30";
  const bars = (ours: number, theirs: number): Map<string, TrialBar> => {
    const m = new Map<string, TrialBar>();
    for (const c of [...OURS, ...THEIRS]) m.set(barKey(c, d0), { o: OPEN, c: OPEN });
    for (const c of OURS)
      m.set(barKey(c, d1), { o: OPEN, c: BigInt(Math.round(1e6 * (1 + ours))) });
    for (const c of THEIRS)
      m.set(barKey(c, d1), { o: OPEN, c: BigInt(Math.round(1e6 * (1 + theirs))) });
    return m;
  };
  it("is the difference of the mean net returns, net of each code's cost", () => {
    expect(blockValue(night("x"), d0, d1, bars(0.1, 0.04), free)).toBeCloseTo(0.06, 9);
    const cost = (c: string): number => (c.startsWith("A") ? 0.01 : 0.005);
    expect(blockValue(night("x"), d0, d1, bars(0.1, 0.04), cost)).toBeCloseTo(0.055, 9);
  });
  it("is 0 when fewer than 2 codes differ", () => {
    const one = night("x", ["A1", "B2", "B3", "B4", "B5"], THEIRS); // only A1 differs
    expect(blockValue(one, d0, d1, bars(0.2, 0), free)).toBe(0);
    expect(blockValue(night("x", THEIRS, THEIRS), d0, d1, bars(0.2, 0), free)).toBe(0);
    const two = night("x", ["A1", "A2", "B3", "B4", "B5"], THEIRS);
    expect(blockValue(two, d0, d1, bars(0.2, 0), free)).toBeCloseTo(0.2 * 0.4, 9);
  });
  it("is 0 when either side has no code with bars, and counts codes with both bars only", () => {
    expect(blockValue(night("x"), d0, d1, new Map(), free)).toBe(0);
    const m = bars(0.1, 0);
    for (const c of THEIRS) m.delete(barKey(c, d1));
    expect(blockValue(night("x"), d0, d1, m, free)).toBe(0);
    const part = bars(0.1, 0);
    for (const c of ["A2", "A3", "A4", "A5"]) part.delete(barKey(c, d0));
    expect(blockValue(night("x"), d0, d1, part, free)).toBeCloseTo(0.1, 9);
  });
  it("is clipped to [-0.5, 0.5] and y = x / 0.5", () => {
    expect(clipY(0.25)).toBe(0.5);
    expect(clipY(0.9)).toBe(1);
    expect(clipY(-3)).toBe(-1);
    // a huge edge and the clip edge give the same wealth path; the report keeps the unclipped x
    expect(run(400, 3).report.K).toBeCloseTo(run(400, 0.5).report.K, 9);
    expect(run(400, 3).report.blockMeanX).toBeCloseTo(3, 9);
  });
});

describe("report (D-1908, never gating)", () => {
  it("overlap share, the all-nights mean and the Newey-West bound", () => {
    const nights = S.slice(0, 120).map((d) => night(d, ["A1", "A2", "B3", "B4", "B5"], THEIRS));
    const s = trial(nights, 0.2); // 3 of 5 codes shared, 2 differ: x = 0.2 * 2/5
    expect(s.report.overlapShare).toBeCloseTo(0.6, 9);
    expect(s.report.allNights.n).toBe(120);
    expect(s.report.allNights.meanH20).toBeCloseTo(0.08, 9);
    // a constant series has no variance: the bound is the mean itself, above -0.2 %
    expect(s.report.allNights.lower90).toBeCloseTo(0.08, 9);
    expect(s.report.allNights.nonInferior).toBe(true);
  });
  it("gives no bound below 40 nights and a lower one for a noisy series", () => {
    expect(nwLower90(Array(39).fill(0.01)).lower90).toBeNull();
    const noisy = Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? 0.05 : -0.05));
    const r = nwLower90(noisy);
    expect(r.lower90!).toBeLessThan(r.mean!);
  });
});

let db: Client;
let sql: Sql;
beforeAll(async () => {
  ({ db, run: sql } = await world());
});
afterAll(cleanupTempDbs);

const rows = async (q: string, args: (string | number)[] = []) =>
  (await db.execute({ sql: q, args })).rows.map((r) => ({ ...r }));

describe("sl52hTrialVerdict store (D-1908)", () => {
  const T = S.slice(0, 700);
  const q = { market: MARKET, asOfD: T[T.length - 1]!, calendar: [] as [], now: NOW };

  it("stays pending without nights, then decides once and keeps the first verdict", async () => {
    expect(await sl52hTrialVerdict(db, q)).toEqual({ state: "pending", blocks: 0 });
    expect(await rows("SELECT 1 FROM run_record WHERE job = ?", [SL_52H_TRIAL_JOB])).toHaveLength(
      0,
    );

    // one night every 20 sessions (each its own block); the A codes end 1.8x, the B codes flat: x clips to 0.5
    const nights = T.filter((_, i) => i % 20 === 0).slice(0, 20);
    for (const d of nights) {
      await recordSuccessOnce(db, {
        job: SL_52H_SHADOW_JOB,
        market: MARKET,
        concurrencyKey: `${SL_52H_SHADOW_JOB}:${MARKET}:${d}`,
        scheduledFor: d,
        now: NOW,
        itemsProcessed: 5,
        details: night(d),
      });
    }
    for (const d of T.slice(0, 420)) {
      for (const c of [...OURS, ...THEIRS]) {
        const close = c.startsWith("A") ? 18_000_000 : 10_000_000;
        await sql(
          `INSERT OR IGNORE INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
           VALUES (?, ?, ?, 10000000, 20000000, 9000000, ?, 1000000, 'test', ?, ?)`,
          [MARKET, c, d, close, `${d}T07:00:00.000Z`, `${d}T07:00:00.000Z`],
        );
      }
    }
    // D-1916: a prune long after the 180-day run retention keeps every stored night, so K and H do not change
    const later = new Date(Date.parse(NOW) + 400 * 86_400_000).toISOString();
    await pruneRuns(db, later, 180);
    expect(await rows("SELECT 1 FROM run_record WHERE job = ?", [SL_52H_SHADOW_JOB])).toHaveLength(
      nights.length,
    );
    const decided = await sl52hTrialVerdict(db, q);
    expect(decided).toMatchObject({ state: "decided", verdict: "PASS", blocks: 13 });
    expect(await readSl52hVerdict(db, MARKET)).toEqual(decided);
    const stored = await rows("SELECT * FROM run_record WHERE job = ?", [SL_52H_TRIAL_JOB]);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ concurrency_key: sl52hTrialKey(MARKET), status: "success" });
    expect(JSON.parse(String(stored[0]!.details_json)).report.blocks).toBe(20); // all 20 nights were stored before the first look;
    await pruneRuns(db, later, 180);
    // a re-run reads the stored verdict and writes nothing
    const again = await sl52hTrialVerdict(db, { ...q, now: "2031-01-01T00:00:00.000Z" });
    expect(again).toEqual(decided);
    expect(await rows("SELECT 1 FROM run_record WHERE job = ?", [SL_52H_TRIAL_JOB])).toHaveLength(
      1,
    );
  });
});
