// @vitest-environment node
// D-1915 night health proof: each of the ten conditions on a planted night, a missing record reads Failed, and the
// second calculation (parity) from a fresh read agrees with the stored picks and catches a planted difference.
// Synthetic ZZ codes, dates in 2030.
import type { Client } from "@libsql/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NightHealthBanner } from "@/app/(app)/picks/NightHealthBanner";
import { defaultAgentParams } from "@/lib/agents/params";
import { evaluateAlert } from "@/lib/alerts/pick/evaluate";
import { setConfig } from "@/lib/config/store";
import type { DelayedQuote } from "@/lib/data/quotes/types";
import { nightGate } from "@/lib/picks/nightGate";
import { loadPicks } from "@/lib/ui/loaders/picks";
import type { LoaderEnv } from "@/lib/ui/loaders/shell";
import type { NightHealthView } from "@/lib/picks/nightHealthTypes";
import { nightNotVerified } from "@/lib/watchdog/script";
import {
  assessNight,
  closedSession,
  healthKey,
  parityKey,
  readNightHealth,
  stateOf,
  storeNightHealth,
  type NightFacts,
} from "@/lib/picks/nightHealth";
import { runPicksNight } from "@/lib/picks/nightly";
import { runPicksParity } from "@/lib/picks/parity";
import { recordSuccessOnce } from "@/lib/runs/runRecord";
import { cleanupTempDbs } from "../db/helpers";
import { MARKET, addUniverse, sessionList, world, type CodeSpec, type Sql } from "./harness";

const p = (x: number) => Math.round(x * 1000) / 1000;
const N = 340;
const DAYS = sessionList(N);
const D = DAYS[N - 1]!;
const NOW = `${D}T08:00:00.000Z`; // after the Sydney close of D
const at = (day: string, hhmmZ: string) => `${day}T${hhmmZ}:00.000Z`;
const next = (d: string) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

const specs: (CodeSpec & { g: number; k: number })[] = [
  ...[0.004, 0.0035, 0.003, 0.0028, 0.0025, 0.0022].map((g, k) => ({
    code: `ZZUP${k}`,
    tier: "U1" as const,
    base: 0n,
    step: 0n,
    g,
    k,
  })),
  ...[0, -0.001, 0.0002, -0.0005, 0.0001, -0.002].map((g, k) => ({
    code: `ZZFL${k}`,
    tier: "U2" as const,
    base: 0n,
    step: 0n,
    g,
    k: k + 7,
  })),
];

let db: Client;
let run: Sql;

beforeAll(async () => {
  ({ db, run } = await world());
  for (const s of specs) {
    const stmts = DAYS.map((d, i) => {
      const c = 10 * (1 + s.g) ** i * (1 + 0.01 * Math.sin(i / 3 + s.k));
      return {
        sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, 100000, 'test', ?, ?)`,
        args: [
          MARKET,
          s.code,
          d,
          p(c * 0.998),
          p(c * 1.015),
          p(c * 0.985),
          p(c),
          at(d, "07:00"),
          at(d, "07:00"),
        ],
      };
    });
    await db.batch(stmts, "write");
  }
  await addUniverse(run, D, specs);
  await run(
    `INSERT INTO regime_daily (market, d, version, close_micro, raw_state, state)
     VALUES (?, ?, 1, 1000000, 'NEUTRAL', 'NEUTRAL')`,
    [MARKET, D],
  );
  await run(
    `INSERT INTO sentinel_poll_day (market, source, d, scheduled, ok) VALUES (?, 'asx_announcements', ?, 1, 1)`,
    [MARKET, D],
  );
});

afterAll(cleanupTempDbs);

const STEPS = [
  ["ingest-batch1", "batch1"],
  ["arena-close", "arena-2a"],
  ["arena-signals", "arena-2b"],
  ["arena-review", "arena-3"],
] as const;

async function steps(
  details: Record<string, Record<string, unknown>> = {},
  skip = "",
): Promise<void> {
  for (const [job, prefix] of STEPS) {
    if (job === skip) continue;
    await recordSuccessOnce(db, {
      job,
      market: MARKET,
      concurrencyKey: `${prefix}:${MARKET}:${D}`,
      scheduledFor: D,
      now: at(D, "07:30"),
      itemsProcessed: 0,
      details: details[job] ?? {},
    });
  }
}

beforeEach(async () => {
  await run("DELETE FROM run_record");
});

const facts = (over: Partial<NightFacts> = {}): NightFacts => ({
  market: MARKET,
  d: D,
  now: NOW,
  calendar: [],
  shortlistFailed: false,
  breaks: { codes: 100, left: 5 },
  barsFloor: specs.length,
  ...over,
});
const codes = async (over: Partial<NightFacts> = {}) => (await assessNight(db, facts(over))).codes;

describe("the ten conditions", () => {
  it("a whole night is complete", async () => {
    await steps();
    expect(await codes()).toEqual([]);
    expect(closedSession(MARKET, NOW, [])).toBe(D);
    expect(closedSession(MARKET, at(D, "01:00"), [])).toBe(DAYS[N - 2]);
  });

  it("names each condition that fails", async () => {
    await steps();
    expect(await codes({ now: at(next(D), "08:00") })).toContain("not_session"); // 1
    expect(await codes({ d: DAYS[N - 2]! })).toContain("universe_missing"); // 2: a stale snapshot
    expect(await codes({ barsFloor: specs.length + 1 })).toEqual(["bars_short"]); // 3: the floor
    expect(await codes({ shortlistFailed: true })).toEqual(["shortlist_failed"]); // 4
    expect(await codes({ breaks: { codes: 100, left: 6 } })).toEqual(["breaks_many"]); // 5
    expect(await codes({ breaks: null })).toEqual([]);
  });

  it("condition 3: under 98 % of the liquid codes, or far from the recent median, is short", async () => {
    await steps();
    for (const [i, bars] of [30, 30, 30].entries()) {
      await recordSuccessOnce(db, {
        job: "picks-health",
        market: MARKET,
        concurrencyKey: healthKey(MARKET, DAYS[N - 4 + i]!),
        scheduledFor: DAYS[N - 4 + i]!,
        now: at(DAYS[N - 4 + i]!, "08:00"),
        itemsProcessed: 0,
        details: { bars },
      });
    }
    expect(await codes()).toEqual(["bars_short"]);
  });

  it("condition 6: partial signals (a D-1899 night) leave the night Reduced", async () => {
    await steps({ "arena-signals": { partial: ["announcements_unread"] } });
    expect(await codes()).toEqual(["signals_partial"]);
    expect(stateOf(["signals_partial"])).toBe("reduced");
    await run("DELETE FROM run_record");
    await steps({ "arena-signals": { reason: "late_2a" } });
    expect(await codes()).toEqual(["signals_partial"]);
  });

  it("conditions 7, 8 and 9: no news poll, no market state, a missing step", async () => {
    await steps({}, "arena-review");
    expect(await codes()).toEqual(["step_missing"]);
    await run("DELETE FROM run_record");
    await steps();
    const other = DAYS[N - 2]!;
    const old = await codes({ d: other, now: at(other, "08:00") });
    expect(old).toEqual(expect.arrayContaining(["news_missing", "regime_missing", "step_missing"]));
    expect(stateOf(["news_missing"])).toBe("reduced");
    expect(stateOf(["news_missing", "step_missing"])).toBe("failed");
  });
});

describe("readNightHealth", () => {
  const read = (now = NOW) => readNightHealth(db, { market: MARKET, now, calendar: [] });
  const parity = (ok: boolean, d = D) =>
    recordSuccessOnce(db, {
      job: "picks-parity",
      market: MARKET,
      concurrencyKey: parityKey(MARKET, d),
      scheduledFor: d,
      now: NOW,
      itemsProcessed: 0,
      details: { ok },
    });

  it("a missing record is Failed", async () => {
    const v = await read(at(D, "13:00"));
    expect(v).toMatchObject({ d: D, state: "failed", lastCompleteD: null, parityPending: false });
    expect(v.reasons).toEqual(["no check was recorded for the night"]);
  });

  it("complete with parity pending, then Failed with no parity record by 07:00", async () => {
    await steps();
    await storeNightHealth(db, facts());
    expect(await read()).toMatchObject({ d: D, state: "complete", parityPending: true });
    // 07:00 Sydney the next day is 20:00 UTC on D (AEDT) or 21:00 UTC (AEST)
    const late = await read(at(D, "21:30"));
    expect(late).toMatchObject({ state: "failed", parityPending: false });
    expect(late.reasons).toEqual(["the second calculation did not run"]);
    await parity(true);
    expect(await read(at(D, "21:30"))).toMatchObject({ state: "complete", parityPending: false });
  });

  it("a parity mismatch makes the night Failed", async () => {
    await steps();
    await storeNightHealth(db, facts());
    await parity(false);
    const v = await read();
    expect(v.state).toBe("failed");
    expect(v.reasons).toEqual(["the stored picks do not match a second calculation"]);
  });

  it("before tonight's run is due it shows last session's night, and links the last complete night", async () => {
    await steps();
    await storeNightHealth(db, facts());
    await parity(true);
    const morning = await read(at(next(D), "01:00"));
    expect(morning).toMatchObject({ d: D, state: "complete" });
    const later = await read(at(next(next(next(D))), "13:00"));
    expect(later.state).toBe("failed");
    expect(later.d).not.toBe(D);
    expect(later.lastCompleteD).toBe(D);
  });

  it("reads the calendar itself when none is given", async () => {
    expect((await readNightHealth(db, { market: MARKET, now: at(D, "13:00") })).state).toBe(
      "failed",
    );
  });
});

describe("parity from a fresh read", () => {
  const params = defaultAgentParams();
  const parityRun = (now = at(D, "13:15")) =>
    runPicksParity(db, { market: MARKET, params, calendar: [], now });

  it("has nothing to check before any night is recorded", async () => {
    expect(await parityRun()).toEqual({ state: "no_night" });
  });

  it("the night stores its record; the second calculation agrees; a changed bar is caught", async () => {
    await runPicksNight(db, { market: MARKET, d: D, params, calendar: [], now: NOW });
    const stored = await db.execute({
      sql: "SELECT details_json FROM run_record WHERE concurrency_key = ?",
      args: [healthKey(MARKET, D)],
    });
    expect(stored.rows).toHaveLength(1);
    const first = await parityRun();
    expect(first).toMatchObject({ state: "stored", d: D, mismatched: 0 });
    expect((first as { checked: number }).checked).toBeGreaterThan(0);
    expect(await parityRun()).toEqual({ state: "already", d: D });
    // plant a different stored input: the next calculation reads it afresh and disagrees
    await run("DELETE FROM run_record WHERE job = 'picks-parity'");
    await run("DROP TRIGGER price_bar_no_update");
    await run("UPDATE price_bar SET c = ROUND(c * 1.01, 3) WHERE d = ?", [D]);
    const second = await parityRun();
    expect((second as { mismatched: number }).mismatched).toBeGreaterThan(0);
  });

  it("a non-trading day writes no record; a trading day with no picks asked for still does", async () => {
    const weekend = next(DAYS.find((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 5)!);
    const none = { ...params, picks: { ...params.picks, picksPerProfile: 0 } };
    await runPicksNight(db, { market: MARKET, d: weekend, params: none, calendar: [], now: NOW });
    expect((await db.execute("SELECT 1 FROM run_record WHERE job = 'picks-health'")).rows).toEqual(
      [],
    );
    await runPicksNight(db, { market: MARKET, d: D, params: none, calendar: [], now: NOW });
    expect(
      (await db.execute("SELECT 1 FROM run_record WHERE job = 'picks-health'")).rows,
    ).toHaveLength(1);
  });
});

describe("the outlets under picks_health_gate (D-1915)", () => {
  const now = at(D, "13:00");

  it("key off: nothing is read; key on: a night with no record is Failed everywhere", async () => {
    expect(await nightGate(db, { market: MARKET, now, calendar: [] })).toBeNull();
    expect(await nightNotVerified(db, new Date(now))).toBeNull();
    await setConfig(db, { key: "picks_health_gate", value: 1, userId: null, now });
    const gate = await nightGate(db, { market: MARKET, now, calendar: [] });
    expect(gate?.state).toBe("failed");
    const problem = await nightNotVerified(db, new Date(now));
    expect(problem?.kind).toBe("night_unverified");
    expect(problem?.summary).toContain("no check was recorded for the night");
  });

  it("a Failed night raises no price alert, and still withdraws", () => {
    const state = {
      state: "armed" as const,
      limitMicro: 10_000_000n,
      stopMicro: 9_000_000n,
      armedSession: D,
      sessionsArmed: 1,
      hitThisSession: false,
    };
    const quote = {
      code: "ZZUP0",
      lastMicro: 9_500_000n,
      quoteAt: at(D, "01:00"),
      volume: 1000,
      halted: false,
    } as unknown as DelayedQuote;
    const ctx = {
      session: D,
      now: new Date(at(D, "01:25")),
      halted: false,
      inList: true,
      filled: false,
      muted: false,
      params: { chaseCapPct: 1, maxSessions: 5, maxAgeMin: 30, delayMin: 20 },
    };
    expect(evaluateAlert(state, quote, ctx)?.state).toBe("hit");
    expect(evaluateAlert(state, quote, { ...ctx, nightFailed: true })).toBeNull();
    expect(evaluateAlert(state, quote, { ...ctx, nightFailed: true, filled: true })).toMatchObject({
      state: "cleared",
      reason: "filled",
    });
  });

  it("the banner words each state", () => {
    const base = { d: "2027-01-05", parityPending: false, reasons: [], lastCompleteD: null };
    const html = (night: NightHealthView) =>
      renderToStaticMarkup(createElement(NightHealthBanner, { night }));
    expect(html({ ...base, state: "complete" })).toContain("Night: Tue 5 Jan 2027, complete");
    expect(html({ ...base, state: "complete", parityPending: true })).toContain(
      "second check pending",
    );
    expect(
      html({ ...base, state: "reduced", reasons: ["strategies missing; shortlist only"] }),
    ).toContain("reduced: strategies missing; shortlist only");
    const failed = html({
      ...base,
      state: "failed",
      reasons: ["prices are missing"],
      lastCompleteD: "2027-01-04",
    });
    expect(failed).toContain("prices are missing. No parcels are shown.");
    expect(failed).toContain("Last complete night, Mon 4 Jan 2027, for reference");
    expect(html({ ...base, state: "failed" })).not.toContain("for reference");
  });
});

describe("the Picks page loader on a Failed night", () => {
  it("shows no parcel with the key on, and everything as before with it off", async () => {
    // the picks of the parity night above are stored already
    await run("DELETE FROM run_record");
    const env = {
      main: db,
      auth: db,
      user: { userId: "t", role: "owner" },
      mask: { masked: false },
      now: new Date(at(D, "13:00")),
      market: MARKET,
      currency: "AUD",
    } as unknown as LoaderEnv;
    const first = await db.execute({
      sql: "SELECT profile FROM pick WHERE market = ? AND d = ? LIMIT 1",
      args: [MARKET, D],
    });
    const q = { profile: String(first.rows[0]!.profile), d: undefined };
    const set = (value: number) =>
      setConfig(db, { key: "picks_health_gate", value, userId: null, now: NOW });
    await set(0);
    const off = await loadPicks(env, q);
    expect(off.night).toBeUndefined();
    expect(off.picks[0]!.size).not.toBeNull();
    expect(off.picks[0]!.noParcel).toBeUndefined();
    await set(1);
    const on = await loadPicks(env, q);
    expect(on.night?.state).toBe("failed");
    expect(on.picks[0]).toMatchObject({ size: null, riskAtStop: null, noParcel: true });
  });
});
