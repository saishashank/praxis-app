// @vitest-environment node
// D-1869: the shadow pass hangs off the pre-open re-check without touching it: the re-check's result and rows are
// identical whether the shadow pass stores its row or throws, and a replay stores none.
import type { Client } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { runPreopen } from "@/lib/arena/preopen";
import { localToUtc } from "@/lib/data/calendar";
import { cleanupTempDbs } from "../db/helpers";
import { MARKET, NOW, setMode, setupReplay } from "../arena/replayHarness";

afterEach(cleanupTempDbs);

const at = (d: string, hm: string): string => localToUtc(d, hm, "Australia/Sydney").toISOString();

async function prep(): Promise<{ db: Client; prior: string; d: string }> {
  const s = await setupReplay({ startD: "2030-01-07", sessions: 30, seed: 3, keep: ["E01"] });
  await setMode(s.db, "full");
  const prior = s.ds.dates[1];
  const d = s.ds.dates[2];
  const cohort = s.cohortIds.find((id) => id.startsWith("E01@")) as string;
  await s.db.execute({
    sql: `INSERT INTO arena_order (id, cohort_id, decided_d, code, side, kind, qty, ref_stop_micro, tier)
          VALUES ('O1', ?, ?, 'ZZA', 'buy', 'entry', 30, 500000, 'U1')`,
    args: [cohort, prior],
  });
  await s.db.execute({
    sql: `INSERT OR IGNORE INTO universe_snapshot (market, d, code, status, tier, mcap_est, adv, halted)
          VALUES ('AU', ?, 'ZZA', 'active', 'U1', 1e9, 1e7, 0)`,
    args: [prior],
  });
  await s.db.execute({
    sql: `INSERT INTO announcement (market, code, ann_id, published_at, ingested_at, type, price_sensitive, title, url, source)
          VALUES ('AU', 'ZZA', 'n1', ?, ?, 'Earnings Release', 1, 'Results', NULL, 'asx_announcements')`,
    args: [at(d, "08:30"), at(d, "08:30")],
  });
  return { db: s.db, prior, d };
}

const shadowRows = async (db: Client) =>
  (await db.execute("SELECT concurrency_key FROM run_record WHERE job = 'preopen-shadow'")).rows;
const checkState = async (db: Client) => ({
  orders: (
    await db.execute("SELECT id, status, reject_reason FROM arena_order ORDER BY id")
  ).rows.map((r) => JSON.stringify(Object.values(r).map((v) => String(v)))),
  results: (
    await db.execute("SELECT order_id, outcome, reason FROM preopen_result ORDER BY order_id")
  ).rows.map((r) => JSON.stringify(Object.values(r).map((v) => String(v)))),
  run: (await db.execute("SELECT attempt, status, checked, cancelled FROM preopen_run")).rows.map(
    (r) => JSON.stringify(Object.values(r).map((v) => String(v))),
  ),
});

describe("the shadow pass beside the pre-open re-check (D-1869)", () => {
  it("stores one candidate row after the re-check", async () => {
    const s = await prep();
    const r = await runPreopen(s.db, { market: MARKET, d: s.d, now: NOW });
    expect(r).toMatchObject({ status: "ok", checked: 1 });
    expect(await shadowRows(s.db)).toHaveLength(1);
  });

  it("gives the identical re-check result and rows when the shadow pass throws", async () => {
    const a = await prep();
    const ra = await runPreopen(a.db, { market: MARKET, d: a.d, now: NOW });
    const b = await prep();
    const broken = new Proxy(b.db, {
      get(target, prop, recv) {
        if (prop === "execute") {
          return (q: unknown) => {
            if (JSON.stringify(q).includes("preopen-shadow:")) throw new Error("boom");
            return target.execute(q as never);
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as Client;
    const rb = await runPreopen(broken, { market: MARKET, d: b.d, now: NOW });
    expect(rb).toEqual(ra);
    expect(await shadowRows(b.db)).toHaveLength(0);
    expect(await checkState(b.db)).toEqual(await checkState(a.db));
  });

  it("stores nothing in a replay", async () => {
    const s = await prep();
    await runPreopen(s.db, { market: MARKET, d: s.d, replay: true, now: NOW });
    expect(await shadowRows(s.db)).toHaveLength(0);
  });
});
