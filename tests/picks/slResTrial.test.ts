// @vitest-environment node
// D-1877: the sl-res forward trial (D-1862 rule, own seed), its per-night excess series (the D-1881 hook), the SL.v1
// report line, and the stored verdict. Synthetic data only.
import type { Client } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nthSessionAfter } from "@/lib/picks/generate";
import {
  loadSlResTrialInput,
  nightlyExcess,
  readSlResVerdict,
  runSlResTrial,
  SL_RES_TRIAL_JOB,
  SL_RES_TRIAL_SEED,
  slResTrialVerdict,
  type SlResTrialInput,
} from "@/lib/picks/slResTrial";
import { SL_RES_SHADOW_JOB, type StoredSlRes } from "@/lib/picks/slResNight";
import { barKey, runTrial, TRIAL_SEED, type TrialBar } from "@/lib/picks/unprovenTrial";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { sequentialVerdict } from "@/lib/scores/sequential";
import { cleanupTempDbs } from "../db/helpers";
import { MARKET, NOW, SESSIONS, addBars, world, type Sql } from "./harness";

const NIGHTS = SESSIONS.slice(0, 25);
const POOL = Array.from({ length: 40 }, (_, i) => `P${String(i).padStart(2, "0")}`);
const OPEN = 1_000_000n;
const poolR = (i: number, n: number): number => (((i * 7 + n * 3) % 11) - 5) / 100;
const LATE = SESSIONS[80]!;

/** "OUR" returns `ours` net of the 0.5 % cost on every night, the v1 code `v1r`, the pool a spread. */
function input(ours: number, count: number, asOfD: string, v1r = 0): SlResTrialInput {
  const bars = new Map<string, TrialBar>();
  const put = (code: string, d: string, r: number) => {
    const first = nthSessionAfter(d, 1, []);
    const last = nthSessionAfter(d, 5, []);
    bars.set(barKey(code, first), { o: OPEN, c: bars.get(barKey(code, first))?.c ?? OPEN });
    bars.set(barKey(code, last), {
      o: bars.get(barKey(code, last))?.o ?? OPEN,
      c: BigInt(Math.round(Number(OPEN) * (1 + r + 0.005))),
    });
  };
  const picks: { d: string; code: string }[] = [];
  const v1Picks: { d: string; code: string }[] = [];
  const pools = new Map<string, string[]>();
  for (const [n, d] of NIGHTS.slice(0, count).entries()) {
    picks.push({ d, code: "OUR" });
    put("OUR", d, ours);
    v1Picks.push({ d, code: "V1" });
    put("V1", d, v1r);
    POOL.forEach((c, i) => put(c, d, poolR(i, n)));
    pools.set(d, POOL);
  }
  return { picks, v1Picks, bars, pools, calendar: [], asOfD };
}

describe("runSlResTrial (D-1877)", () => {
  it("uses the pre-registered seed 0x1877_0001, not the D-1862 one", () => {
    expect(SL_RES_TRIAL_SEED).toBe(0x1877_0001);
    expect(SL_RES_TRIAL_SEED).not.toBe(TRIAL_SEED);
  });

  it("is pending with fewer than 20 nights", () => {
    const s = runSlResTrial(input(0.2, 19, LATE));
    expect(s.result).toEqual({ state: "pending", nights: 19, picks: 19 });
    expect(s.excess).toHaveLength(19);
  });

  it("PASSes a pick far above the pool and FAILs one far below, on the D-1862 rule", () => {
    const up = runSlResTrial(input(0.2, 22, LATE)).result;
    expect(up).toMatchObject({ state: "decided", verdict: "PASS", nights: 20, picks: 20 });
    expect(up.state === "decided" && up.percentile).toBe(100);
    const down = runSlResTrial(input(-0.2, 22, LATE)).result;
    expect(down).toMatchObject({ state: "decided", verdict: "FAIL" });
    // the same rule as D-1862: the trial is runTrial with its own seed
    expect(up).toEqual(runTrial(input(0.2, 22, LATE), SL_RES_TRIAL_SEED));
  });

  it("is deterministic, and the window never moves with later nights", () => {
    const a = runSlResTrial(input(0.01, 22, LATE)).result;
    expect(runSlResTrial(input(0.01, 22, LATE)).result).toEqual(a);
    expect(runSlResTrial(input(0.01, 25, LATE)).result).toEqual(a);
  });

  it("does not count a night whose 5th session is after the as-of day (no look-ahead)", () => {
    const fifth = nthSessionAfter(NIGHTS[19]!, 5, []);
    const before = SESSIONS[SESSIONS.indexOf(fifth) - 1]!;
    expect(runSlResTrial(input(0.2, 25, before)).result.state).toBe("pending");
    expect(runSlResTrial(input(0.2, 25, fifth)).result.state).toBe("decided");
  });

  it("exports the per-night excess: our mean minus the pool mean, oldest first (the D-1881 input)", () => {
    const inp = input(0.03, 22, LATE);
    const ex = nightlyExcess(inp);
    expect(ex).toHaveLength(22);
    expect(ex.map((x) => x.d)).toEqual(NIGHTS.slice(0, 22));
    for (const [n, x] of ex.entries()) {
      const pool = POOL.map((_, i) => poolR(i, n));
      const mean = pool.reduce((a, b) => a + b, 0) / pool.length;
      expect(x.ours).toBeCloseTo(0.03, 5);
      expect(x.pool).toBeCloseTo(mean, 5);
      expect(x.excess).toBeCloseTo(0.03 - mean, 5);
    }
    // the hook gets exactly that series
    const seen: number[][] = [];
    const s = runSlResTrial(inp, {
      sequential: (e) => {
        seen.push([...e]);
        return `seen ${e.length}`;
      },
    });
    expect(s.sequential).toBe("seen 22");
    expect(seen[0]).toEqual(ex.map((x) => x.excess));
    expect(runSlResTrial(inp).sequential).toBeNull();
  });

  it("reports SL.v1's counted picks on the window nights (report only)", () => {
    const s = runSlResTrial(input(0.2, 22, LATE, 0.02));
    expect(s.v1).toMatchObject({ nights: 20, picks: 20 });
    expect(s.v1!.meanPpm).toBe(20_000);
    expect(runSlResTrial(input(0.2, 3, LATE)).v1).not.toBeNull();
  });
});

let db: Client;
let run: Sql;
beforeAll(async () => {
  ({ db, run } = await world());
});
afterAll(cleanupTempDbs);

const rows = async (sql: string, args: (string | number)[] = []) =>
  (await db.execute({ sql, args })).rows.map((r) => ({ ...r }));

describe("slResTrialVerdict store (D-1877)", () => {
  const ASOF = SESSIONS[40]!;
  const q = { market: MARKET, asOfD: ASOF, calendar: [], now: NOW };

  it("stays pending without stored nights, then decides once and keeps the first verdict", async () => {
    const first = await slResTrialVerdict(db, q);
    expect(first.result).toEqual({ state: "pending", nights: 0, picks: 0 });
    expect(await rows("SELECT 1 FROM run_record WHERE job = ?", [SL_RES_TRIAL_JOB])).toHaveLength(
      0,
    );

    // OUR rises steeply, the pool is flat: ours beats every draw
    const climb = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [i, { c: 10_000_000n + 400_000n * BigInt(i) }]),
    );
    await addBars(run, { code: "OUR", tier: "U1", base: 10_000_000n, step: 0n }, 0, 60, climb);
    for (let i = 0; i < 10; i += 1)
      await addBars(run, { code: `PP${i}`, tier: "U2", base: 10_000_000n, step: 0n }, 0, 60);
    const pool = Array.from({ length: 10 }, (_, i) => `PP${i}`);
    for (const d of SESSIONS.slice(0, 22)) {
      const stored: StoredSlRes = { version: "t", d, codes: ["OUR"], v1: ["PP0"], pool };
      await recordSuccessOnce(db, {
        job: SL_RES_SHADOW_JOB,
        market: MARKET,
        concurrencyKey: `${SL_RES_SHADOW_JOB}:${MARKET}:${d}`,
        scheduledFor: d,
        now: NOW,
        itemsProcessed: 1,
        details: stored,
      });
    }
    // a night with no pick is stored too but never read (items_processed = 0)
    await recordSuccessOnce(db, {
      job: SL_RES_SHADOW_JOB,
      market: MARKET,
      concurrencyKey: `${SL_RES_SHADOW_JOB}:${MARKET}:${SESSIONS[22]!}`,
      scheduledFor: SESSIONS[22]!,
      now: NOW,
      itemsProcessed: 0,
      details: { version: "t", d: SESSIONS[22]!, codes: [], v1: [], pool },
    });
    const loaded = await loadSlResTrialInput(db, q);
    expect(new Set(loaded.picks.map((p) => p.d)).size).toBe(22);

    const decided = await slResTrialVerdict(db, q);
    expect(decided.result).toMatchObject({ state: "decided", verdict: "PASS", nights: 20 });
    expect(await readSlResVerdict(db, MARKET)).toEqual(decided.result);
    // a re-run reads the stored verdict and writes nothing
    const again = await slResTrialVerdict(db, { ...q, now: "2031-01-01T00:00:00.000Z" });
    expect(again.result).toEqual(decided.result);
    expect(await rows("SELECT 1 FROM run_record WHERE job = ?", [SL_RES_TRIAL_JOB])).toHaveLength(
      1,
    );
  });
});

describe("the D-1881 sequential hook ends the SL.res trial early on futility only", () => {
  const seq = (x: readonly number[]): string => sequentialVerdict(x).text;
  it("decides FAIL (futile) before 20 nights when the boundary says STOP: futile", () => {
    const inp = input(-0.2, 12, LATE);
    expect(runSlResTrial(inp).result.state).toBe("pending"); // no hook: the fixed rule waits
    const s = runSlResTrial(inp, { sequential: seq });
    expect(s.result).toMatchObject({ state: "decided", verdict: "FAIL", reason: "futile" });
    expect(s.result.state === "decided" && s.result.nights).toBe(12);
    expect(s.sequential).toContain("STOP: futile");
  });
  it("an upper crossing is only a note: the trial stays pending until the 20-night rule", () => {
    const s = runSlResTrial(input(0.2, 12, LATE), { sequential: seq });
    expect(s.sequential).toContain("early PASS candidate");
    expect(s.result.state).toBe("pending");
    expect(runSlResTrial(input(0.2, 22, LATE), { sequential: seq }).result).toEqual(
      runSlResTrial(input(0.2, 22, LATE)).result,
    );
  });
  it("a decided 20-night verdict is not changed by the hook", () => {
    const a = runSlResTrial(input(-0.2, 22, LATE)).result;
    const b = runSlResTrial(input(-0.2, 22, LATE), { sequential: () => "STOP: futile" }).result;
    expect(b).toEqual(a);
  });
});

describe("slResTrialVerdict stores a futile stop once and it never changes", () => {
  it("stores the early FAIL, then keeps it on later runs", async () => {
    const { db: fdb, run: frun } = await world();
    const q = { market: MARKET, asOfD: SESSIONS[40]!, calendar: [], now: NOW };
    const fall = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [i, { c: 10_000_000n - 60_000n * BigInt(i) }]),
    );
    await addBars(frun, { code: "OUR", tier: "U1", base: 10_000_000n, step: 0n }, 0, 60, fall);
    for (let i = 0; i < 10; i += 1)
      await addBars(frun, { code: `PP${i}`, tier: "U2", base: 10_000_000n, step: 0n }, 0, 60);
    const pool = Array.from({ length: 10 }, (_, i) => `PP${i}`);
    const put = (d: string, code: string) =>
      recordSuccessOnce(fdb, {
        job: SL_RES_SHADOW_JOB,
        market: MARKET,
        concurrencyKey: `${SL_RES_SHADOW_JOB}:${MARKET}:${d}`,
        scheduledFor: d,
        now: NOW,
        itemsProcessed: 1,
        details: { version: "t", d, codes: [code], v1: ["PP0"], pool } satisfies StoredSlRes,
      });
    for (const d of SESSIONS.slice(0, 12)) await put(d, "OUR");
    const hooks = { sequential: (x: readonly number[]) => sequentialVerdict(x).text };
    const first = await slResTrialVerdict(fdb, q, hooks);
    expect(first.result).toMatchObject({ state: "decided", verdict: "FAIL", reason: "futile" });
    expect(await readSlResVerdict(fdb, MARKET)).toMatchObject({ reason: "futile" });
    for (const d of SESSIONS.slice(12, 22)) await put(d, "PP1");
    const again = await slResTrialVerdict(fdb, { ...q, now: "2031-01-01T00:00:00.000Z" }, hooks);
    expect(again.result).toEqual(first.result);
    const n = await fdb.execute({
      sql: "SELECT 1 FROM run_record WHERE job = ?",
      args: [SL_RES_TRIAL_JOB],
    });
    expect(n.rows).toHaveLength(1);
  });
});
