// @vitest-environment node
// D-1867: migration 0044 (universe_score), the nightly step on the bars the shortlist already read, the append-only
// rerun and the market guard. Synthetic ZZ codes and dates.
import type { Client, InStatement } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadMigrations, migrateDown, migrateUp } from "@/lib/db/migrate-core.mjs";
import { loadShortlistInputs, type LoadedBars } from "@/lib/picks/shortlistLoad";
import { runUniverseScoreNight } from "@/lib/scores/universeScoreNight";
import {
  readLatestScore,
  readLatestScores,
  writeUniverseScores,
} from "@/lib/scores/universeScoreStore";
import { scoreUniverse } from "@/lib/scores/universeScore";
import { cleanupTempDbs, freshDb, MIGRATIONS, schemaOf, tempDbUrl, track } from "../db/helpers";
import { createClient } from "@libsql/client";

const START = Date.parse("2025-01-01T00:00:00Z");
const day = (i: number) => new Date(START + i * 86_400_000).toISOString().slice(0, 10);
const N = 340;
const EX = 300;
const D = day(N - 1);
const NOW = `${D}T09:00:00.000Z`;
let db: Client;

const p4 = (x: number): number => Math.round(x * 10_000) / 10_000;

function rows(code: string, g: number, phase: number, consolidated: boolean): InStatement[] {
  return Array.from({ length: N }, (_, i) => {
    const base = 10 * (1 + g) ** i * (1 + 0.01 * Math.sin(i / 3 + phase));
    const post = consolidated && i >= EX;
    const c = post ? base * 10 : base;
    return {
      sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
            VALUES ('AU', ?, ?, ?, ?, ?, ?, ?, 'test', ?, ?)`,
      args: [
        code,
        day(i),
        p4(c * 0.998),
        p4(c * 1.015),
        p4(c * 0.985),
        p4(c),
        post ? 10_000 : 100_000,
        `${day(i)}T07:00:00.000Z`,
        `${day(i)}T07:00:00.000Z`,
      ],
    };
  });
}

async function confirm() {
  const res = await db.execute({
    sql: `INSERT INTO corporate_action (market, code, type, ex_date, record_date, payload_json, evidence_json, known_at)
          VALUES ('AU', 'ZZCON', 'consolidation', ?, NULL, ?, NULL, ?)`,
    args: [day(EX), JSON.stringify({ old: 10, new: 1 }), `${day(EX - 1)}T00:00:00.000Z`],
  });
  await db.execute({
    sql: `INSERT INTO corporate_action_event (action_id, at, status, by, note)
          VALUES (?, ?, 'auto_confirmed', 'synthetic', NULL)`,
    args: [res.lastInsertRowid as never, `${day(EX - 1)}T00:00:00.000Z`],
  });
}

beforeEach(async () => {
  db = await freshDb("main");
  const stmts: InStatement[] = [];
  const codes: [string, string][] = [["ZZCON", "U1"]];
  stmts.push(...rows("ZZCON", 0.005, 0, true));
  [0.004, 0.0035, 0.003, 0.0028, 0.0025].forEach((g, k) => {
    codes.push([`ZZUP${k}`, "U1"]);
    stmts.push(...rows(`ZZUP${k}`, g, k + 1, false));
  });
  [0, -0.001, 0.0002, -0.0005, 0.0001, -0.002].forEach((g, k) => {
    codes.push([`ZZFL${k}`, "U2"]);
    stmts.push(...rows(`ZZFL${k}`, g, k + 7, false));
  });
  for (const [code, tier] of codes) {
    stmts.push({
      sql: `INSERT INTO universe_snapshot (market, d, code, status, tier, mcap_est, adv, halted)
            VALUES ('AU', ?, ?, 'active', ?, 1e9, 1e7, 0)`,
      args: [D, code, tier],
    });
  }
  await db.batch(stmts, "write");
});
afterEach(cleanupTempDbs);

/** The shortlist's own read, with the bars it loaded handed to the score step. */
async function night(): Promise<{ loaded: LoadedBars; reads: string[] }> {
  const reads: string[] = [];
  const spy = {
    execute: (q: { sql: string; args: (string | number)[] }) => {
      reads.push(q.sql);
      return db.execute(q);
    },
  };
  let loaded: LoadedBars | null = null;
  await loadShortlistInputs(spy as never, {
    market: "AU",
    d: D,
    exclude: new Set(),
    share: (l) => {
      loaded = l;
    },
  });
  return { loaded: loaded as unknown as LoadedBars, reads };
}

const count = async (): Promise<number> =>
  Number((await db.execute("SELECT COUNT(*) AS n FROM universe_score")).rows[0]!.n);

describe("the nightly universe score (D-1867)", () => {
  it("scores every liquid code on the shortlist's own bars, leaves an unexplained break out, and reads no bars itself", async () => {
    const { loaded } = await night();
    const reads: string[] = [];
    const spy = {
      execute: (q: { sql: string; args: (string | number)[] }) => {
        reads.push(q.sql);
        return db.execute(q);
      },
      batch: db.batch.bind(db),
    };
    const r = await runUniverseScoreNight(spy as never, {
      market: "AU",
      d: D,
      loaded,
      now: NOW,
      calendar: [],
    });
    expect(r.scored).toBe(11);
    expect(r.left).toEqual({ short_history: 0, price_break: 1 });
    expect(r.written).toBe(11);
    expect(r.trial).toBe("pending 0");
    expect(reads.some((s) => /FROM price_bar/i.test(s))).toBe(false); // no second read of the bars
    const stored = await db.execute("SELECT code FROM universe_score ORDER BY code");
    expect(stored.rows.map((x) => String(x.code))).not.toContain("ZZCON");
    expect(await count()).toBe(11);
  });

  it("scores a code whose re-base is confirmed, on the adjusted bars", async () => {
    await confirm();
    const { loaded } = await night();
    const r = await runUniverseScoreNight(db, {
      market: "AU",
      d: D,
      loaded,
      now: NOW,
      calendar: [],
    });
    expect(r.scored).toBe(12);
    const con = await readLatestScore(db, { market: "AU", code: "ZZCON" });
    // the steadiest riser: a continuous rise, not a 10x jump, so a high score and a sensible trend driver
    expect(con!.score).toBeGreaterThan(60);
    expect(con!.drivers).toHaveLength(3);
    expect(con!.d).toBe(D);
  });

  it("a rerun of the same night writes nothing new, whatever the clock says", async () => {
    const { loaded } = await night();
    const first = await runUniverseScoreNight(db, {
      market: "AU",
      d: D,
      loaded,
      now: NOW,
      calendar: [],
    });
    const before = await db.execute("SELECT * FROM universe_score ORDER BY code");
    const again = await runUniverseScoreNight(db, {
      market: "AU",
      d: D,
      loaded,
      now: `${D}T21:00:00.000Z`,
      calendar: [],
    });
    expect(first.written).toBe(11);
    expect(again.written).toBe(0);
    expect((await db.execute("SELECT * FROM universe_score ORDER BY code")).rows).toEqual(
      before.rows,
    );
  });

  it("has no look-ahead: bars after the night do not change the stored scores", async () => {
    const { loaded } = await night();
    await runUniverseScoreNight(db, { market: "AU", d: D, loaded, now: NOW, calendar: [] });
    const a = await db.execute(
      "SELECT code, score, factors_json FROM universe_score ORDER BY code",
    );
    const extra: InStatement[] = [];
    for (const code of ["ZZUP0", "ZZFL0"]) {
      extra.push({
        sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
              VALUES ('AU', ?, ?, 99, 99, 99, 99, 9999999, 'test', 'x', 'x')`,
        args: [code, day(N)],
      });
    }
    await db.batch(extra, "write");
    const again = await night();
    const r = scoreUniverse({
      d: D,
      codes: again.loaded.codes,
      bars: again.loaded.bars,
      broken: again.loaded.left,
    });
    expect(r.scored.map((s) => [s.code, s.score])).toEqual(
      a.rows
        .map((x) => [x.code, x.score])
        .sort((p, q) => Number(q[1]) - Number(p[1]) || (String(p[0]) < String(q[0]) ? -1 : 1)),
    );
  });

  it("is append-only and refuses a market that is not enabled", async () => {
    await writeUniverseScores(db, {
      market: "AU",
      d: D,
      scores: scoreUniverse({
        d: D,
        codes: ["ZZUP0", "ZZUP1", "ZZUP2", "ZZFL0", "ZZFL1"],
        bars: (await night()).loaded.bars,
      }).scored,
      now: NOW,
    });
    await expect(db.execute("UPDATE universe_score SET score = 1")).rejects.toThrow(/append-only/);
    await expect(db.execute("DELETE FROM universe_score")).rejects.toThrow(/append-only/);
    await expect(
      db.execute(
        `INSERT INTO universe_score (market, d, code, score, factors_json, drivers_json, version, created_at)
         VALUES ('IN', '${D}', 'ZZ', 50, '{}', '[]', 'US1', '${NOW}')`,
      ),
    ).rejects.toThrow(/MarketNotEnabled universe_score/);
    await expect(
      db.execute(
        `INSERT INTO universe_score (market, d, code, score, factors_json, drivers_json, version, created_at)
         VALUES ('AU', '${D}', 'ZZ', 101, '{}', '[]', 'US1', '${NOW}')`,
      ),
    ).rejects.toThrow(/CHECK/);
  });

  it("reads the latest night of a few codes in one bounded query", async () => {
    const { loaded } = await night();
    await runUniverseScoreNight(db, { market: "AU", d: D, loaded, now: NOW, calendar: [] });
    const m = await readLatestScores(db, { market: "AU", codes: ["ZZUP0", "ZZFL0", "NOPE"] });
    expect([...m.keys()].sort()).toEqual(["ZZFL0", "ZZUP0"]);
    expect(await readLatestScores(db, { market: "AU", codes: [] })).toEqual(new Map());
    expect(await readLatestScore(db, { market: "AU", code: "ZZUP0", asOfD: day(10) })).toBeNull();
  });
});

describe("migration 0044_universe_score (D-1867)", () => {
  it("is migration 44, rolls back and comes back identical", async () => {
    const d2 = track(createClient({ url: tempDbUrl() }));
    const ms = await loadMigrations(MIGRATIONS("main"));
    expect(ms[43]).toMatchObject({ version: 44, name: "universe_score" });
    await migrateUp(d2, ms);
    const after = await schemaOf(d2);
    expect(after.join("\n")).toContain("universe_score");
    expect(await migrateDown(d2, ms, 1)).toEqual({ rolledBack: 1, version: 43 });
    expect((await schemaOf(d2)).join("\n")).not.toContain("universe_score");
    expect(await migrateUp(d2, ms)).toEqual({ applied: 1, version: 44 });
    expect(await schemaOf(d2)).toEqual(after);
  });
});
