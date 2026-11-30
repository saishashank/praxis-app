// @vitest-environment node
// D-1863: the mover lists (Evening Review, daily learning World) rank on the adjusted previous close and
// leave out a code with an unexplained price break. ZZF1 consolidated with no recorded action (left out,
// reason price_break), ZZF2 with a confirmed action (ranked on the adjusted close), ZZF3 with an action
// confirmed only after the evening of D (not applied: no look-ahead), ZZR a real +120 % move on normal
// volume (still listed). Synthetic ZZ codes and dates.
import type { Client } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadWorld } from "@/lib/learning/dailyLoad";
import { readMissedMovers } from "@/lib/review/missedMovers";
import type { Ctx } from "@/lib/review/sections";
import { cleanupTempDbs, freshDb } from "../db/helpers";

const PREV = "2030-03-04"; // Monday
const D = "2030-03-05"; // Tuesday
let db: Client;

/** The 30 weekdays up to and including PREV, oldest first. */
const history = (): string[] => {
  const out: string[] = [];
  const t = new Date(`${PREV}T00:00:00Z`);
  while (out.length < 30) {
    if (t.getUTCDay() !== 0 && t.getUTCDay() !== 6) out.unshift(t.toISOString().slice(0, 10));
    t.setUTCDate(t.getUTCDate() - 1);
  }
  return out;
};

const bar = (code: string, d: string, c: number, volume: number) =>
  db.execute({
    sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
          VALUES ('AU', ?, ?, ?, ?, ?, ?, ?, 'test', ?, ?)`,
    args: [code, d, c, c, c, c, volume, `${d}T07:00:00.000Z`, `${d}T07:00:00.000Z`],
  });

async function share(code: string, prevClose: number, dClose: number, dVolume: number) {
  await db.execute({
    sql: `INSERT INTO universe_snapshot (market, d, code, status, tier, mcap_est, adv, halted)
          VALUES ('AU', ?, ?, 'active', 'U1', 1e9, 1e7, 0)`,
    args: [D, code],
  });
  for (const d of history()) await bar(code, d, prevClose, 100_000);
  await bar(code, D, dClose, dVolume);
}

/** A consolidation 1-for-5 confirmed (or queued) for `code`, ex-date D, first known at `knownAt`. */
async function consolidation(code: string, knownAt: string, status: string) {
  const res = await db.execute({
    sql: `INSERT INTO corporate_action (market, code, type, ex_date, record_date, payload_json, evidence_json, known_at)
          VALUES ('AU', ?, 'consolidation', ?, NULL, ?, NULL, ?)`,
    args: [code, D, JSON.stringify({ old: 5, new: 1 }), knownAt],
  });
  await db.execute({
    sql: `INSERT INTO corporate_action_event (action_id, at, status, by, note)
          VALUES (?, ?, ?, 'synthetic', NULL)`,
    args: [res.lastInsertRowid as never, knownAt, status],
  });
}

beforeAll(async () => {
  db = await freshDb("main");
  // 0.35 -> 1.83 (x5.2) with the volume falling to a fifth: a 1-for-5 consolidation
  await share("ZZF1", 0.35, 1.83, 20_000);
  await share("ZZF2", 0.35, 1.83, 20_000);
  await share("ZZF3", 0.35, 1.83, 20_000);
  await share("ZZR", 1, 2.2, 100_000); // a real +120 % on normal volume
  for (let i = 1; i <= 6; i += 1) await share(`ZZN${i}`, 10, 10 + i / 10, 100_000);
  await consolidation("ZZF2", `${PREV}T10:00:00.000Z`, "auto_confirmed");
  await consolidation("ZZF3", "2030-03-06T02:00:00.000Z", "auto_confirmed"); // confirmed after the evening of D
});

afterAll(cleanupTempDbs);

const ctx = (): Ctx =>
  ({
    db,
    market: "AU",
    d: D,
    env: "production",
    appUrl: "https://example.test",
    now: new Date(`${D}T09:00:00.000Z`),
    currency: "AUD",
    mode: "full",
    tradingDay: true,
    calendar: [],
  }) as unknown as Ctx;

describe("Evening Review movers (D-1863)", () => {
  it("lists no fake gainer, ranks the confirmed consolidation on its adjusted close", async () => {
    const f = (await readMissedMovers(ctx()))!;
    const codes = f.gainers.map((g) => g.code);
    expect(codes).not.toContain("ZZF1"); // unexplained break: left out
    expect(codes).not.toContain("ZZF3"); // action known too late: not applied, so still unexplained
    expect(codes[0]).toBe("ZZR"); // the real +120 % move stays on top
    const adjusted = f.gainers.find((g) => g.code === "ZZF2")!;
    expect(adjusted.movePpm).toBe(Math.round(((1.83 - 1.75) * 1_000_000) / 1.75)); // 0.35 x 5 = 1.75
  });
});

describe("daily learning World (D-1863)", () => {
  it("moves on the adjusted close, price_break codes recorded and out of the liquid set", async () => {
    const w = (await loadWorld(db, { market: "AU", d: D, prev: PREV }))!;
    const moved = w.moves.map((m) => m.code);
    expect(moved).not.toContain("ZZF1");
    expect(moved).not.toContain("ZZF3");
    expect(moved[0]).toBe("ZZR");
    expect(moved).toContain("ZZF2");
    expect([...(w.broken ?? [])].sort()).toEqual(["ZZF1", "ZZF3"]);
    expect(w.liquidCodes).not.toContain("ZZF1");
    expect(w.liquidCodes).toContain("ZZF2");
    // the share series of the consolidated code is continuous: earlier bars x5, volume / 5, ex-date raw
    const bars = w.shares.get("ZZF2")!.bars;
    expect(bars[0]!.c).toBeCloseTo(1.75, 9);
    expect(bars[0]!.v).toBe(20_000);
    expect(bars[bars.length - 1]!.c).toBe(1.83);
  });

  it("never writes price_bar", async () => {
    const r = await db.execute({
      sql: "SELECT c FROM price_bar WHERE code = 'ZZF2' AND d = ?",
      args: [PREV],
    });
    expect(Number(r.rows[0]!.c)).toBe(0.35);
  });
});
