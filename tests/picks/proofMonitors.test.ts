// @vitest-environment node
// D-1921: the forward monitors on synthetic bars: idle until a test passed and the lock is set, one stored score per
// finished block, and a latch when the claim is beaten by the data. Synthetic data only.
import { afterAll, describe, expect, it } from "vitest";
import {
  boundH,
  monitorH,
  monitorNight,
  moveH,
  runProofMonitors,
  scoreBlock,
  type BlockScore,
  type MonitorBar,
} from "@/lib/picks/proofMonitors";
import type { DayBar } from "@/lib/picks/shortlist";
import type { EvidenceRow } from "@/lib/proof/evidence";
import { readLatches } from "@/lib/proof/latch";
import { cleanupTempDbs } from "../db/helpers";
import { MARKET, NOW, sessionList, world } from "./harness";

afterAll(cleanupTempDbs);

const S = sessionList(600);
const row = (test: string, values: Record<string, number> = {}): EvidenceRow => ({
  test,
  measure: null,
  claim: "range",
  preregSha256: "0".repeat(64),
  window: "history 2022 to 2026",
  verdict: "PASS",
  lookedOn: "2026-12-30",
  values,
});
const ALL = [
  row("T2", { q: 1.3 }),
  row("P1b", { qb: 1.3 }),
  row("S-move", { edge1: 0.4, edge2: 0.8, rate1: 0.8, rate2: 0.6, rate3: 0.4 }),
  row("L-fit"),
];

/** A rising company: each close about 0.3 % higher, with a small wobble, ADV far above A$400,000. */
function rising(n: number, k: number): DayBar[] {
  let close = 10_000_000;
  return S.slice(0, n).map((d, i) => {
    const open = close;
    close = Math.round(close * (1.003 + 0.004 * Math.sin(i * (1 + k / 7)) * (i < 250 ? 1 : 0)));
    const hi = Math.max(open, close) + Math.round(close * 0.012);
    const lo = Math.min(open, close) - Math.round(close * 0.012);
    return {
      d,
      openMicro: BigInt(open),
      highMicro: BigInt(hi),
      lowMicro: BigInt(lo),
      closeMicro: BigInt(close),
      volume: 1_000_000,
    };
  });
}

const CODES = Array.from({ length: 120 }, (_, k) => `C${String(k).padStart(3, "0")}`);
const bars = new Map(CODES.map((c, k) => [c, rising(260, k)]));
const loaded = { codes: CODES, bars, left: new Set<string>() };
const D = S[259]!;

describe("the night's row", () => {
  it("holds only what a passed test needs", () => {
    const pool = monitorNight({ d: D, loaded, needs: new Set(["L-fit"]) });
    expect(pool.pool).toHaveLength(120);
    expect([pool.survivors.length, pool.baskets.length]).toEqual([0, 0]);
    const all = monitorNight({ d: D, loaded, needs: new Set(["T2", "P1b", "S-move", "L-fit"]) });
    expect(all.survivors.length).toBeGreaterThanOrEqual(10);
    expect(all.baskets.length).toBe(200);
    expect(all.baskets[0]![0]).toHaveLength(5);
    expect(all.baskets[0]![1]).toBeGreaterThan(0);
  });
});

describe("a finished block", () => {
  const night = monitorNight({ d: D, loaded, needs: new Set(["T2", "P1b", "S-move", "L-fit"]) });
  const block = { d: D, entryD: S[260]!, exitD: S[279]! };
  const window = (move: number, volume: number): Map<string, MonitorBar[]> =>
    new Map(
      CODES.map((c) => {
        const last = bars.get(c)!.at(-1)!.closeMicro;
        return [
          c,
          S.slice(260, 280).map((d, i) => {
            const close = i === 19 ? (last * BigInt(Math.round(1000 * (1 + move)))) / 1000n : last;
            return {
              d,
              o: last,
              h: close > last ? close : last,
              l: close < last ? close : last,
              c: close,
              volume,
              value: (Number(close) / 1e6) * volume,
            };
          }),
        ];
      }),
    );
  const score = (move: number, volume: number) =>
    scoreBlock({
      night,
      block,
      bars: window(move, volume),
      basis: (_c, x) => x,
      evidence: ALL,
    });

  it("scores a quiet, liquid block", () => {
    const s = score(0, 1_000_000);
    expect([s.coverage, s.basket, s.liquidity]).toEqual([1, 1, 1]);
    expect(s.bands!.some((b) => b === 0)).toBe(true);
  });

  it("scores a wild, dried-up block", () => {
    const s = score(0.9, 10);
    expect([s.coverage, s.basket, s.liquidity]).toEqual([0, 0, 0]);
    expect(s.bands!.some((b) => b === 1)).toBe(true);
  });

  it("leaves out a name with a missing bar, and scores only passed tests", () => {
    const s = scoreBlock({ night, block, bars: new Map(), basis: (_c, x) => x, evidence: ALL });
    expect([s.coverage, s.basket, s.liquidity]).toEqual([null, null, 0]);
    const none = scoreBlock({ night, block, bars: new Map(), basis: (_c, x) => x, evidence: [] });
    expect([none.coverage, none.basket, none.liquidity, none.bands]).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });
});

describe("the processes", () => {
  const s = (v: number, band: number): BlockScore => ({
    d: D,
    coverage: v,
    basket: v,
    liquidity: v,
    bands: [band, 0.6, null],
  });

  it("stays low while the claim holds and crosses 20 when it is beaten", () => {
    expect(boundH(Array(30).fill(0.8), 0.74)).toBeLessThan(2);
    expect(boundH(Array(30).fill(0.3), 0.74)).toBeGreaterThanOrEqual(20);
    expect(boundH([null, null], 0.74)).toBe(1);
  });

  it("averages the six move processes", () => {
    expect(moveH(Array(40).fill(s(1, 0.8)), [0.8, 0.6, 0.4])).toBeLessThan(2);
    expect(moveH(Array(80).fill(s(1, 0.1)), [0.8, 0.6, 0.4])).toBeGreaterThanOrEqual(20);
  });

  it("gives an H only to passed tests", () => {
    expect([...monitorH([s(0.5, 0.5)], ALL).keys()]).toEqual([
      "risk-range",
      "basket-range",
      "liquidity-fit",
      "move-rate",
    ]);
    expect(monitorH([], []).size).toBe(0);
  });
});

describe("the nightly run", () => {
  it("is idle without a lock date, a passed test or a night on or after the lock", async () => {
    const { db } = await world();
    const base = { market: MARKET, d: D, loaded, now: NOW, calendar: [] };
    for (const o of [
      { lockD: null, evidence: ALL },
      { lockD: D, evidence: [] },
      { lockD: S[300]!, evidence: ALL },
      {},
    ]) {
      expect(await runProofMonitors(db, { ...base, ...o })).toEqual({ state: "idle" });
    }
    const n = await db.execute("SELECT COUNT(*) AS n FROM run_record");
    expect(Number(n.rows[0]!.n)).toBe(0);
  });

  it("scores each finished block once and latches a beaten line", async () => {
    const { db } = await world();
    const ev = [row("L-fit")];
    const nights = Array.from({ length: 12 }, (_, i) => 259 + i * 20);
    const lockD = S[259]!;
    const run = (at: number) =>
      runProofMonitors(db, {
        market: MARKET,
        d: S[at]!,
        loaded: { ...loaded, bars: new Map(CODES.map((c, k) => [c, rising(at + 1, k)])) },
        now: NOW,
        calendar: [],
        lockD,
        evidence: ev,
      });
    let last = await run(nights[0]!);
    // no price bar at all: every name's traded share is zero in every window
    for (const at of nights.slice(1)) last = await run(at);
    expect(last).toMatchObject({ state: "ran", latched: ["liquidity-fit"] });
    if (last.state === "ran") expect(last.blocks).toBe(11);
    expect((await readLatches(db, MARKET)).has("liquidity-fit")).toBe(true);
    const n = await db.execute(
      "SELECT COUNT(*) AS n FROM run_record WHERE job = 'proof-monitor-block'",
    );
    expect(Number(n.rows[0]!.n)).toBe(11);
  }, 120_000);
});
