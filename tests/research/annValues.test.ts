// @vitest-environment node
// D-1924: the nightly announcement value store and the CXA-004 panel source (CXA-004b). Planted data only: the rebuilt
// night equals a full compute code for code, a night is stored once, an off market stores nothing, a late-stored item
// is not read, stored values win from the first stored night, and the frozen files stay byte-identical.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client, InStatement } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { announcementAngleDefs } from "@/lib/cortex/angles/announcementSet";
import { ANGLES, defaultGrid } from "@/lib/cortex/angles/registry";
import { buildAsOfView } from "@/lib/cortex/pit/asOfView";
import { sessionsBetween } from "@/lib/data/calendar";
import { loadMigrations, migrateDown, migrateUp } from "@/lib/db/migrate-core.mjs";
import { benchmarkIndexOf } from "@/lib/market/staticProfile.mjs";
import { annOutcomes, annPanelLoader, visibleAt } from "@/lib/research/annValues/panel";
import {
  ANN_LIST_CODE,
  ANN_VALUE_ANGLES,
  annNightValues,
  annValueOf,
  readAnnNights,
  recordAnnValues,
} from "@/lib/research/annValues/store";
import { ANN_PLAN_PATH } from "@/lib/research/lineages/annAngles";
import { longWorld } from "../cortex/angles/d3to8World";
import { allowMarket, cleanupTempDbs, freshDb, MIGRATIONS, schemaOf } from "../db/helpers";

vi.setConfig({ testTimeout: 120000 });
afterEach(cleanupTempDbs);

const ROOT = join(__dirname, "../..");
const lf = (p: string) => readFileSync(join(ROOT, p), "utf8").replace(/\r\n/g, "\n");
const sha = (p: string) => createHash("sha256").update(lf(p)).digest("hex");

const count = async (db: Client, where = "1=1") =>
  Number((await db.execute(`SELECT COUNT(*) AS n FROM ann_value_daily WHERE ${where}`)).rows[0]!.n);

const world = longWorld({ sessions: 300 });
const view = buildAsOfView(world);
const T = world.sessions.length - 1;
const D = world.sessions[T]!;

/** The plain computation of one measure for one code (null = not defined). */
const full = (id: string, code: string, t: number): number | null => {
  const def = ANGLES.find((a) => a.id === id)!;
  const v = def.compute!(view, code, t, defaultGrid(def));
  return typeof v === "number" ? v : null;
};

describe("the nightly store", () => {
  it("lists exactly the announcement angles that have a compute", () => {
    expect([...ANN_VALUE_ANGLES]).toEqual(
      announcementAngleDefs()
        .filter((a) => a.compute !== undefined)
        .map((a) => a.id),
    );
    expect(ANN_VALUE_ANGLES).toHaveLength(11);
  });

  it("rebuilds the stored night equal to a full compute, code for code", async () => {
    const db = await freshDb("main");
    const r = await recordAnnValues(db, { market: "AU", d: D, view, t: T });
    expect(r.status).toBe("written");
    const night = (await readAnnNights(db, "AU", [D, "2001-01-01"])).get(D)!;
    expect(night.codes).toEqual(view.codes(T));
    let differing = 0;
    for (const code of view.codes(T)) {
      for (const id of ANN_VALUE_ANGLES) {
        expect(annValueOf(night, code, id), `${code} ${id}`).toBe(full(id, code, T));
        if (annValueOf(night, code, id) !== night.base[id]) differing += 1;
      }
    }
    expect(differing).toBeGreaterThan(0);
    expect(await count(db)).toBe(night.rows.size + 1);
  });

  it("equals a full compute on earlier nights too", () => {
    for (const t of [200, T - 3, T - 1]) {
      const night = annNightValues(view, t);
      for (const code of night.codes)
        for (const id of ANN_VALUE_ANGLES)
          expect(annValueOf(night, code, id), `${t} ${code} ${id}`).toBe(full(id, code, t));
    }
  });

  it("writes nothing on a second run, for an off market or for a view that does not end on d", async () => {
    const db = await freshDb("main");
    await recordAnnValues(db, { market: "AU", d: D, view, t: T });
    const n = await count(db);
    expect((await recordAnnValues(db, { market: "AU", d: D, view, t: T - 1 })).status).toBe(
      "already",
    );
    expect((await recordAnnValues(db, { market: "IN", d: D, view, t: T })).status).toBe(
      "skipped_market",
    );
    expect((await recordAnnValues(db, { market: "ZZ", d: D, view, t: T })).status).toBe(
      "skipped_market",
    );
    expect((await recordAnnValues(db, { market: "AU", d: "2001-01-01", view, t: T })).status).toBe(
      "no_codes",
    );
    expect(await count(db)).toBe(n);
  });

  it("is append-only and refuses a market that is not enabled", async () => {
    const db = await freshDb("main");
    await recordAnnValues(db, { market: "AU", d: D, view, t: T });
    await expect(db.execute("UPDATE ann_value_daily SET values_json = '{}'")).rejects.toThrow(
      /append-only/,
    );
    await expect(db.execute("DELETE FROM ann_value_daily")).rejects.toThrow(/append-only/);
    await expect(
      db.execute("INSERT INTO ann_value_daily VALUES ('IN', '2027-01-04', '*', '{}')"),
    ).rejects.toThrow(/MarketNotEnabled ann_value_daily/);
  });

  it("migration 0045 applies on a database at 0044 and comes out like a fresh one", async () => {
    const ms = await loadMigrations(MIGRATIONS("main"));
    const db = await freshDb("main");
    const top = await schemaOf(db);
    expect(await migrateDown(db, ms, ms.length - 44)).toMatchObject({ version: 44 });
    expect((await schemaOf(db)).some((s) => s.includes("ann_value_daily"))).toBe(false);
    await migrateUp(db, ms);
    expect(await schemaOf(db)).toEqual(top);
  });
});

// ---- the panel source --------------------------------------------------------------------------------

const CODES = ["ZAA", "ZBB", "ZCC", "ZDD"];
const CAL_DAYS = sessionsBetween("2026-09-01", "2027-03-31", []);
const SESSIONS = CAL_DAYS.filter((d) => d >= "2026-10-05" && d <= "2027-01-29");
const at = (i: number) => SESSIONS[i]!;
const open = (k: number, i: number) => Math.round((10 + k + (i * (k + 1)) / 10) * 100) / 100;
const bar = (o: number, plus: number) => Math.round((o + plus) * 100) / 100;

async function insertAll(db: Client, stmts: InStatement[]) {
  for (let i = 0; i < stmts.length; i += 300) await db.batch(stmts.slice(i, i + 300), "write");
}

async function planted(): Promise<Client> {
  const db = await freshDb("main");
  await allowMarket(db, "AU");
  const stmts: InStatement[] = [];
  for (const d of CAL_DAYS)
    stmts.push({
      sql: "INSERT OR REPLACE INTO trading_calendar (market, d, kind, confirmed, source) VALUES ('AU', ?, 'session', 1, 't')",
      args: [d],
    });
  SESSIONS.forEach((d, i) => {
    stmts.push({
      sql: `INSERT INTO index_bar (market, index_code, d, o_micro, h_micro, l_micro, c_micro, source, published_at, ingested_at)
            VALUES ('AU', ?, ?, 1, 1, 1, 7000000000, 't', ?, ?)`,
      args: [benchmarkIndexOf("AU"), d, `${d}T06:00:00Z`, `${d}T06:00:00Z`],
    });
    CODES.forEach((code, k) => {
      stmts.push({
        sql: "INSERT INTO universe_snapshot (market, d, code, status, tier) VALUES ('AU', ?, ?, 'active', 'U1')",
        args: [d, code],
      });
      const o = open(k, i);
      stmts.push({
        sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
              VALUES ('AU', ?, ?, ?, ?, ?, ?, 1000, 't', ?, ?)`,
        args: [code, d, o, bar(o, 1), bar(o, -1), o, `${d}T06:00:00Z`, `${d}T06:00:00Z`],
      });
    });
  });
  // ZAA: price sensitive, stored on its day; ZBB: not price sensitive, stored three sessions late;
  // ZCC: before full coverage, not price sensitive; ZDD: before full coverage, back-filled much later
  const ann = (code: string, d: string, known: string, ps: number) =>
    stmts.push({
      sql: `INSERT INTO announcement_archive (market, code, source, ann_id, published_at, known_at, session_d, timing, type, price_sensitive, title)
            VALUES ('AU', ?, 'asx_announcements', ?, ?, ?, ?, 'intraday', NULL, ?, 'Company update')`,
      args: [code, `${code}-${d}`, `${d}T01:00:00Z`, known, d, ps],
    });
  const full = SESSIONS.findIndex((d) => d >= "2026-11-25");
  ann("ZAA", at(full), `${at(full)}T02:00:00Z`, 1);
  ann("ZBB", at(full), `${at(full + 3)}T02:00:00Z`, 0);
  ann("ZCC", at(5), `${at(5)}T02:00:00Z`, 0);
  ann("ZDD", at(5), "2026-12-20T02:00:00Z", 1);
  await insertAll(db, stmts);
  return db;
}

const FULL0 = SESSIONS.findIndex((d) => d >= "2026-11-25");
const PS = new Set(SESSIONS.slice(0, FULL0));
const KEY = "A-D3-02"; // the price-sensitive weight: 1 flagged, 0.25 not flagged, 0 no announcement

describe("the panel source", () => {
  it("visibleAt: publication or storing time, and price-sensitive only before full coverage", () => {
    const row = {
      publishedAt: "2027-01-04T01:00:00Z",
      knownAt: "2027-01-06T01:00:00Z",
      sessionD: "2027-01-04",
      priceSensitive: 0,
    };
    expect(visibleAt(row, true)).toBe(row.knownAt);
    expect(visibleAt({ ...row, knownAt: "2027-01-01T00:00:00Z" }, false)).toBe(row.publishedAt);
    const early = { ...row, sessionD: "2026-03-02" };
    expect(visibleAt(early, true)).toBeNull();
    expect(visibleAt({ ...early, priceSensitive: 1 }, true)).toBe(early.publishedAt);
    expect(visibleAt(early, false)).toBe(early.knownAt);
  });

  it("recomputes from the archive as stored by each cut-off, with the CXA-004 outcome", async () => {
    const db = await planted();
    const wanted = SESSIONS.slice(0, FULL0 + 6);
    const panel = await annPanelLoader(db, "AU", wanted, [KEY], PS);
    expect([...panel.recomputed]).toEqual(wanted);
    // codes in order ZAA, ZBB, ZCC, ZDD
    expect(panel(KEY, at(5))!.scores).toEqual([0, 0, 0, 1]);
    expect(panel(KEY, at(FULL0))!.scores[0]).toBe(1);
    expect(panel(KEY, at(FULL0))!.scores[1]).toBe(0); // stored late: not read yet
    expect(panel(KEY, at(FULL0 + 2))!.scores[1]).toBe(0);
    expect(panel(KEY, at(FULL0 + 3))!.scores[1]).toBe(0.25);
    const i = 5;
    const r = CODES.map((_, k) => open(k, i + 21) / open(k, i + 1) - 1);
    const sorted = [...r].sort((a, b) => a - b);
    const median = (sorted[1]! + sorted[2]!) / 2;
    panel(KEY, at(i))!.outcomes.forEach((o, k) => expect(o).toBeCloseTo(r[k]! - median, 5));
    expect(panel("A-D3-05", at(i))).toBeNull(); // no compute: absent
    expect(panel(KEY, "2001-01-01")).toBeNull();
    // the last sessions have no 20-session outcome yet
    const last = await annPanelLoader(db, "AU", SESSIONS.slice(-3), [KEY], PS);
    expect(last(KEY, SESSIONS[SESSIONS.length - 1]!)).toBeNull();
  });

  it("takes the stored values from the first stored night and names a missed night", async () => {
    const db = await planted();
    const lock = FULL0 + 4;
    await db.batch(
      [
        {
          sql: "INSERT INTO ann_value_daily VALUES ('AU', ?, ?, ?)",
          args: [
            at(lock),
            ANN_LIST_CODE,
            JSON.stringify({ v: 1, codes: CODES, base: { [KEY]: 0 } }),
          ],
        },
        {
          sql: "INSERT INTO ann_value_daily VALUES ('AU', ?, 'ZCC', ?)",
          args: [at(lock), JSON.stringify({ [KEY]: 7 })],
        },
      ],
      "write",
    );
    const wanted = [at(lock - 1), at(lock), at(lock + 1)];
    const panel = await annPanelLoader(db, "AU", wanted, [KEY, "tone"], PS);
    expect([...panel.recomputed]).toEqual([at(lock - 1), at(lock + 1)]);
    expect(panel(KEY, at(lock))!.scores).toEqual([0, 0, 7, 0]);
    expect(panel("tone", at(lock))).toBeNull(); // no label stored: nothing to read
  });
});

describe("the panel source: stored events, duplicates and labels", () => {
  it("uses the app's own event row, drops a repost and reads the labels of the session", async () => {
    const db = await planted();
    const i = FULL0 + 8;
    const d = at(i);
    const ann = (id: string, code: string, title: string, published = `${d}T01:00:00Z`) =>
      db.execute({
        sql: `INSERT INTO announcement_archive (market, code, source, ann_id, published_at, known_at, session_d, timing, type, price_sensitive, title)
              VALUES ('AU', ?, 'asx_announcements', ?, ?, ?, ?, 'intraday', NULL, 1, ?)`,
        args: [code, id, published, `${d}T02:00:00Z`, d, title],
      });
    await ann("held", "ZAA", "Trading update for the half");
    await ann("repost", "ZBB", "Quarterly activities report");
    await ann("repost-2", "ZBB", "Quarterly activities report", `${d}T01:30:00Z`);
    await ann("undated", "ZDD", "Company update", "not-a-time");
    // the app's event row for the first item: polarity +1, where the title alone would read 0
    await db.execute({
      sql: `INSERT INTO event (market, source, ann_id, code, published_at, timed, day0_d, group_key, category,
              price_sensitive, polarity, rule_version)
            VALUES ('AU', 'asx_announcements', 'held', 'ZAA', ?, 1, ?, ?, 'guidance_up', 1, 1, 'r1')`,
      args: [`${d}T01:00:00Z`, d, `ZAA:${d}`],
    });
    await db.execute(
      "INSERT INTO label_validation VALUES ('v1', 'AU', 'golden', '{}', '2027-01-01T00:00:00Z')",
    );
    const label = (id: string, value: string, produced: string) =>
      db.execute({
        sql: `INSERT INTO text_label (market, announcement_id, label_kind, model_id, produced_at, value, manifest_id, validation_id)
              VALUES ('AU', ?, 'tone', 'openai/gpt-oss-120b', ?, ?, 'm1', 'v1')`,
        args: [`asx_announcements|${id}`, produced, value],
      });
    await label("held", "negative", "2027-01-01T00:00:00Z");
    await label("held", "positive", "2027-01-02T00:00:00Z");
    await label("repost", "negative", "2027-01-02T00:00:00Z");
    await label("repost-2", "unreadable", "2027-01-02T00:00:00Z");

    const panel = await annPanelLoader(
      db,
      "AU",
      [at(i - 1), d, at(i + 1)],
      ["A-D3-01", "A-D3-06", "tone"],
      PS,
    );
    expect(panel("A-D3-01", d)!.scores[0]).toBe(1); // the stored event row's polarity
    expect(panel("A-D3-06", d)!.scores[1]).toBe(2); // the planted day and this day: the repost adds none
    expect(panel("tone", d)!.scores).toEqual([1, -1]); // newest label per announcement; codes without one left out
    expect(panel("tone", at(i + 1))).toBeNull();
  });

  it("takes the middle code of an odd U1 set and nothing without one", () => {
    const t = T - 40;
    const odd = annOutcomes(view, t, view.codes(t));
    expect(odd.size).toBe(view.codes(t).length);
    expect([...odd.values()].some((v) => v === 0)).toBe(view.codes(t).length % 2 === 1);
    expect(annOutcomes(view, t, []).size).toBe(0);
    expect(annOutcomes(view, T - 5, view.codes(T)).size).toBe(0);
  });
});

describe("who may read the store (design section 5, row 6)", () => {
  const files = (readdirSync(join(ROOT, "src"), { recursive: true }) as string[])
    .map((f) => `src/${f.replace(/\\/g, "/")}`)
    .filter((f) => /\.tsx?$/.test(f));
  const holding = (re: RegExp) => files.filter((f) => re.test(lf(f))).sort();

  it("only the CXA-004 look reads the values, and only the Cortex stage writes them", () => {
    expect(holding(/annValues\/panel"/)).toEqual(["src/lib/research/steps/annCalibration.ts"]);
    expect(holding(/annValues\/store"/)).toEqual(["src/lib/cortex/stage.ts"]);
    expect(holding(/FROM ann_value_daily|INTO ann_value_daily/)).toEqual([
      "src/lib/research/annValues/store.ts",
    ]);
  });
});

describe("CXA-004b", () => {
  const PATH = "docs/research/prereg/CXA-004b.json";

  it("names the sha256 of its source files and leaves the frozen files byte-identical", () => {
    const plan = JSON.parse(lf(PATH)) as { source_sha256: Record<string, string> };
    for (const [file, hash] of Object.entries(plan.source_sha256))
      expect(sha(file), file).toBe(hash);
    expect(Object.keys(plan.source_sha256)).toContain("src/lib/research/lineages/annAngles.ts");
    expect(sha(ANN_PLAN_PATH)).toBe(
      "35345a7f8a2ba94e8a3f1259451b35faad80993f8cb4a3d91e79e2258878ff7f",
    );
    expect(sha("docs/research/prereg/CXA-004a.json")).toBe(
      "0463d0ec3cc0df7e7881834704886a4514b6119c306f2773c6e82183cd0bd5f3",
    );
  });
});
