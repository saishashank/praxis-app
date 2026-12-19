// @vitest-environment node
// CXA-004a (D-1911): the coverage rule of the announcement counter. The amendment file is pinned by its sha256; with no
// back-fill marker the counter is CXA-004's (forward only); with one, sessions before 25 Nov 2026 count from coveredFrom
// and only through price-sensitive items; the meter recounts once when the marker appears; a ps_only session in the
// holdout makes the look INCONCLUSIVE and leaves it unspent. Synthetic ZZ data only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FULL_COVERAGE_FROM,
  OVERLAP_DEN,
  OVERLAP_NUM,
  PS_BACKFILL_JOB,
} from "@/lib/data/psBackfill";
import { recordPsBackfill } from "@/lib/data/psBackfill";
import {
  ANN_AMENDMENT_PATH,
  ANN_AMENDMENT_SHA256,
  countedSessions,
  dayBefore,
  loadCoverage,
} from "@/lib/research/annCoverage";
import {
  ANN_HOLDOUT_NOT_FULL,
  ANN_PLAN_PATH,
  ANN_SESSION_FLOOR,
  annFamilyLook,
  developmentCount,
  type PanelReader,
} from "@/lib/research/lineages/annAngles";
import { sha256Hex } from "@/lib/research/registry";
import { runAnnCalibration } from "@/lib/research/steps/annCalibration";
import { allowMarket, cleanupTempDbs, freshDb } from "../db/helpers";

afterEach(cleanupTempDbs);

const ROOT = join(__dirname, "../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8").replace(/\r\n/g, "\n");
const planText = read(ANN_PLAN_PATH);
const amendText = read(ANN_AMENDMENT_PATH);
const io = {
  read: (p: string) =>
    p === ANN_PLAN_PATH ? planText : p === ANN_AMENDMENT_PATH ? amendText : null,
};
const ioNoAmend = { read: (p: string) => (p === ANN_PLAN_PATH ? planText : null) };

/** Weekdays from `from` (inclusive), `count` of them, as dates (no holidays). */
function weekdays(from: string, count: number): string[] {
  const out: string[] = [];
  const day = new Date(`${from}T00:00:00Z`);
  while (out.length < count) {
    const w = day.getUTCDay();
    if (w !== 0 && w !== 6) out.push(day.toISOString().slice(0, 10));
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return out;
}

/** One archive row per session: price sensitive or not. */
async function plant(db: Client, days: readonly string[], ps: (d: string) => boolean | "both") {
  const rows = days.flatMap((d) => {
    const kinds: number[] = ps(d) === "both" ? [1, 0] : [ps(d) === true ? 1 : 0];
    return kinds.map((k) => ({
      sql: `INSERT INTO announcement_archive (market, code, source, ann_id, published_at, known_at, session_d, timing, type, price_sensitive, title)
            VALUES ('ZZ', 'ZA', 'test', ?, ?, ?, ?, 'intraday', NULL, ?, 'x')`,
      args: [`ZZ-${d}-${k}`, `${d}T01:00:00Z`, `${d}T02:00:00Z`, d, k],
    }));
  });
  for (let i = 0; i < rows.length; i += 500) await db.batch(rows.slice(i, i + 500), "write");
}
const marker = (db: Client, coveredFrom: string, now: string) =>
  recordPsBackfill(db, {
    coveredFrom,
    contiguous: true,
    overlap: { matched: 20, n: 20 },
    items: 100,
    stop: "cap",
    now,
    market: "ZZ",
  });
const count = async (db: Client, sql: string): Promise<number> =>
  Number((await db.execute(sql)).rows[0]!.n);
const at = (d: string) => ({ market: "ZZ", d, now: `${d}T12:00:00Z` });

describe("the amendment file", () => {
  it("is pinned by its sha256 and agrees with the code constants", () => {
    expect(sha256Hex(amendText)).toBe(ANN_AMENDMENT_SHA256);
    expect(ANN_AMENDMENT_SHA256).toBe(
      "0463d0ec3cc0df7e7881834704886a4514b6119c306f2773c6e82183cd0bd5f3",
    );
    const a = JSON.parse(amendText) as Record<string, unknown> & {
      audit_gates: { overlap_share: number };
      unchanged_from_cxa_004: { floor_sessions: number; development_share: number };
    };
    expect(a.item).toBe("CXA-004a");
    expect(a.amends).toBe("CXA-004");
    expect(a.decision).toBe("D-1911");
    expect(a.full_coverage_from).toBe(FULL_COVERAGE_FROM);
    expect(a.marker_job).toBe(PS_BACKFILL_JOB);
    expect(a.audit_gates.overlap_share).toBe(OVERLAP_NUM / OVERLAP_DEN);
    expect(a.unchanged_from_cxa_004.floor_sessions).toBe(ANN_SESSION_FLOOR);
    expect(a.unchanged_from_cxa_004.development_share).toBe(0.7);
  });

  it("CXA-004 itself is unchanged", () => {
    expect(JSON.parse(planText).floor_sessions).toBe(252);
  });
});

describe("the counter with and without a back-fill marker", () => {
  // 40 weekdays from 2026-09-14 up to and including 2026-11-06 are before the full period... use a simple fixture:
  const psDays = weekdays("2026-09-01", 60); // 1 Sep to 23 Nov
  const fullDays = weekdays(FULL_COVERAGE_FROM, 10);
  const everyOther = (d: string) => (psDays.indexOf(d) % 2 === 0 ? "both" : false);
  const fixture = async () => {
    const db = await freshDb("main");
    await allowMarket(db, "ZZ");
    await plant(db, psDays, everyOther); // even index: a PS item and a plain one; odd: a plain item only
    await plant(db, fullDays, () => false); // forward sessions: plain items only
    return db;
  };

  it("no marker: every session with a timed item counts, as in CXA-004", async () => {
    const db = await fixture();
    const out = await runAnnCalibration(db, at("2026-12-09"), { io });
    expect(out.n).toBe(60 + 10);
    expect((await countedSessions(db, "ZZ", "", "2026-12-09", null)).psOnly.size).toBe(0);
  });

  it("a marker with coveredFrom: earlier sessions count only through price-sensitive items, from coveredFrom", async () => {
    const db = await fixture();
    await marker(db, "2026-09-08", "2026-12-08T00:00:00Z");
    const cov = await loadCoverage(db, "ZZ", io);
    expect(cov).toEqual({
      coveredFrom: "2026-09-08",
      fullFrom: FULL_COVERAGE_FROM,
      markerAt: "2026-12-08T00:00:00Z",
    });
    const c = await countedSessions(db, "ZZ", "", "2026-12-09", cov);
    const expectedPs = psDays.filter((d, i) => d >= "2026-09-08" && i % 2 === 0);
    expect([...c.psOnly]).toEqual(expectedPs);
    expect(c.sessions).toEqual([...expectedPs, ...fullDays]);
    // a session on 2026-09-01..07 with a PS item (index 0, 2, 4 ...) is before coveredFrom: not counted
    expect(c.sessions).not.toContain("2026-09-01");
    // an odd (plain only) session in the ps range is not counted
    expect(c.sessions).not.toContain(psDays[1]);
    // the incremental seek starts after a given date
    const later = await countedSessions(db, "ZZ", expectedPs[3]!, "2026-12-09", cov);
    expect(later.sessions).toEqual([...expectedPs.slice(4), ...fullDays]);
  });

  it("the amendment file missing or changed: the marker is ignored and the count is forward only", async () => {
    const db = await fixture();
    await marker(db, "2026-09-08", "2026-12-08T00:00:00Z");
    expect(await loadCoverage(db, "ZZ", ioNoAmend)).toBeNull();
    expect(
      await loadCoverage(db, "ZZ", {
        read: (p) => (p === ANN_AMENDMENT_PATH ? `${amendText} ` : null),
      }),
    ).toBeNull();
    const out = await runAnnCalibration(db, at("2026-12-09"), { io: ioNoAmend });
    expect(out.n).toBe(70);
  });

  it("a marker with a coveredFrom inside the full period changes nothing", async () => {
    const db = await fixture();
    await marker(db, "2026-12-01", "2026-12-08T00:00:00Z");
    expect(await loadCoverage(db, "ZZ", io)).toBeNull();
  });

  it("the meter recounts once when the marker appears, then goes on incrementally", async () => {
    const db = await fixture();
    // night 1: no marker yet; the plain count
    expect((await runAnnCalibration(db, at("2026-12-08"), { io })).n).toBe(70);
    // the back-fill marker is stored after that row
    await marker(db, "2026-09-08", "2026-12-08T13:00:00Z");
    const expectedPs = psDays.filter((d, i) => d >= "2026-09-08" && i % 2 === 0).length;
    // night 2: the one recount from the beginning under the coverage rule
    const n2 = (await runAnnCalibration(db, at("2026-12-09"), { io })).n;
    expect(n2).toBe(expectedPs + 10);
    // a session is added; night 3 counts only after the last row (no second recount)
    await plant(db, ["2026-12-10"], () => false);
    const spy = vi.spyOn(db, "execute");
    const n3 = (await runAnnCalibration(db, at("2026-12-10"), { io })).n;
    expect(n3).toBe(n2 + 1);
    const hopSql = spy.mock.calls
      .map((c) => (typeof c[0] === "string" ? c[0] : (c[0] as { sql: string }).sql))
      .filter((s) => s.includes("FROM announcement_archive"));
    expect(hopSql.length).toBeLessThan(8); // a few keyed hops, not a walk of ~35 sessions
    spy.mockRestore();
  });

  it("dayBefore", () => {
    expect(dayBefore("2026-03-01")).toBe("2026-02-28");
  });
});

describe("the holdout must be full coverage", () => {
  const readerSpy = vi.fn();
  const reader: PanelReader = () => {
    readerSpy();
    return null;
  };

  it("the pure engine: a ps_only session in the holdout is INCONCLUSIVE and reads nothing; in development it is fine", () => {
    const sessions = weekdays("2026-01-05", 252);
    const hold0 = developmentCount(252);
    readerSpy.mockClear();
    const bad = annFamilyLook(sessions, ["A-D3-01"], reader, {
      psOnly: new Set([sessions[hold0]!]),
    });
    expect(bad).toMatchObject({
      status: "holdout_not_full",
      psOnlyInHoldout: 1,
      reason: ANN_HOLDOUT_NOT_FULL,
    });
    expect(readerSpy).not.toHaveBeenCalled();
    const ok = annFamilyLook(sessions, ["A-D3-01"], reader, {
      replicates: 50,
      psOnly: new Set(sessions.slice(0, hold0)),
    });
    expect(ok.status).toBe("looked");
    if (ok.status === "looked") expect(ok.psOnlySessions).toBe(hold0);
    const none = annFamilyLook(sessions, ["A-D3-01"], reader, { replicates: 50 });
    if (none.status === "looked") expect(none.psOnlySessions).toBe(0);
  });

  it("on a database: INCONCLUSIVE and unspent while a ps_only session is in the holdout; looked once it is full", async () => {
    // 220 ps_only sessions and 40 forward ones: 260 sessions, development 182, holdout 78 = 38 ps_only + 40 full
    const db = await freshDb("main");
    await allowMarket(db, "ZZ");
    const ps2 = weekdays("2026-01-05", 220); // 220 ps_only sessions, to 2026-11-06
    const fwd2 = weekdays(FULL_COVERAGE_FROM, 40); // 260 sessions: development 182, holdout 78 includes ps_only
    await plant(db, ps2, () => true);
    await plant(db, fwd2, () => false);
    await marker(db, "2026-01-05", "2026-12-01T00:00:00Z");
    const panel2 = vi.fn(async () => reader);
    const cov = () => ({ labelled: 0, items: 100 });
    const out2 = await runAnnCalibration(db, at(fwd2[39]!), {
      io,
      panel: panel2,
      labelCoverage: async () => cov(),
    });
    expect(out2).toMatchObject({ n: 260, status: "met", looked: 0, holdoutNotFull: true });
    expect(panel2).not.toHaveBeenCalled(); // no panel source is asked: nothing is read
    expect(await count(db, "SELECT COUNT(*) n FROM holdout_look")).toBe(0);
    expect(await count(db, "SELECT COUNT(*) n FROM research_result")).toBe(0);
    expect(await count(db, "SELECT COUNT(*) n FROM holdout_look_refusal")).toBe(0);
    // more forward sessions: the holdout (the last 30 %) becomes all full, and the one look is taken
    const more = weekdays(dayBefore(FULL_COVERAGE_FROM), 400)
      .filter((d) => d > fwd2[39]!)
      .slice(0, 60);
    await plant(db, more, () => false); // 320 sessions: development 224, holdout 96 (all forward)
    const out3 = await runAnnCalibration(db, at(more[59]!), {
      io,
      panel: panel2,
      labelCoverage: async () => cov(),
    });
    expect(out3).toMatchObject({ n: 320, status: "looked", looked: 22 });
    expect(out3.holdoutNotFull).toBeUndefined();
    expect(panel2).toHaveBeenCalledTimes(1);
    const args = panel2.mock.calls[0] as unknown as [
      Client,
      string,
      string[],
      string[],
      Set<string>,
    ];
    expect(args[4].size).toBe(220); // the loader is told which sessions are price-sensitive-only
    expect(args[2]).toHaveLength(320);
    const stats = String(
      (await db.execute("SELECT stats_json FROM research_result LIMIT 1")).rows[0]!.stats_json,
    );
    expect(JSON.parse(stats).psOnlySessions).toBe(220);
  });
});
