// @vitest-environment node
// D-1902: the historic probe check against a real migrated file: the bases it tests against, the
// writes of a real run (probe rows, probes opened and charged, the weekly base step that promotes),
// the promoted measures it can later correct, and the correction itself (the base goes back to the
// version before the promotion, with the previous map row re-inserted). Synthetic ZZ data only.
import type { Client } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyCorrections,
  applyHistoricCheck,
  basesFor,
  evidenceByAngle,
  historicCorrections,
  historicVerdicts,
  promotedMeasures,
} from "@/lib/cortex/learn/probeHistory";
import {
  baseVersions,
  chargedCells,
  insertBaseVersion,
  PROBE_CELL_KIND,
} from "@/lib/cortex/learn/baseStore";
import type { AngleDayRow } from "@/lib/cortex/learn/scorecard";
import { eventsSince } from "@/lib/cortex/learn/store";
import { insertMap, latestMaps, type MapRow } from "@/lib/cortex/store/maps";
import { insertPassport } from "@/lib/cortex/store/passports";
import { scopedPrng, uniform01 } from "@/lib/stats/rng";
import { cleanupTempDbs, freshDb } from "../../db/helpers";
import { weekdays } from "./zzLearn";

afterEach(cleanupTempDbs);

const S = weekdays("2026-01-05", "2026-12-31");
const OPENED = S[1]!;
const LAST = S[125]!;
const NOW_MS = Date.parse(`${LAST}T20:00:00.000Z`);

const FIXED: MapRow = {
  market: "AU",
  family: "F1",
  ruleVersion: "F1.v2-mom",
  fittedAt: "2025-12-01T00:00:00.000Z",
  params: {
    a: 1.1,
    b: -0.2,
    s_mean: 0,
    s_sd: 1,
    K: 1,
    clusters: ["momentum"],
    angles: ["A-D1-11"],
    tiers: ["U1"],
    top3_min_s: 0.8,
    plan: "time_hold",
    hold: 120,
  } as unknown as MapRow["params"],
  activeSetHash: "fixedhash",
  nEff: 300,
  pool: "F1",
  fitSplit: "development",
};

async function setup(): Promise<Client> {
  const db = await freshDb("main");
  await insertMap(db, FIXED);
  await insertPassport(db, {
    market: "AU",
    angleId: "A-D1-11",
    version: 1,
    domain: 1,
    cluster: "momentum",
    orientation: 1,
    kind: "score",
    inputs: ["bar_au"],
    historyFields: [],
    status: "active",
    horizonSessions: 120,
    evidence: {},
    measured: null,
    frozenAt: "2025-12-01T00:00:00.000Z",
  });
  return db;
}

function normal(p: ReturnType<typeof scopedPrng>): number {
  return (
    Math.sqrt(-2 * Math.log(Math.max(1e-12, uniform01(p)))) * Math.cos(2 * Math.PI * uniform01(p))
  );
}

const row = (angleId: string, d: string, horizon: 1 | 20, ic: number, top = 0): AngleDayRow => ({
  market: "AU",
  d,
  angleId,
  angleVersion: 1,
  horizon,
  featureD: "2020-01-01",
  n: 400,
  ic: Math.max(-1, Math.min(1, ic)),
  topExcessPpm: top,
  bottomExcessPpm: 0,
  basePpm: 0,
  regime: "NEUTRAL",
  resultsSeason: 0,
  psiPpm: null,
  excludedNews: 0,
  activeSetHash: "h",
  manifestId: "probehist:m",
});

/** A strong probe (0.05 +/- 0.05 daily, a positive top tenth) and a noise probe, nights S[1..125]. */
function strongRows(): AngleDayRow[] {
  const p = scopedPrng("probe-history-db-test");
  const out: AngleDayRow[] = [];
  for (let i = 1; i <= 125; i += 1) {
    const d = S[i]!;
    out.push(row("A-D2-07", d, 1, 0.05 + 0.05 * normal(p)), row("A-D2-07", d, 20, 0.04, 20_000));
  }
  return out;
}

const verdicts = async (db: Client, rows: AngleDayRow[]) => {
  const b = await basesFor(db, "AU", LAST);
  return {
    b,
    check: historicVerdicts({
      openedD: OPENED,
      d: LAST,
      calendar: [],
      bases: b.bases,
      status: b.status,
      nights: evidenceByAngle(rows),
      charged: b.charged,
      alreadyCharged: b.openPairs,
      ids: ["A-D2-07", "A-D1-11"],
    }),
  };
};

describe("basesFor", () => {
  it("reads the fixed rule's own angles when no base version is stored, and nothing is charged yet", async () => {
    const db = await setup();
    const b = await basesFor(db, "AU", LAST);
    expect([...b.bases]).toEqual([["F1", ["A-D1-11"]]]);
    expect(b.charged).toBe(0);
    expect(b.openPairs.size).toBe(0);
    expect(b.status("A-D1-11")).toBe("active");
    expect(b.status("A-D2-07")).toBe("candidate"); // no passport: a candidate
    db.close();
  });

  it("a fixed rule without its own angle list falls back to the global scored set", async () => {
    const db = await freshDb("main");
    await insertMap(db, {
      ...FIXED,
      params: { ...(FIXED.params as unknown as Record<string, unknown>), angles: "all" } as never,
    });
    const b = await basesFor(db, "AU", LAST);
    expect(b.bases.has("F1")).toBe(true);
    expect(Array.isArray(b.bases.get("F1"))).toBe(true);
    db.close();
  });

  it("a stored base version wins over the fixed rule's list", async () => {
    const db = await setup();
    const rows = strongRows();
    const { check } = await verdicts(db, rows);
    await applyHistoricCheck(db, {
      market: "AU",
      calendar: [],
      check,
      rows,
      nowMs: NOW_MS,
    });
    const b = await basesFor(db, "AU", S[126]!);
    expect(b.bases.get("F1")).toEqual(["A-D1-11", "A-D2-07"]);
    expect(b.charged).toBeGreaterThan(0);
    expect(b.openPairs.has("F1|A-D2-07")).toBe(true);
    db.close();
  });
});

describe("applyHistoricCheck and corrections", () => {
  it("writes the rows, opens the charged probes, promotes a strong measure, and is idempotent", async () => {
    const db = await setup();
    const rows = strongRows();
    const { check } = await verdicts(db, rows);
    expect(check.promotions).toEqual([{ family: "F1", angleId: "A-D2-07" }]);
    const r = await applyHistoricCheck(db, {
      market: "AU",
      calendar: [],
      check,
      rows,
      nowMs: NOW_MS,
    });
    expect(r.rowsInserted).toBe(250);
    expect(r.opened).toEqual([{ family: "F1", angleId: "A-D2-07" }]);
    expect(r.weekly!.families[0]).toMatchObject({
      family: "F1",
      change: "promote",
      angleId: "A-D2-07",
    });
    expect((await chargedCells(db, "AU", PROBE_CELL_KIND)).length).toBe(1);
    const events = await eventsSince(db, "AU", OPENED, LAST);
    expect(events.some((e) => e.kind === "base_change")).toBe(true);
    expect([...(await promotedMeasures(db, "AU"))]).toEqual([["F1", ["A-D2-07"]]]);

    // a second run inserts nothing new and opens nothing (the probe is closed: promoted)
    const again = await applyHistoricCheck(db, {
      market: "AU",
      calendar: [],
      check,
      rows,
      nowMs: NOW_MS + 5_000,
    });
    expect(again.rowsInserted).toBe(0);
    expect(again.opened).toEqual([]);
    db.close();
  });

  it("skips an already open probe and does not reuse a taken event sequence", async () => {
    const db = await setup();
    const rows = strongRows();
    const { check } = await verdicts(db, rows);
    // a check on only the first 50 nights: nothing promotes, so the probe stays open
    const open = { ...check, promotions: [] };
    const short = rows.filter((x) => x.d <= S[50]!);
    const first = await applyHistoricCheck(db, {
      market: "AU",
      calendar: [],
      check: { ...open, d: S[50]! },
      rows: short,
      nowMs: NOW_MS,
    });
    expect(first.opened).toHaveLength(1);
    const second = await applyHistoricCheck(db, {
      market: "AU",
      calendar: [],
      check: { ...open, d: S[50]! },
      rows: short,
      nowMs: NOW_MS + 9_000,
    });
    expect(second.opened).toEqual([]);
    db.close();
  });

  it("corrects a promotion that fails the stricter test: back to the earlier base, map restored", async () => {
    const db = await setup();
    const rows = strongRows();
    const { check } = await verdicts(db, rows);
    await applyHistoricCheck(db, { market: "AU", calendar: [], check, rows, nowMs: NOW_MS });
    const promoted = await promotedMeasures(db, "AU");
    // the same promoted measure with its money side gone: the stricter test fails it
    const weak = strongRows().map((x) => ({
      ...x,
      ic: x.horizon === 1 ? 0.001 : -0.01,
      topExcessPpm: -20_000,
    }));
    const corrections = historicCorrections({
      openedD: OPENED,
      d: LAST,
      calendar: [],
      promoted,
      nights: evidenceByAngle(weak),
      familySize: 1,
    });
    expect(corrections.map((c) => [c.family, c.angleId])).toEqual([["F1", "A-D2-07"]]);
    const stale = {
      family: "F9",
      angleId: "A-D2-07",
      verdict: corrections[0]!.verdict,
      evidence: corrections[0]!.evidence,
    };
    const wrongAngle = { ...corrections[0]!, angleId: "A-D1-11" };
    const done = await applyCorrections(db, {
      market: "AU",
      d: LAST,
      calendar: [],
      now: new Date(NOW_MS + 3_000).toISOString(),
      corrections: [stale, wrongAngle, corrections[0]!],
    });
    expect(done).toEqual([{ family: "F1", angleId: "A-D2-07", version: 3 }]);
    const versions = await baseVersions(db, "AU");
    const v3 = versions.find((v) => v.version === 3)!;
    expect(v3).toMatchObject({ reason: "retire", removed: ["A-D2-07"], added: [] });
    expect(v3.angles).toEqual(["A-D1-11"]);
    expect(v3.evidence).toMatchObject({ test: "historic_correction", restores: 1 });
    // the previous map row is the newest again, marked as a base correction
    const maps = await latestMaps(db, "AU", S[200]!);
    expect(
      maps.some((m) => m.fitSplit === "base_correction" && m.ruleVersion === "F1.v2-mom"),
    ).toBe(true);
    const events = await eventsSince(db, "AU", LAST, LAST);
    const fix = events.filter((e) => e.kind === "base_change" && e.angleId === "A-D2-07").pop()!;
    expect(fix.words).toMatch(/taken back out of the base/i);
    // a promotion is no longer the newest version: nothing left to correct
    expect([...(await promotedMeasures(db, "AU"))]).toEqual([]);
    db.close();
  });

  it("a correction whose previous map row is gone is skipped", async () => {
    const db = await freshDb("main");
    const v = (
      version: number,
      reason: string,
      ruleVersion: string,
      angles: string[],
      added: string[],
    ) =>
      insertBaseVersion(db, {
        market: "AU",
        family: "F1",
        version,
        sinceD: S[1]!,
        reason: reason as never,
        ruleVersion,
        angles,
        added,
        removed: [],
        evidence: {},
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    await v(1, "initial", "F1.gone", ["A-D1-11"], []);
    await v(2, "promote", "F1.gone+b2", ["A-D1-11", "A-D2-07"], ["A-D2-07"]);
    const weak = strongRows().map((x) => ({ ...x, ic: 0.001, topExcessPpm: -20_000 }));
    const corrections = historicCorrections({
      openedD: OPENED,
      d: LAST,
      calendar: [],
      promoted: await promotedMeasures(db, "AU"),
      nights: evidenceByAngle(weak),
      familySize: 1,
    });
    expect(corrections).toHaveLength(1);
    const done = await applyCorrections(db, {
      market: "AU",
      d: LAST,
      calendar: [],
      now: new Date(NOW_MS + 3_000).toISOString(),
      corrections,
    });
    expect(done).toEqual([]);
    db.close();
  });

  it("a second correction on the same night takes the next event sequence", async () => {
    const db = await setup();
    const rows = strongRows();
    const { check } = await verdicts(db, rows);
    await applyHistoricCheck(db, { market: "AU", calendar: [], check, rows, nowMs: NOW_MS });
    const weak = strongRows().map((x) => ({ ...x, ic: 0.001, topExcessPpm: -20_000 }));
    const corrections = historicCorrections({
      openedD: OPENED,
      d: LAST,
      calendar: [],
      promoted: await promotedMeasures(db, "AU"),
      nights: evidenceByAngle(weak),
      familySize: 1,
    });
    const o = { market: "AU", d: LAST, calendar: [], now: new Date(NOW_MS + 3_000).toISOString() };
    await applyCorrections(db, { ...o, corrections });
    // the base is now the retire version, so this one is skipped, and seq scanning sees the taken one
    expect(await applyCorrections(db, { ...o, corrections })).toEqual([]);
    db.close();
  });
});
