// @vitest-environment node
// D-1862: the pre-registered trial of unproven picks (pure `runTrial`), synthetic data only.
import { describe, expect, it } from "vitest";
import { nthSessionAfter } from "@/lib/picks/generate";
import {
  barKey,
  runTrial,
  tradeReturn,
  TRIAL_NIGHTS,
  unprovenAllowed,
  type TrialBar,
  type TrialInput,
} from "@/lib/picks/unprovenTrial";
import { SESSIONS } from "./harness";

const NIGHTS = SESSIONS.slice(0, 25);
const POOL = Array.from({ length: 40 }, (_, i) => `P${String(i).padStart(2, "0")}`);
const OPEN = 1_000_000n;
// the pool's net return of a code on a night: spread between about -5 % and +5 %
const poolR = (i: number, n: number): number => (((i * 7 + n * 3) % 11) - 5) / 100;

/** Our pick "OUR" on every night returns `ours` (net of the 0.5 % cost); `count` nights, as of `asOf`. */
function input(ours: number, count: number, asOfD: string, perNight = 1): TrialInput {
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
  const pools = new Map<string, string[]>();
  for (const [n, d] of NIGHTS.slice(0, count).entries()) {
    for (let k = 0; k < perNight; k += 1) {
      picks.push({ d, code: `OUR${k}` });
      put(`OUR${k}`, d, ours);
    }
    POOL.forEach((c, i) => put(c, d, poolR(i, n)));
    pools.set(d, POOL);
  }
  return { picks, bars, pools, calendar: [], asOfD };
}

const LATE = SESSIONS[80]!;

describe("tradeReturn (D-1862)", () => {
  it("is close of the 5th session over open of the 1st, minus 0.5 %", () => {
    const d = NIGHTS[0]!;
    const bars = new Map<string, TrialBar>([
      [barKey("A", nthSessionAfter(d, 1, [])), { o: 10_000_000n, c: 10_000_000n }],
      [barKey("A", nthSessionAfter(d, 5, [])), { o: 10_000_000n, c: 11_000_000n }],
    ]);
    expect(tradeReturn("A", d, bars, [], LATE)).toBeCloseTo(0.1 - 0.005, 10);
    expect(tradeReturn("B", d, bars, [], LATE)).toBeNull(); // missing bars
  });

  it("is not counted before the 5th session (no look-ahead)", () => {
    const d = NIGHTS[0]!;
    const fifth = nthSessionAfter(d, 5, []);
    const bars = new Map<string, TrialBar>([
      [barKey("A", nthSessionAfter(d, 1, [])), { o: OPEN, c: OPEN }],
      [barKey("A", fifth), { o: OPEN, c: 2n * OPEN }],
    ]);
    const before = SESSIONS[SESSIONS.indexOf(fifth) - 1]!;
    expect(tradeReturn("A", d, bars, [], before)).toBeNull();
    expect(tradeReturn("A", d, bars, [], fifth)).not.toBeNull();
  });
});

describe("runTrial (D-1862)", () => {
  it("is pending with fewer than 20 nights, with the count", () => {
    const r = runTrial(input(0.2, 19, LATE));
    expect(r).toEqual({ state: "pending", nights: 19, picks: 19 });
    expect(TRIAL_NIGHTS).toBe(20);
  });

  it("does not count a night whose 5th session is after the as-of day", () => {
    const fifthOf20th = nthSessionAfter(NIGHTS[19]!, 5, []);
    const asOf = SESSIONS[SESSIONS.indexOf(fifthOf20th) - 1]!;
    expect(runTrial(input(0.2, 20, asOf))).toMatchObject({ state: "pending", nights: 19 });
    expect(runTrial(input(0.2, 20, fifthOf20th))).toMatchObject({ state: "decided" });
  });

  it("PASSes when our mean beats at least 90 % of the random draws", () => {
    const r = runTrial(input(0.2, 25, LATE, 2));
    expect(r).toMatchObject({ state: "decided", verdict: "PASS", nights: 20, picks: 40 });
    if (r.state === "decided") {
      expect(r.percentile).toBe(100);
      expect(r.decidedD).toBe(nthSessionAfter(NIGHTS[19]!, 5, []));
      expect(r.meanPpm).toBe(200_000);
    }
  });

  it("FAILs when it does not", () => {
    const r = runTrial(input(-0.1, 25, LATE));
    expect(r).toMatchObject({ state: "decided", verdict: "FAIL", percentile: 0 });
  });

  it("uses only the first 20 nights, so a later result never changes the verdict", () => {
    const a = runTrial(input(0.2, 20, LATE));
    const b = runTrial(input(0.2, 25, LATE));
    expect(b).toEqual(a);
  });

  it("is deterministic (fixed seed)", () => {
    expect(runTrial(input(0.012, 22, LATE, 3))).toEqual(runTrial(input(0.012, 22, LATE, 3)));
  });
});

describe("unprovenAllowed", () => {
  it("allows only after a PASS and only for nights after the deciding day", () => {
    const pass = runTrial(input(0.2, 25, LATE));
    const fail = runTrial(input(-0.1, 25, LATE));
    const pending = runTrial(input(0.2, 3, LATE));
    const after = SESSIONS[40]!;
    expect(unprovenAllowed(pass, after)).toBe(true);
    expect(unprovenAllowed(pass, SESSIONS[2]!)).toBe(false);
    expect(unprovenAllowed(fail, after)).toBe(false);
    expect(unprovenAllowed(pending, after)).toBe(false);
  });
});
