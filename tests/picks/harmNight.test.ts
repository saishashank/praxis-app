// @vitest-environment node
// D-1921: the nightly store of the harm alarm: the published names of the top five and the survivors, stored once from the
// lock date on. Synthetic data only.
import { afterAll, describe, expect, it } from "vitest";
import { harmKey, runHarmNight, type StoredHarmNight } from "@/lib/picks/harmAlarm";
import { shortlistReplayKit, SHORTLIST_RULE, type DayBar } from "@/lib/picks/shortlist";
import { prepareCodes } from "@/lib/picks/shortlistLoad";
import { cleanupTempDbs } from "../db/helpers";
import { MARKET, NOW, sessionList, world } from "./harness";

afterAll(cleanupTempDbs);

const S = sessionList(260);
const D = S.at(-1)!;

function rising(k: number): DayBar[] {
  let close = 10_000_000;
  return S.map((d, i) => {
    const open = close;
    const wobble = i < 250 ? Math.sin(i * (1 + k / 7)) : 0;
    close = Math.round(close * (1.003 + 0.004 * wobble));
    return {
      d,
      openMicro: BigInt(open),
      highMicro: BigInt(Math.max(open, close) + Math.round(close * 0.012)),
      lowMicro: BigInt(Math.min(open, close) - Math.round(close * 0.012)),
      closeMicro: BigInt(close),
      volume: 1_000_000,
    };
  });
}

const CODES = Array.from({ length: 120 }, (_, k) => `C${String(k).padStart(3, "0")}`);
const bars = new Map(CODES.map((c, k) => [c, rising(k)]));
const loaded = { codes: CODES, bars, left: new Set<string>() };

describe("the night's row", () => {
  it("stores the published top five and every survivor, once", async () => {
    const { db, run } = await world();
    const { input } = prepareCodes({
      codes: CODES,
      bars,
      tierOf: new Map(CODES.map((c) => [c, "U2" as const])),
    });
    const all = shortlistReplayKit(input).select(D, Number.MAX_SAFE_INTEGER);
    expect(all.length).toBeGreaterThan(6);
    // published: the first two of the rule and one reserve name (rank 7, not covered)
    const published = [all[0]!.s.code, all[1]!.s.code, all[6]!.s.code];
    for (const [i, code] of published.entries()) {
      await run(
        `INSERT INTO pick (market, d, profile, rank, code, family, tier, rule_version, signal_id, label,
           reference_micro, buy_max_micro, valid_until_d, stop_micro, aim_micro, n_similar, size_micro,
           risk_micro, factors_json, based_on_json, pick_sha, created_at)
         VALUES (?, ?, 'balanced', ?, ?, 'F1', 'U2', ?, ?, 'UNVALIDATED', 10000000, 10100000, ?, 9000000,
           12000000, 0, 0, 0, '[]', '[]', ?, ?)`,
        [MARKET, D, i + 1, code, SHORTLIST_RULE, `s${i}`, D, "a".repeat(64), NOW],
      );
    }
    const o = { market: MARKET, d: D, loaded, now: NOW, calendar: [], lockD: S[0]! };
    expect(await runHarmNight(db, o)).toEqual({ state: "ran", written: 1, verdict: "watching 0" });
    expect(await runHarmNight(db, o)).toEqual({ state: "ran", written: 0, verdict: "watching 0" });
    const r = await db.execute({
      sql: "SELECT details_json FROM run_record WHERE concurrency_key = ?",
      args: [harmKey(MARKET, D)],
    });
    const stored = JSON.parse(String(r.rows[0]!.details_json)) as StoredHarmNight;
    expect(stored.picks.map((p) => p.code)).toEqual(published.slice(0, 2));
    expect(stored.picks[0]!.buyMaxMicro).toBe("10100000");
    expect(stored.survivors).toHaveLength(all.length);
  });

  it("stores nothing on a night with no published shortlist pick", async () => {
    const { db } = await world();
    const o = { market: MARKET, d: D, loaded, now: NOW, calendar: [], lockD: S[0]! };
    expect(await runHarmNight(db, o)).toMatchObject({ state: "ran", written: 0 });
  });
});
