// @vitest-environment node
// D-1902 / D-1905: the PROBE warm start (src/lib/cortex/learn/warmStart.ts `probeIds`): the replay's
// values of the named measures fill a stored night in memory only (a stored number wins, a stored null
// does not), every night is scored, the rows come back under the plain angle id marked `probehist:`,
// a dry run writes nothing and a real run writes the rows and no feature night or event.
// Synthetic ZZ data only.
import type { Client, InStatement } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import type { FeatureNight } from "@/lib/cortex/learn/scorecard";
import {
  hasProbeValues,
  planWarmStart,
  PROBE_HISTORY_PREFIX,
  warmStart,
  withTrialValues,
  type FeatureNightSource,
} from "@/lib/cortex/learn/warmStart";
import { cleanupTempDbs, freshDb } from "../db/helpers";
import { rankVal, weekdays } from "./learn/zzLearn";

afterEach(cleanupTempDbs);

const M = "AU";
const NOW = "2026-06-13T09:30:00.000Z";
const N_CODES = 40;
const SESSIONS = weekdays("2026-02-23", "2026-06-12");
const code = (k: number): string => `ZZ${String(k).padStart(3, "0")}`;
const noise = (k: number, i: number): number =>
  (((k * 7919 + i * 104729) % 2001) / 1000 - 1) * 0.01;

const night = (d: string): FeatureNight => {
  const i = SESSIONS.indexOf(d);
  const raw = Array.from({ length: N_CODES }, (_, j) => ({
    k: j + 1,
    s: j + 1 + 600 * noise(j + 1, i),
  }));
  const pos = new Map([...raw].sort((a, b) => a.s - b.s).map((x, p) => [x.k, p + 1]));
  return {
    d,
    rows: raw.map((x) => ({
      code: code(x.k),
      features: { "A-D1-02": rankVal(pos.get(x.k)!, N_CODES), "A-D2-01": 0.5 },
      activeSetHash: "zzhash",
      manifestId: "zzmanifest",
    })),
  };
};

async function seed(db: Client, stored: Record<string, string> = {}): Promise<void> {
  const stmts: InStatement[] = [];
  for (let k = 1; k <= N_CODES; k += 1) {
    stmts.push({
      sql: `INSERT INTO universe_snapshot (market, d, code, status, tier, halted) VALUES ('AU', ?, ?, 'active', 'U1', 0)`,
      args: [SESSIONS[0]!, code(k)],
    });
    let prev = 10;
    SESSIONS.forEach((d, i) => {
      const c = Number((prev * (1 + 0.0004 * k + noise(k, i))).toFixed(6));
      stmts.push({
        sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
              VALUES ('AU', ?, ?, ?, ?, ?, ?, 1000, 'zz', 't', 't')`,
        args: [code(k), d, prev, Math.max(prev, c) * 1.01, Math.min(prev, c) * 0.99, c],
      });
      prev = c;
      if (stored[d] !== undefined) {
        stmts.push({
          sql: `INSERT INTO cortex_feature_daily (market, d, code, features_json, flags_json, active_set_hash, manifest_id)
                VALUES ('AU', ?, ?, ?, '{}', 'livehash', 'livemanifest')`,
          args: [d, code(k), stored[d]!],
        });
      }
    });
  }
  stmts.push({
    sql: `INSERT INTO regime_daily (market, d, version, close_micro, raw_state, state, exit_streak)
          VALUES ('AU', '2026-02-20', 1, 1, 'NEUTRAL', 'NEUTRAL', 0)`,
    args: [],
  });
  for (let i = 0; i < stmts.length; i += 500) await db.batch(stmts.slice(i, i + 500), "write");
}

const count = async (db: Client, table: string): Promise<number> =>
  Number((await db.execute(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0]!.n);

describe("pure helpers", () => {
  const row = (features: Record<string, unknown>, c = "ZZ001") => ({
    code: c,
    features: features as never,
    activeSetHash: "h",
    manifestId: "m",
  });

  it("hasProbeValues: every probe angle needs a non-null value, plain or trial", () => {
    const ids = new Set(["A-D1-02", "A-D2-01"]);
    expect(hasProbeValues({ d: "x", rows: [row({ "A-D1-02": 1, "trial:A-D2-01": 2 })] }, ids)).toBe(
      true,
    );
    expect(hasProbeValues({ d: "x", rows: [row({ "A-D1-02": 1, "A-D2-01": null })] }, ids)).toBe(
      false,
    );
    expect(
      hasProbeValues({ d: "x", rows: [row({ "A-D1-02": 1 }), row({ "A-D2-01": 3 })] }, ids),
    ).toBe(true);
    expect(hasProbeValues({ d: "x", rows: [] }, ids)).toBe(false);
  });

  it("withTrialValues: a stored number wins, a stored null or a missing key is filled, a null is not", () => {
    const stored: FeatureNight = {
      d: "x",
      rows: [row({ "A-D1-02": 1, "A-D2-01": null }), row({}, "ZZ002"), row({}, "ZZ003")],
    };
    const computed: FeatureNight = {
      d: "x",
      rows: [
        row({ "A-D1-02": 9, "A-D2-01": 5, "A-D9-09": 1 }),
        row({ "A-D1-02": 7, "A-D2-01": null }, "ZZ002"),
      ],
    };
    const out = withTrialValues(
      stored,
      computed,
      (k) => k.startsWith("A-D1") || k.startsWith("A-D2"),
    );
    expect(out.rows[0]!.features).toEqual({ "A-D1-02": 1, "A-D2-01": 5 });
    expect(out.rows[1]!.features).toEqual({ "A-D1-02": 7 }); // the null is not added
    expect(out.rows[2]!.features).toEqual({}); // no computed row for the code: untouched
  });
});

describe("probe warm start", () => {
  const source: FeatureNightSource = async (d) => night(d);

  it("plans every night with every feature night it needs, and nothing for an empty database", async () => {
    const db = await freshDb("main");
    await seed(db);
    const plan = await planWarmStart(db, {
      market: M,
      calendar: [],
      sessions: 3,
      probeIds: ["A-D1-02"],
    });
    expect(plan.nights).toEqual(SESSIONS.slice(-4, -1));
    expect(plan.skippedExisting).toBe(0);
    expect(plan.missingFeatureNights.length).toBeGreaterThanOrEqual(4);
    const empty = await freshDb("main");
    expect(
      await planWarmStart(empty, { market: M, calendar: [], sessions: 3, probeIds: ["A-D1-02"] }),
    ).toEqual({ nights: [], skippedExisting: 0, missingFeatureNights: [] });
  });

  it("a dry run scores every night from the replay's values, writes nothing, and logs where values came from", async () => {
    const db = await freshDb("main");
    await seed(db);
    const r = await warmStart(db, {
      market: M,
      calendar: [],
      sessions: 3,
      now: NOW,
      source,
      probeIds: ["A-D1-02"],
      dryRun: true,
    });
    expect(r.written).toBe(3);
    expect(r.collected!.length).toBeGreaterThan(0);
    expect(r.collected!.every((x) => x.angleId === "A-D1-02")).toBe(true);
    expect(r.collected!.every((x) => x.manifestId.startsWith(PROBE_HISTORY_PREFIX))).toBe(true);
    expect(r.probePresence).toEqual({ "A-D1-02": { stored: 0, computed: 6, none: 0 } });
    expect(await count(db, "cortex_angle_day")).toBe(0);
    expect(await count(db, "cortex_feature_daily")).toBe(0);
    expect(await count(db, "cortex_learn_event")).toBe(0);
  });

  it("a stored number is kept and never recomputed, a stored null is filled by the replay", async () => {
    const db = await freshDb("main");
    const nights = SESSIONS.slice(-4, -1);
    const [a, b] = nights;
    // the stored night is the one before each scored night (D-1): a holds numbers, b holds nulls
    const prevOf = (d: string): string => SESSIONS[SESSIONS.indexOf(d) - 1]!;
    await seed(db, {
      [prevOf(a!)]: JSON.stringify({ "A-D1-02": 0.25 }),
      [prevOf(b!)]: JSON.stringify({ "A-D1-02": null }),
    });
    const asked: string[] = [];
    const r = await warmStart(db, {
      market: M,
      calendar: [],
      sessions: 3,
      now: NOW,
      source: async (d) => {
        asked.push(d);
        return night(d);
      },
      probeIds: ["A-D1-02"],
      dryRun: true,
    });
    expect(r.written).toBe(3);
    expect(asked.includes(prevOf(a!))).toBe(false);
    expect(asked.includes(prevOf(b!))).toBe(true);
    const p = r.probePresence!["A-D1-02"]!;
    expect(p.stored + p.computed + p.none).toBe(6); // two feature nights (D-1, D-21) per scored night
    expect(p.stored).toBe(1);
  });

  it("a real run writes the probe rows under the plain id, no feature night and no event, and a rerun inserts nothing", async () => {
    const db = await freshDb("main");
    await seed(db);
    const o = { market: M, calendar: [], sessions: 3, now: NOW, source, probeIds: ["A-D1-02"] };
    const r = await warmStart(db, o);
    expect(r.written).toBe(3);
    const rows = (await db.execute("SELECT DISTINCT angle_id, manifest_id FROM cortex_angle_day"))
      .rows;
    expect(rows.map((x) => String(x.angle_id))).toEqual(["A-D1-02"]);
    expect(String(rows[0]!.manifest_id).startsWith(PROBE_HISTORY_PREFIX)).toBe(true);
    expect(await count(db, "cortex_feature_daily")).toBe(0);
    expect(await count(db, "cortex_learn_event")).toBe(0);
    const again = await warmStart(db, o);
    expect(again.written).toBe(0);
  });

  it("sessions beyond the probe maximum are refused", async () => {
    const db = await freshDb("main");
    await expect(
      planWarmStart(db, { market: M, calendar: [], sessions: 251, probeIds: ["A-D1-02"] }),
    ).rejects.toThrow(RangeError);
  });
});
