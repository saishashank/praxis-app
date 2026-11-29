// @vitest-environment node
// D-1872: the nightly tone shadow stores one row per session, never changes it on a rerun, and reads only the window.
import type { Client } from "@libsql/client";
import { afterAll, describe, expect, it } from "vitest";
import { decisionCutoffUtc } from "@/lib/agents/decisionView";
import { runToneShadow } from "@/lib/sentiment/toneNight";
import { cleanupTempDbs, freshDb } from "../db/helpers";

afterAll(cleanupTempDbs);

const D = "2030-03-05"; // a Tuesday
const PREV = "2030-03-04";
const NOW = "2030-03-05T08:00:00.000Z";
const params = { decisionCutoff: "18:10" };
const cut = (d: string): string => decisionCutoffUtc(d, "18:10");
const at = (iso: string, mins: number): string =>
  new Date(Date.parse(iso) + mins * 60_000).toISOString();

let n = 0;
const add = (db: Client, code: string, published: string, title: string, ps = 1) =>
  db.execute({
    sql: `INSERT INTO announcement (market, code, ann_id, published_at, ingested_at, type, price_sensitive, title, url, source)
          VALUES ('AU', ?, ?, ?, ?, NULL, ?, ?, NULL, 'test')`,
    args: [code, `n${(n += 1)}`, published, published, ps, title],
  });

async function seed(db: Client): Promise<void> {
  for (const [code, tier] of [
    ["AAA", "U1"],
    ["BBB", "U2"],
    ["CCC", "U1"],
    ["DDD", "U3"],
  ] as const) {
    await db.execute({
      sql: `INSERT INTO universe_snapshot (market, d, code, status, tier, mcap_est, adv, halted)
            VALUES ('AU', ?, ?, 'active', ?, 1e9, 1e7, 0)`,
      args: [D, code, tier],
    });
  }
  await add(db, "AAA", at(cut(PREV), 1), "Upgrade to guidance"); // 18:11 the day before: in
  await add(db, "AAA", at(cut(PREV), -1), "Downgrade"); // 18:09: before the window
  await add(db, "BBB", at(cut(D), 0), "Impairment of assets"); // at the cut-off: in
  await add(db, "CCC", at(cut(D), 1), "Upgrade"); // after the cut-off: out
  await add(db, "DDD", at(cut(PREV), 60), "Upgrade"); // U3: out
  await add(db, "AAA", at(cut(PREV), 90), "Capital raising", 0); // not price-sensitive: out
}

describe("runToneShadow (D-1872)", () => {
  it("stores one row with the positive and negative codes and keeps the first row on a rerun", async () => {
    const db = await freshDb("main");
    await seed(db);
    const o = { market: "AU", d: D, calendar: [], params, now: NOW };
    expect(await runToneShadow(db, o)).toEqual({ positive: 1, negative: 1, written: 1 });
    const rows = await db.execute("SELECT * FROM run_record WHERE job = 'tone-shadow'");
    expect(rows.rows).toHaveLength(1);
    expect(String(rows.rows[0]!.concurrency_key)).toBe(`tone-shadow:AU:${D}`);
    const v = JSON.parse(String(rows.rows[0]!.details_json));
    expect(v).toMatchObject({
      version: "TONE.v1",
      d: D,
      positive: ["AAA"],
      negative: ["BBB"],
      pool: [],
    });
    // a later-ingested announcement inside the window does not change the stored night
    await add(db, "CCC", at(cut(D), -5), "Upgrade");
    expect(await runToneShadow(db, o)).toEqual({ positive: 1, negative: 1, written: 0 });
    const c = await db.execute("SELECT COUNT(*) AS n FROM run_record WHERE job = 'tone-shadow'");
    expect(Number(c.rows[0]!.n)).toBe(1);
  });

  it("keeps the random pool only when there are at least 3 positive codes", async () => {
    const db = await freshDb("main");
    await seed(db);
    await add(db, "BBB", at(cut(PREV), 30), "Contract award"); // BBB: -1 + 1 = 0, neutral
    await add(db, "CCC", at(cut(PREV), 31), "Contract award");
    await add(db, "EEE", at(cut(PREV), 32), "Contract award"); // not in the universe
    await runToneShadow(db, { market: "AU", d: D, calendar: [], params, now: NOW });
    const r = await db.execute(
      "SELECT details_json, items_processed FROM run_record WHERE job = 'tone-shadow'",
    );
    const v = JSON.parse(String(r.rows[0]!.details_json));
    expect(v.positive).toEqual(["AAA", "CCC"]);
    expect(v.negative).toEqual([]);
    expect(v.pool).toEqual([]);
    expect(Number(r.rows[0]!.items_processed)).toBe(2);
  });
});
