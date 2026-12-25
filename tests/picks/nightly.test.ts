// @vitest-environment node
// The nightly picks phase end to end on a real migrated database: publish, store, track to closed
// and missed, the luck-check twin, idempotence, append-only rows, and section 7a from stored rows.
import type { Client } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runPicksNight } from "@/lib/picks/nightly";
import { writePicks } from "@/lib/picks/store";
import { trackPicks, type TrackSummary } from "@/lib/picks/track";
import { checkWaitingPicks } from "@/lib/picks/validity";
import { PicksError } from "@/lib/picks/types";
import { setConfig } from "@/lib/config/store";
import { loadCtx, readPicksSection } from "@/lib/review/sections";
import { cleanupTempDbs } from "../db/helpers";
import {
  D,
  MARKET,
  NOW,
  SESSIONS,
  addBars,
  addCard,
  addExecutionAndLabel,
  addHistory,
  addSignal,
  addUniverse,
  params,
  world,
  type CodeSpec,
  type Sql,
} from "./harness";

const specs: CodeSpec[] = [
  // D-1000: the bars are flat (volatility 0 for all), so size alone sets the band: small companies
  // (ZZA1, ZZB1, ZZD3) are Aggressive, ZZC2 (mid-size) Balanced, ZZE1 and ZZF1 (large and calm) Conservative
  { code: "ZZA1", tier: "U3", base: 10_000_000n, step: 0n },
  { code: "ZZB1", tier: "U3", base: 10_000_000n, step: 0n },
  { code: "ZZC2", tier: "U2", base: 10_000_000n, step: 0n },
  { code: "ZZD3", tier: "U3", base: 10_000_000n, step: 0n },
  { code: "ZZE1", tier: "U1", base: 10_000_000n, step: 0n },
  { code: "ZZF1", tier: "U1", base: 10_000_000n, step: 0n },
];

let db: Client;
let run: Sql;
const rows = async (sql: string, args: (string | number)[] = []) =>
  (await db.execute({ sql, args })).rows.map((r) => ({ ...r }));

beforeAll(async () => {
  ({ db, run } = await world());
  for (const s of specs) await addBars(run, s, 0, 60);
  await addUniverse(run, D, specs);
  await addHistory(run);
  await addExecutionAndLabel(run, "F1", "F1.v1", "PASSED-BACKTEST");
  const rank: Record<string, string> = {
    ZZA1: "9/1",
    ZZB1: "8/1",
    ZZC2: "7/1",
    ZZD3: "6/1",
    ZZF1: "5/1",
  };
  for (const s of specs.filter((x) => x.code !== "ZZE1")) {
    const id = await addSignal(run, {
      d: D,
      family: "F1",
      rv: "F1.v1",
      code: s.code,
      tier: s.tier,
      closeMicro: 10_000_000n,
      rank: rank[s.code]!,
    });
    await addCard(run, id, 9_200_000n);
  }
  // ZZE1 has an F4 signal but F4 has no development history: D-1862 makes it an Unproven pick
  const f4 = await addSignal(run, {
    d: D,
    family: "F4",
    rv: "F4.v1",
    code: "ZZE1",
    tier: "U1",
    closeMicro: 10_000_000n,
    rank: "99/1",
  });
  await addCard(run, f4, 9_200_000n);
});

afterAll(cleanupTempDbs);

const night = (d = D) => runPicksNight(db, { market: MARKET, d, params, calendar: [], now: NOW });

describe("AGT-113 publication", () => {
  it("publishes tonight's picks with every stored number and starts pick and twin tracking", async () => {
    // ranking and trading state before the run (picks must leave all of it byte-identical)
    const tradingTables = [
      "signal",
      "decision_card",
      "arena_order",
      "trade",
      "fill",
      "ledger_row",
      "nav_daily",
    ];
    const snap = async () =>
      JSON.stringify(await Promise.all(tradingTables.map((t) => rows(`SELECT * FROM ${t}`))));
    const trading = await snap();
    const res = await night();
    expect(await snap()).toBe(trading);
    expect(res.candidates).toBe(6);
    const picks = await rows("SELECT * FROM pick ORDER BY profile, rank");
    expect(res.published).toBe(picks.length);
    const aggressive = picks.filter((p) => p.profile === "aggressive");
    // all F1: at most 2 per family; D-1862: ZZE1 (F4, no history) is no longer blocked, it is an Unproven pick
    expect(aggressive.map((p) => p.code)).toEqual(["ZZA1", "ZZB1"]);
    // D-1000: disjoint risk bands, each stock in one profile only (Conservative = calm large
    // ZZF1; ZZE1 has no history for its family; Balanced = mid-size ZZC2)
    // D-1862: ZZE1 (no history) follows ZZF1 as an Unproven pick: no cases, n_similar 0
    expect(picks.filter((p) => p.profile === "conservative").map((p) => p.code)).toEqual([
      "ZZF1",
      "ZZE1",
    ]);
    const unproven = picks.find((p) => p.code === "ZZE1")!;
    expect(Number(unproven.n_similar)).toBe(0);
    expect(unproven.bad_ppm).toBeNull();
    expect(unproven.typical_ppm).toBeNull();
    expect(unproven.good_ppm).toBeNull();
    expect(unproven.aim_reach_ppm).toBeNull();
    expect(unproven.label).toBe("UNVALIDATED");
    expect(JSON.parse(String(unproven.based_on_json))[0]).toMatch(
      /^Unproven: no past similar trades yet/,
    );
    expect(picks.filter((p) => p.profile === "balanced").map((p) => p.code)).toEqual(["ZZC2"]);
    expect(new Set(picks.map((p) => p.code)).size).toBe(picks.length);
    const top = aggressive[0]!;
    expect(top.label).toBe("PASSED-BACKTEST");
    expect(top.card_id).toBe(`card:sig:AU:${D}:F1:F1.v1:U:ZZA1`);
    expect(BigInt(String(top.stop_micro))).toBe(9_200_000n);
    expect(Number(top.n_similar)).toBe(32);
    expect(Number(top.time_frame_sessions)).toBe(4);
    expect(Number(top.bad_ppm)).toBeLessThan(Number(top.typical_ppm));
    expect(Number(top.typical_ppm)).toBeLessThan(Number(top.good_ppm));
    expect(Number(top.aim_reach_ppm)).toBeGreaterThan(0);
    const out = await rows(
      "SELECT kind, state, code FROM pick_outcome WHERE profile = 'aggressive' AND rank = 1 ORDER BY kind",
    );
    expect(out.map((o) => [o.kind, o.state])).toEqual([
      ["luck", "waiting"],
      ["pick", "waiting"],
    ]);
    expect(out.find((o) => o.kind === "pick")!.code).toBe("ZZA1");
    expect(out.find((o) => o.kind === "luck")!.code).not.toBe("ZZA1");
  });

  it("is idempotent for the same night and refuses a different pick under the same key", async () => {
    const before = JSON.stringify(await rows("SELECT * FROM pick ORDER BY profile, rank"));
    const again = await night();
    expect(again.published).toBe(0);
    expect(JSON.stringify(await rows("SELECT * FROM pick ORDER BY profile, rank"))).toBe(before);
    const [p] = await rows("SELECT * FROM pick WHERE profile = 'aggressive' AND rank = 1");
    expect(p).toBeDefined();
    await expect(
      writePicks(db, [
        {
          market: MARKET,
          d: D,
          profile: "aggressive",
          rank: 1,
          code: "ZZA1",
          family: "F1",
          tier: "U1",
          ruleVersion: "F1.v1",
          signalId: "x",
          cardId: null,
          label: "UNVALIDATED",
          referenceMicro: 10_000_000n,
          buyMaxMicro: 10_100_000n,
          validUntilD: SESSIONS[61]!,
          stopMicro: 9_000_000n,
          aimMicro: 11_000_000n,
          aimReachPpm: null,
          nSimilar: 1,
          badPpm: -1,
          typicalPpm: 0,
          goodPpm: 1,
          timeFrameSessions: 1,
          sizeMicro: 1n,
          riskMicro: 1n,
          factors: [],
          basedOn: [],
          pickSha: "b".repeat(64),
          createdAt: NOW,
          luckCode: null,
        },
      ]),
    ).rejects.toBeInstanceOf(PicksError);
  });

  it("never edits or deletes a published pick (append-only)", async () => {
    await expect(db.execute("UPDATE pick SET stop_micro = 1")).rejects.toThrow(/append-only/);
    await expect(db.execute("DELETE FROM pick")).rejects.toThrow(/append-only/);
    await expect(db.execute("DELETE FROM pick_outcome")).rejects.toThrow(/forever/);
  });

  it("D-1000: a stock never turns up in two profiles on one night", async () => {
    const dup = await rows(
      "SELECT code, COUNT(DISTINCT profile) AS n FROM pick GROUP BY d, code HAVING n > 1",
    );
    expect(dup).toEqual([]);
  });
});

describe("ARN-095 tracking", () => {
  it("follows the picks to closed (aim), withdrawn (edge eroded, D-187) and the twin to its own end", async () => {
    const [top] = await rows(
      "SELECT aim_micro FROM pick WHERE profile = 'aggressive' AND rank = 1",
    );
    const aim = BigInt(String(top!.aim_micro));
    for (const s of specs) {
      const over: Record<number, { o?: bigint; h?: bigint; l?: bigint; c?: bigint }> = {};
      if (s.code === "ZZA1")
        over[60] = { o: 10_000_000n, h: aim + 100_000n, l: 9_900_000n, c: 10_500_000n };
      if (s.code === "ZZB1") {
        for (const i of [60, 61])
          over[i] = { o: 11_000_000n, h: 11_100_000n, l: 10_900_000n, c: 11_000_000n };
      }
      await addBars(run, s, 60, 80, over);
    }
    const last = SESSIONS[79]!;
    // nothing is tracked before the bars exist: tracking at D itself changes nothing
    const none = await trackPicks(db, { market: MARKET, d: D, advWindow: params.windows.adv });
    expect(none).toEqual({ bought: 0, missed: 0, closed: 0, open: 0 });

    // the nights in order, as the job runs them: track with the bars up to the night, then check
    // the picks still waiting against that night's information (D-187)
    const sum: TrackSummary = { bought: 0, missed: 0, closed: 0, open: 0 };
    for (let i = 60; i <= 79; i += 1) {
      const night = SESSIONS[i]!;
      const t = await trackPicks(db, { market: MARKET, d: night, advWindow: params.windows.adv });
      sum.closed += t.closed;
      await checkWaitingPicks(db, { market: MARKET, d: night, calendar: [], now: NOW });
    }
    expect(sum.closed).toBeGreaterThan(0);
    expect(last).toBe(SESSIONS[79]);

    const [a] = await rows(
      "SELECT * FROM pick_outcome WHERE profile = 'aggressive' AND rank = 1 AND kind = 'pick'",
    );
    expect(a).toMatchObject({
      state: "closed",
      exit_reason: "aim",
      entry_d: SESSIONS[60],
      exit_d: SESSIONS[60],
    });
    expect(BigInt(String(a!.exit_micro))).toBe(aim);
    expect(BigInt(String(a!.net_micro))).toBeGreaterThan(0n);

    const [b] = await rows(
      "SELECT * FROM pick_outcome WHERE profile = 'aggressive' AND rank = 2 AND kind = 'pick'",
    );
    expect(b).toMatchObject({ state: "missed", entry_d: null, net_micro: null, net_ppm: null });
    // withdrawn by its first night's check, which says why: at a close of 11.00, just under the aim,
    // what is left to gain is far less than half of the published reward for the risk
    const checks = await rows(
      "SELECT night_d, valid, reason FROM pick_check WHERE profile = 'aggressive' AND rank = 2",
    );
    expect(checks).toEqual([{ night_d: SESSIONS[60], valid: 0, reason: "edge_eroded" }]);
    await expect(db.execute("UPDATE pick_check SET valid = 1, reason = NULL")).rejects.toThrow(
      /append-only/,
    );
    await expect(db.execute("DELETE FROM pick_check")).rejects.toThrow(/append-only/);

    // the twin of the first pick follows its pick's verdicts (that pick was bought on its first
    // session, so never withdrawn) on its own prices: flat prices mean it is bought at the first
    // open in its zone and closed at the time frame (sold at the next open); a twin that is ZZB1
    // waits out the run-away and is bought when the price comes back
    const [t] = await rows(
      "SELECT * FROM pick_outcome WHERE profile = 'aggressive' AND rank = 1 AND kind = 'luck'",
    );
    expect(t!.code).not.toBe("ZZA1");
    if (t!.code === "ZZB1") {
      expect(t).toMatchObject({
        state: "closed",
        exit_reason: "time_frame",
        entry_d: SESSIONS[62],
      });
    } else {
      expect(t).toMatchObject({ state: "closed", exit_reason: "time_frame", exit_d: SESSIONS[64] });
      expect(BigInt(String(t!.net_micro))).toBeLessThan(0n); // flat price: only costs
    }
  });

  it("re-running changes nothing and the closed rows stay as they were", async () => {
    const dump = async () =>
      JSON.stringify(await rows("SELECT * FROM pick_outcome ORDER BY d, profile, rank, kind"));
    const before = await dump();
    const sum = await trackPicks(db, {
      market: MARKET,
      d: SESSIONS[79]!,
      advWindow: params.windows.adv,
    });
    expect(sum.bought + sum.missed + sum.closed).toBe(0);
    expect(await dump()).toBe(before);
    await expect(
      db.execute("UPDATE pick_outcome SET net_micro = 1 WHERE state = 'closed'"),
    ).rejects.toThrow();
  });
});

describe("section 7a from stored rows", () => {
  it("lists tonight's picks per profile with cents, weeks and the success line", async () => {
    await setConfig(db, { key: "proof_wording_ledger_only", value: 0, userId: null, now: NOW });
    const ctx = await loadCtx(db, {
      market: MARKET,
      d: D,
      env: "production",
      appUrl: "https://praxis.example.test",
      now: new Date(NOW),
    });
    const s = await readPicksSection(ctx, {
      picks: params.picks,
      confidence: params.cif.confidence,
    });
    expect(s.d).toBe(D);
    expect(s.none).toBe(false);
    expect(s.profiles.map((p) => p.profile)).toEqual(["aggressive", "balanced", "conservative"]);
    const agg = s.profiles.find((p) => p.profile === "aggressive")!;
    expect(agg.picks.map((p) => p.code)).toEqual(["ZZA1", "ZZB1"]);
    expect(agg.picks[0]).toMatchObject({ stopCents: 920, timeFrameWeeks: 1 });
    expect(agg.picks[0]!.buyUpToCents).toBeGreaterThanOrEqual(1000);
    expect(agg.picks[0]!.basedOn).toContain("rsi_short");
    expect(agg.picks[0]!.link).toContain("https://praxis.example.test/picks");
    // the review date D is bounded: the outcomes closed AFTER D are not in tonight's strip
    expect(agg.successLine).toBe(
      `Model success: not measured yet — 0 of ${params.picks.pickSuccessMinN} picks closed`,
    );
    expect(s.honesty).toBe("Personal use only · Not financial advice · Model not proven yet");
  });

  it("D-1916: with the no-buy-below-stop key on, a second run of trackPicks changes no stored outcome", async () => {
    await setConfig(db, { key: "picks_track_no_buy_below_stop", value: 1, userId: null, now: NOW });
    const dump = async () =>
      JSON.stringify(await rows("SELECT * FROM pick_outcome ORDER BY d, profile, rank, kind"));
    const before = await dump();
    await trackPicks(db, { market: MARKET, d: SESSIONS[79]!, advWindow: params.windows.adv });
    expect(await dump()).toBe(before);
    await setConfig(db, { key: "picks_track_no_buy_below_stop", value: 0, userId: null, now: NOW });
  });

  it("D-1914: with the key on the line is the profit ledger's, not the luck check's", async () => {
    await setConfig(db, { key: "proof_wording_ledger_only", value: 1, userId: null, now: NOW });
    const ctx = await loadCtx(db, {
      market: MARKET,
      d: D,
      env: "production",
      appUrl: "https://praxis.example.test",
      now: new Date(NOW),
    });
    const s = await readPicksSection(ctx, {
      picks: params.picks,
      confidence: params.cif.confidence,
    });
    expect(s.honesty).toBe("Personal use only · Not financial advice · Profit: not proven.");
    await setConfig(db, { key: "proof_wording_ledger_only", value: 0, userId: null, now: NOW });
  });

  it("shows nothing for a date with no picks", async () => {
    const ctx = await loadCtx(db, {
      market: MARKET,
      d: SESSIONS[10]!,
      env: "production",
      appUrl: "https://praxis.example.test",
      now: new Date(NOW),
    });
    const s = await readPicksSection(ctx, {
      picks: params.picks,
      confidence: params.cif.confidence,
    });
    expect(s.none).toBe(true);
    expect(s.profiles.every((p) => p.picks.length === 0)).toBe(true);
  });
});
