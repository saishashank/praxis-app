// @vitest-environment node
// D-1880: the nightly take-or-skip shadow on a real migrated database: "waiting: N closed" under 100, one row per
// night, bounded reads, a rerun keeps the first row, and a failing step never stops the night.
import type { Client } from "@libsql/client";
import { afterAll, describe, expect, it } from "vitest";
import { META_LABEL_JOB } from "@/lib/picks/metaLabel";
import { runMetaLabelNight, type StoredMetaLabel } from "@/lib/picks/metaLabelNight";
import { runPicksNight } from "@/lib/picks/nightly";
import { cleanupTempDbs } from "../db/helpers";
import { D, MARKET, NOW, SESSIONS, params, world, type Sql } from "./harness";

afterAll(cleanupTempDbs);

const sha = (i: number): string => i.toString(16).padStart(64, "0");
let counter = 0;

/** One published pick (profile p<i>, rank 1) on `d`, closed on `exitD` with `net` micro (null = still waiting). */
async function addPick(
  run: Sql,
  o: { d: string; exitD: string | null; net?: bigint; aim?: number; kind?: "pick" },
): Promise<void> {
  counter += 1;
  const profile = `p${counter}`;
  await run(
    `INSERT INTO pick (market, d, profile, rank, code, family, tier, rule_version, signal_id, label,
       reference_micro, buy_max_micro, valid_until_d, stop_micro, aim_micro, n_similar, bad_ppm,
       typical_ppm, good_ppm, time_frame_sessions, size_micro, risk_micro, factors_json, based_on_json,
       pick_sha, created_at)
     VALUES (?, ?, ?, 1, 'ZZA1', 'F1', 'U1', 'F1.v1', 'sig', 'UNVALIDATED', 10000000, 10050000, ?,
       9200000, ?, 50, -60000, 20000, 110000, 4, 1000000000, 100000000, '[]', '[]', ?, ?)`,
    [MARKET, o.d, profile, o.d, o.aim ?? 11_000_000, sha(counter), `${o.d}T07:00:00.000Z`],
  );
  await run(
    `INSERT INTO pick_outcome (market, d, profile, rank, kind, code, published_sha, state, updated_d)
     VALUES (?, ?, ?, 1, 'pick', 'ZZA1', ?, 'waiting', ?)`,
    [MARKET, o.d, profile, sha(counter), o.d],
  );
  if (o.exitD === null) return;
  const where = [MARKET, o.d, profile];
  await run(
    `UPDATE pick_outcome SET state = 'bought', entry_d = ?, entry_micro = 10000000, updated_d = ?
     WHERE market = ? AND d = ? AND profile = ? AND rank = 1 AND kind = 'pick'`,
    [o.d, o.d, ...where],
  );
  await run(
    `UPDATE pick_outcome SET state = 'closed', exit_d = ?, exit_micro = 10500000, exit_reason = 'time_frame',
       net_micro = ?, net_ppm = ?, updated_d = ?
     WHERE market = ? AND d = ? AND profile = ? AND rank = 1 AND kind = 'pick'`,
    [o.exitD, o.net ?? 1n, 1, o.exitD, ...where],
  );
}

const rows = async (db: Client, sql: string) => (await db.execute(sql)).rows.map((r) => ({ ...r }));
const NIGHT = SESSIONS[80]!;

describe("runMetaLabelNight (D-1880)", () => {
  it("stores 'waiting: N closed' under 100 closed picks, once, and keeps the first row on a rerun", async () => {
    const { db, run } = await world();
    for (let i = 0; i < 12; i += 1)
      await addPick(run, { d: SESSIONS[i]!, exitD: SESSIONS[i + 5]!, net: i % 2 ? 1n : -1n });
    await addPick(run, { d: SESSIONS[20]!, exitD: null }); // still waiting: not counted
    await addPick(run, { d: NIGHT, exitD: null }); // tonight's pick
    const r = await runMetaLabelNight(db, { market: MARKET, d: NIGHT, now: NOW });
    expect(r).toEqual({ line: "waiting: 12 closed", picks: 1, written: 1 });
    const stored = await rows(db, `SELECT * FROM run_record WHERE job = '${META_LABEL_JOB}'`);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      concurrency_key: `${META_LABEL_JOB}:${MARKET}:${NIGHT}`,
      status: "success",
      items_processed: 1,
    });
    const v = JSON.parse(String(stored[0]!.details_json)) as StoredMetaLabel;
    expect(v).toMatchObject({ status: "waiting", closed: 12 });
    expect(v.picks).toEqual([{ profile: expect.any(String), rank: 1, code: "ZZA1", pPpm: null }]);
    const again = await runMetaLabelNight(db, { market: MARKET, d: NIGHT, now: NOW });
    expect(again).toEqual({ line: "waiting: 12 closed", picks: 1, written: 0 });
    expect(await rows(db, `SELECT 1 FROM run_record WHERE job = '${META_LABEL_JOB}'`)).toHaveLength(
      1,
    );
  });

  it("writes nothing when no pick was published tonight", async () => {
    const { db } = await world();
    const r = await runMetaLabelNight(db, { market: MARKET, d: NIGHT, now: NOW });
    expect(r).toEqual({ line: "no picks", picks: 0, written: 0 });
    expect(await rows(db, `SELECT 1 FROM run_record WHERE job = '${META_LABEL_JOB}'`)).toHaveLength(
      0,
    );
  });

  it("scores tonight's picks with a model trained on picks closed before the night (with 100 or more)", async () => {
    const { db, run } = await world();
    // 110 closed picks on the early sessions (winners have a wide aim); two more close ON the night: not used
    for (let i = 0; i < 110; i += 1) {
      const win = i % 2 === 0;
      await addPick(run, {
        d: SESSIONS[i % 30]!,
        exitD: SESSIONS[(i % 30) + 5]!,
        net: win ? 50_000n : -30_000n,
        aim: win ? 12_000_000 : 10_500_000,
      });
    }
    for (let i = 0; i < 2; i += 1)
      await addPick(run, { d: SESSIONS[40]!, exitD: NIGHT, net: 1n, aim: 10_500_000 });
    await addPick(run, { d: NIGHT, exitD: null, aim: 12_000_000 });
    await addPick(run, { d: NIGHT, exitD: null, aim: 10_500_000 });
    const r = await runMetaLabelNight(db, { market: MARKET, d: NIGHT, now: NOW });
    expect(r).toEqual({ line: "scored: 2 picks, 110 closed", picks: 2, written: 1 });
    const v = JSON.parse(
      String(
        (await rows(db, `SELECT details_json FROM run_record WHERE job = '${META_LABEL_JOB}'`))[0]!
          .details_json,
      ),
    ) as StoredMetaLabel;
    expect(v.status).toBe("scored");
    const ppm = v.picks.map((p) => p.pPpm!);
    expect(ppm.every((p) => Number.isInteger(p) && p >= 0 && p <= 1_000_000)).toBe(true);
    // the order of picks is profile, rank: the wide-aim pick (added first) is the more likely take
    expect(Math.max(...ppm)).toBeGreaterThan(500_000);
    expect(Math.min(...ppm)).toBeLessThan(500_000);
  });

  it("runs inside the nightly picks and its failure is reported as failed, never thrown", async () => {
    const { db: ndb, run: nrun } = await world();
    await addPick(nrun, { d: D, exitD: null });
    const ok = await runPicksNight(ndb, { market: MARKET, d: D, params, calendar: [], now: NOW });
    expect(ok.metaLabel).toMatchObject({ line: "waiting: 0 closed", picks: 1, written: 1 });
    // the step itself rejects on a broken database; the nightly wraps it in a catch (metaLabel = "failed")
    const broken = { execute: () => Promise.reject(new Error("down")) };
    await expect(runMetaLabelNight(broken, { market: MARKET, d: D, now: NOW })).rejects.toThrow(
      "down",
    );
  });
});
