// @vitest-environment node
// D-1862: unproven strategy picks (no past similar trades): the plan from the card, no_history only
// without a plan, generation order and NULL cases, the family cap, and My portfolio's trial gate.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setConfig } from "@/lib/config/store";
import { generatePicks, type GenerateContext } from "@/lib/picks/generate";
import { unprovenPlan, UNPROVEN_BASED_ON } from "@/lib/picks/inputs";
import { countBlocks, firstBlock } from "@/lib/picks/noPicks";
import { runPickPortfolio } from "@/lib/picks/portfolioStore";
import { TRIAL_JOB, readTrialVerdict } from "@/lib/picks/unprovenTrial";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import type { PickInput, UniverseCode } from "@/lib/picks/types";
import { cleanupTempDbs } from "../db/helpers";
import { D as WD, SHA, fullWorld, type World } from "../loaders/world";
import { D, params } from "./harness";

afterAll(cleanupTempDbs);

const REF = 10_000_000n;
const card = (exit: unknown[]): string => JSON.stringify({ exit_plan: exit });
const stop = { tag: "IS", kind: "initial_stop", detail: { stop_at_close_micro: "9200000" } };
const target = (v: string | null) => ({
  tag: "CS",
  kind: "target",
  detail: { target_at_close_micro: v },
});
const timeStop = (n: number) => ({ tag: "CS", kind: "time_stop", detail: { sessions: n } });

describe("unprovenPlan (D-1862)", () => {
  it("takes the card's target and the smallest time stop", () => {
    const p = unprovenPlan(card([stop, target("11500000"), timeStop(12), timeStop(8)]), REF);
    expect(p).toEqual({ aimMicro: 11_500_000n, holdSessions: 8 });
  });
  it("falls back to 2R and 20 sessions", () => {
    expect(unprovenPlan(card([stop]), REF)).toEqual({ aimMicro: 11_600_000n, holdSessions: 20 });
    // a target at or below the reference is not an aim
    expect(unprovenPlan(card([stop, target("9900000")]), REF)?.aimMicro).toBe(11_600_000n);
    expect(unprovenPlan(card([stop, target(null)]), REF)?.aimMicro).toBe(11_600_000n);
  });
  it("is null without a usable stop below the reference", () => {
    expect(unprovenPlan(card([]), REF)).toBeNull();
    const high = { ...stop, detail: { stop_at_close_micro: "10000000" } };
    expect(unprovenPlan(card([high]), REF)).toBeNull();
  });
});

function mk(over: Partial<PickInput> & { code: string }): PickInput {
  return {
    signalId: `sig:${over.code}`,
    cardId: `card:${over.code}`,
    family: "F1",
    ruleVersion: "F1.v1",
    variant: "U",
    tier: "U3",
    rankScore: "5/1",
    label: "UNVALIDATED",
    referenceMicro: REF,
    stopMicro: 9_200_000n,
    advValueMicro: 5_000_000_000n,
    vol: 0.01,
    scenario: { n: 87, badPpm: -60_000, typicalPpm: 30_000, goodPpm: 110_000 },
    aimReachPpm: 400_000,
    holdMedianSessions: 15,
    medianDropPpm: 50_000,
    factors: [],
    basedOn: ["rule a"],
    ...over,
  };
}
const unproven = (code: string, rank: string, family: PickInput["family"] = "F2"): PickInput =>
  mk({
    code,
    family,
    ruleVersion: `${family}.v1`,
    rankScore: rank,
    scenario: null,
    aimReachPpm: null,
    holdMedianSessions: null,
    unproven: { aimMicro: 11_600_000n, holdSessions: 7 },
    basedOn: [UNPROVEN_BASED_ON, "rule b"],
  });

const universe: UniverseCode[] = ["ZZ01", "ZZ02", "ZZ03", "ZZ04", "ZZ05", "ZZ06"].map((code) => ({
  code,
  tier: "U3",
  vol: 0.02,
}));
const ctx = (over: Partial<GenerateContext> = {}): GenerateContext => ({
  market: "AU",
  d: D,
  calendar: [],
  picks: params.picks,
  universe,
  createdAt: "2030-03-22T07:00:00.000Z",
  ...over,
});

describe("no_history only without a plan (D-1862)", () => {
  it("does not block an unproven input, still checks the stop", () => {
    expect(firstBlock(unproven("ZZ01", "9/1"))).toBeNull();
    expect(firstBlock(mk({ code: "ZZ01", scenario: null }))).toBe("no_history");
    expect(firstBlock({ ...unproven("ZZ01", "9/1"), stopMicro: REF })).toBe("no_stop");
    const flat = { aimMicro: REF, holdSessions: 5 };
    expect(firstBlock({ ...unproven("ZZ01", "9/1"), unproven: flat })).toBe("no_aim");
    const noHold = { aimMicro: REF + 1n, holdSessions: 0 };
    expect(firstBlock({ ...unproven("ZZ01", "9/1"), unproven: noHold })).toBe("no_hold");
    expect(countBlocks([unproven("ZZ01", "9/1"), mk({ code: "ZZ02", scenario: null })])).toEqual({
      profile_rules: 1,
      no_history: 1,
    });
  });
});

describe("generatePicks with unproven inputs (D-1862)", () => {
  it("puts scenario-backed picks first, writes NULL cases and n_similar 0", () => {
    const inputs = [
      unproven("ZZ01", "99/1"),
      mk({ code: "ZZ02", rankScore: "1/1", family: "F3", ruleVersion: "F3.v1" }),
      unproven("ZZ03", "50/1", "F4"),
    ];
    const picks = generatePicks(inputs, ctx()).filter((p) => p.profile === "aggressive");
    expect(picks.map((p) => p.code)).toEqual(["ZZ02", "ZZ01", "ZZ03"]);
    const u = picks[1]!;
    expect(u.nSimilar).toBe(0);
    expect([u.badPpm, u.typicalPpm, u.goodPpm, u.aimReachPpm]).toEqual([null, null, null, null]);
    expect(u.aimMicro).toBe(11_600_000n);
    expect(u.timeFrameSessions).toBe(7);
    expect(u.label).toBe("UNVALIDATED");
    expect(u.basedOn[0]).toBe(UNPROVEN_BASED_ON);
    expect(u.basedOn.length).toBeLessThanOrEqual(3);
    expect(u.sizeMicro).toBeGreaterThan(0n);
    expect(u.pickSha).toMatch(/^[0-9a-f]{64}$/);
    expect(generatePicks(inputs, ctx())).toEqual(generatePicks(inputs, ctx()));
    expect(picks[0]!.nSimilar).toBe(87);
  });

  it("keeps the per-family cap and the skip tally", () => {
    const inputs = [
      unproven("ZZ01", "9/1"),
      unproven("ZZ02", "8/1"),
      unproven("ZZ03", "7/1"),
      mk({ code: "ZZ04", scenario: null }),
    ];
    const skips = {};
    const picks = generatePicks(inputs, ctx(), undefined, skips).filter(
      (p) => p.profile === "aggressive",
    );
    expect(picks.map((p) => p.code)).toEqual(["ZZ01", "ZZ02"]); // picksMaxPerFamily 2
    expect(skips).toMatchObject({ aggressive: { no_history: 1, family_cap: 1 } });
  });

  it("can append unproven picks to a published session", () => {
    const existing = new Map([["aggressive", [{ rank: 1, code: "ZZ09", family: "F1" }]]]);
    const picks = generatePicks([unproven("ZZ01", "9/1")], ctx({ existing })).filter(
      (p) => p.profile === "aggressive",
    );
    expect(picks.map((p) => [p.code, p.rank, p.nSimilar])).toEqual([["ZZ01", 2, 0]]);
  });
});

describe("My portfolio and the unproven trial (D-1862)", () => {
  let w: World;
  const days = async (): Promise<number> => {
    const r = await runPickPortfolio(w.main, { market: "AU", d: WD });
    return r.aggressive.days;
  };
  beforeAll(async () => {
    w = await fullWorld();
    await setConfig(w.main, {
      key: "my_portfolio_start_d",
      value: "2026-01-01",
      userId: null,
      now: "2026-10-19T00:00:00.000Z",
    });
    await w.main.execute({
      sql: `INSERT INTO pick (market, d, profile, rank, code, family, tier, rule_version, signal_id, label,
              reference_micro, buy_max_micro, valid_until_d, stop_micro, aim_micro, n_similar,
              time_frame_sessions, size_micro, risk_micro, factors_json, based_on_json, pick_sha, created_at)
            VALUES ('AU', ?, 'aggressive', 1, 'ZZUP', 'F1', 'U1', 'F1.v1', 's1', 'UNVALIDATED',
              10000000, 10050000, '2026-10-23', 9200000, 11000000, 0, 7, 1000000000, 100000000,
              '[]', '[]', ?, ?)`,
      args: [WD, SHA, `${WD}T07:00:00.000Z`],
    });
    await w.main.execute({
      sql: `INSERT INTO pick_outcome (market, d, profile, rank, kind, code, published_sha, state, updated_d)
            VALUES ('AU', ?, 'aggressive', 1, 'pick', 'ZZUP', ?, 'waiting', ?)`,
      args: [WD, SHA, WD],
    });
    await w.main.execute({
      sql: `UPDATE pick_outcome SET state = 'bought', entry_d = ?, entry_micro = 10000000, updated_d = ?
            WHERE market = 'AU' AND d = ? AND profile = 'aggressive' AND rank = 1 AND kind = 'pick'`,
      args: [WD, WD, WD],
    });
  });
  const clear = () => w.main.execute("DELETE FROM run_record WHERE job = 'unproven-trial'");
  const verdict = (v: "PASS" | "FAIL", decidedD: string) =>
    recordSuccessOnce(w.main, {
      job: TRIAL_JOB,
      market: "AU",
      concurrencyKey: `${TRIAL_JOB}:AU`,
      scheduledFor: WD,
      now: "2026-10-19T08:00:00.000Z",
      itemsProcessed: 1,
      details: {
        state: "decided",
        verdict: v,
        nights: 20,
        picks: 20,
        meanPpm: 0,
        percentile: 0,
        decidedD,
      },
    });

  it("excludes an unproven pick while the trial is pending", async () => {
    expect(await days()).toBe(0);
    expect(await readTrialVerdict(w.main, "AU")).toBeNull();
  });
  it("includes it only after a PASS, for nights after the deciding day", async () => {
    await verdict("PASS", WD); // decided on the pick's own night: that night is not after it
    expect(await days()).toBe(0);
    await clear();
    await verdict("PASS", "2026-10-01");
    expect(await days()).toBeGreaterThan(0);
  });
  it("excludes it after a FAIL", async () => {
    await clear();
    await verdict("FAIL", "2026-10-01");
    expect(await days()).toBe(0);
  });
});
