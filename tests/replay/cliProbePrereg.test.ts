// @vitest-environment node
// D-1902 / D-1905: the two replay modes of the measure checks, end to end on a small synthetic world:
// `--mode cortex-probe-history` (the historic probe check: dry run and real run, extras from the
// database, dividends from history files, shadow measures, every refusal) and `--mode cortex-prereg`
// (the pre-registered confirmation and its placebo plumbing check). Synthetic ZZ data only; one snapshot
// and one database layout shared by every case; output asserted line by line.
import type { Client } from "@libsql/client";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { defaultAgentParams } from "@/lib/agents/params";
import { ANGLES, angleById } from "@/lib/cortex/angles/registry";
import { PROBE_ANGLE_IDS } from "@/lib/cortex/learn/probeHistory";
import { insertMap, type MapRow } from "@/lib/cortex/store/maps";
import { insertPassport } from "@/lib/cortex/store/passports";
import { replayMain } from "@/lib/replay/cli";
import { buildSnapshot } from "@/lib/replay/snapshot";
import { cleanupTempDbs, freshDb } from "../db/helpers";
import { weekdayCalendar } from "../fixtures/stats/t13";

afterEach(cleanupTempDbs);

const params = defaultAgentParams();
const CODES = Array.from({ length: 24 }, (_, i) => `ZZ${String(i + 1).padStart(2, "0")}`);
const CAL = weekdayCalendar(420, "2026-01-05");
const LAST = CAL.slice(-30); // the database holds the last 30 sessions of the snapshot's calendar
const NOW_MS = Date.parse("2026-11-12T09:30:00.000Z");
const ENV = { TURSO_MAIN_URL: "file:x.db" };

const tmp: string[] = [];
const tmpDir = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), "praxis-cli-"));
  tmp.push(d);
  return d;
};
afterAll(() => tmp.forEach((d) => rmSync(d, { recursive: true, force: true })));

function snapshotBytes(): Uint8Array {
  let seed = 4242;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const bars: Record<string, unknown>[] = [];
  const universe: Record<string, unknown>[] = [];
  CODES.forEach((code, k) => {
    let c = 5 + rnd() * 5;
    universe.push({
      d: CAL[0],
      code,
      status: "active",
      tier: "U1",
      mcap_est: 1e9,
      adv: 5e7,
      halted: 0,
    });
    for (const d of CAL) {
      const o = c;
      c = Math.max(0.5, c * (1 + 0.0025 * (1 + (k % 5)) + (rnd() - 0.5) * 0.02));
      bars.push({
        code,
        d,
        o: Number(o.toFixed(3)),
        h: Number((Math.max(o, c) * 1.004).toFixed(3)),
        l: Number((Math.min(o, c) * 0.996).toFixed(3)),
        c: Number(c.toFixed(3)),
        volume: Math.round(5_000_000 * (0.5 + rnd())),
      });
    }
  });
  let idx = 7000;
  const index_bars = CAL.map((d) => {
    idx *= 1 + (rnd() - 0.48) * 0.01;
    const m = Math.round(idx * 1e6);
    return { index_code: "AXJO", d, o_micro: m, h_micro: m, l_micro: m, c_micro: m };
  });
  const calendar = CAL.map((d) => ({ d, kind: "session", close_time: null, confirmed: 1 }));
  // announcements on every session of the last 200 (three codes a day): full coverage from there
  const announcements = CAL.slice(-200).flatMap((d, i) =>
    CODES.slice(0, 3).map((code) => ({
      code,
      ann_id: `${code}-${i}`,
      published_at: `${d}T01:00:00.000Z`,
      type: null,
      price_sensitive: 0,
      title: "x",
      first_ingested_at: `${d}T01:00:00.000Z`,
    })),
  );
  return buildSnapshot({
    from: CAL[0]!,
    to: CAL[CAL.length - 1]!,
    inputs: { calendar, universe, bars, index_bars, corporate_actions: [], announcements },
  }).bytes;
}

let bytes: Uint8Array;
beforeAll(() => {
  bytes = snapshotBytes();
}, 60_000);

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
    angles: ["A-D1-02"],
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

async function passport(db: Client, id: string) {
  const a = angleById(id)!;
  await insertPassport(db, {
    market: "AU",
    angleId: id,
    version: 1,
    domain: a.domain,
    cluster: a.cluster as never,
    orientation: a.orientation,
    kind: "score",
    inputs: [...a.inputs],
    historyFields: {},
    status: "active" as never,
    horizonSessions: a.horizonSessions,
    evidence: {},
    measured: null,
    frozenAt: "2026-01-01T00:00:00.000Z",
  });
}

/** Universe, bars, passports, a fixed map, short interest and one confirmed dividend; no stored features. */
async function seedDb(): Promise<Client> {
  const db = await freshDb("main");
  await insertMap(db, FIXED);
  for (const id of ["A-D1-02", "A-D2-01", "A-D1-06"]) await passport(db, id);
  const stmts: { sql: string; args: (string | number)[] }[] = CODES.map((c) => ({
    sql: `INSERT INTO universe_snapshot (market, d, code, status, tier, halted) VALUES ('AU', ?, ?, 'active', 'U1', 0)`,
    args: [LAST[0]!, c],
  }));
  CODES.forEach((c, k) =>
    LAST.forEach((d, i) => {
      const px = 10 + k * 0.1 + Math.sin(i + k) * 0.3;
      stmts.push({
        sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
              VALUES ('AU', ?, ?, ?, ?, ?, ?, 1000, 'zz', 't', 't')`,
        args: [c, d, px, px * 1.01, px * 0.99, px],
      });
    }),
  );
  CODES.slice(0, 6).forEach((c, k) =>
    stmts.push({
      sql: `INSERT INTO short_interest (market, code, as_of, short_ppm, published_at, ingested_at, source)
            VALUES ('AU', ?, ?, ?, 't', 't', 'zz')`,
      args: [c, "2026-01-30", 1000 + 100 * k],
    }),
  );
  stmts.push({
    sql: `INSERT INTO corporate_action (id, market, code, type, ex_date, payload_json) VALUES (1, 'AU', 'ZZ01', 'cash_dividend', ?, '{"dps":0.2}')`,
    args: [CAL[300]!],
  });
  stmts.push({
    sql: `INSERT INTO corporate_action_event (action_id, at, status, by) VALUES (1, '2026-09-20T00:00:00.000Z', 'auto_confirmed', 'zz')`,
    args: [],
  });
  for (let i = 0; i < stmts.length; i += 500) await db.batch(stmts.slice(i, i + 500), "write");
  return db;
}

const keepOpen = (db: Client): Client =>
  new Proxy(db, {
    get: (t, p) => {
      if (p === "close") return () => undefined;
      const v = (t as never)[p];
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });

async function run(
  mode: string,
  argv: string[],
  db: Client | null,
  extra: Partial<NonNullable<Parameters<typeof replayMain>[2]>> = {},
  env: Record<string, string | undefined> = ENV,
) {
  const lines: string[] = [];
  const asked: unknown[] = [];
  const code = await replayMain(["--mode", mode, ...argv], env, {
    out: (l) => void lines.push(l),
    nowMs: () => NOW_MS,
    params,
    maskedLockD: null, // made-up sessions lie after the real lock date
    sleep: async () => undefined,
    openDb: () => keepOpen(db!),
    prepareSnapshot: async (range) => {
      asked.push(range);
      return bytes;
    },
    ...extra,
  });
  return { code, lines, asked };
}

const count = async (db: Client, table: string): Promise<number> =>
  Number((await db.execute(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0]!.n);

describe("cortex-probe-history: refusals", () => {
  const MODE = "cortex-probe-history";

  it.each([
    ["a shadow id that is not an angle", ["--shadow-ids", "NOPE-1"]],
    ["a shadow id that is already probed", ["--shadow-ids", PROBE_ANGLE_IDS[0]!]],
    ["sessions of zero", ["--sessions", "0"]],
    ["sessions above the maximum", ["--sessions", "251"]],
    ["sessions that are not whole", ["--sessions", "2.5"]],
    ["a sessions flag with no value", ["--sessions"]],
  ])("bad argument: %s exits 2 before touching the database", async (_n, argv) => {
    const r = await run(MODE, argv, null, {
      openDb: () => {
        throw new Error("must not open");
      },
    });
    expect(r.code).toBe(2);
    expect(r.lines).toEqual(["replay: failed (bad argument)"]);
  });

  it("database not configured: no URL, or a remote one without a token", async () => {
    const a = await run(MODE, [], null, {}, {});
    const b = await run(MODE, [], null, {}, { TURSO_MAIN_URL: "libsql://x.example.test" });
    expect([a.code, b.code]).toEqual([1, 1]);
    expect(a.lines).toEqual(["replay: failed (database not configured)"]);
    expect(b.lines).toEqual(["replay: failed (database not configured)"]);
  });

  it("an empty database has no nights", async () => {
    const db = await freshDb("main");
    const r = await run(MODE, ["--sessions", "3", "--dry-run"], db);
    expect(r.code).toBe(1);
    expect(r.lines).toEqual(["replay cortex-probe-history (dry run): failed (no nights)"]);
    expect(r.asked).toEqual([]);
  });

  it("without a snapshot source the run stops", async () => {
    const db = await seedDb();
    const r = await run(MODE, ["--sessions", "3"], db, { prepareSnapshot: undefined });
    expect(r.code).toBe(1);
    expect(r.lines).toEqual(["replay: failed (no snapshot source)"]);
  });

  it("a snapshot that cannot be built names the stage and the kind of error only", async () => {
    const db = await seedDb();
    const r = await run(MODE, ["--sessions", "3"], db, {
      prepareSnapshot: async () => {
        throw new RangeError("secret https://example.test/x");
      },
    });
    expect(r.code).toBe(1);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(
      /^replay cortex-probe-history: failed \(RangeError\) stage=snapshot/,
    );
    expect(r.lines[0]).not.toContain("secret");
  });

  it("a world with no scored night fails after the presence lines", async () => {
    const db = await seedDb();
    // the world the database's nights are not in: a snapshot of other, old dates
    const other = buildSnapshot({
      from: "2020-01-06",
      to: "2020-02-28",
      inputs: {
        calendar: ["2020-01-06", "2020-01-07"].map((d) => ({
          d,
          kind: "session",
          close_time: null,
          confirmed: 1,
        })),
        universe: [],
        bars: [],
        index_bars: [],
        corporate_actions: [],
        announcements: [],
      },
    }).bytes;
    const r = await run(MODE, ["--sessions", "3"], db, { prepareSnapshot: async () => other });
    expect(r.code).toBe(1);
    expect(r.lines.at(-1)).toBe("replay cortex-probe-history: failed (no scored nights)");
  }, 240_000);
});

describe("cortex-probe-history: a dry run, then the real run", () => {
  const MODE = "cortex-probe-history";
  // a measure that cannot be probed yet: scored and tested as evidence only
  const shadowId = ANGLES.find(
    (a) =>
      a.kind === "score" &&
      a.compute !== undefined &&
      a.needsData !== undefined &&
      !PROBE_ANGLE_IDS.includes(a.id),
  )?.id;

  it("D-1913: past the lock date the masked measures are refused, and the log says why", async () => {
    const db = await seedDb();
    const r = await run(MODE, ["--sessions", "3", "--dry-run"], db, { maskedLockD: "2000-01-01" });
    expect(r.code).toBe(0);
    const text = r.lines.join("\n");
    expect(text).toContain("refused A-D1-10 (kept for a forward test");
    expect(text).not.toMatch(/probe F\d A-D1-10 /);
  });

  it("a dry run computes and prints everything and writes nothing", async () => {
    const db = await seedDb();
    const divs = tmpDir();
    writeFileSync(
      path.join(divs, "ZZ02.json"),
      JSON.stringify({
        dividends: { "1": { amount: 0.3, date: Date.parse(`${CAL[310]}T00:00:00Z`) / 1000 } },
      }),
    );
    const r = await run(
      MODE,
      [
        "--sessions",
        "3",
        "--dry-run",
        "--dividends-dir",
        divs,
        ...(shadowId === undefined ? [] : ["--shadow-ids", shadowId]),
      ],
      db,
    );
    expect(r.code).toBe(0);
    const tag = "replay cortex-probe-history (dry run)";
    const rtag = "replay cortex-probe-history \\(dry run\\)";
    const text = r.lines.join("\n");
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toMatchObject({ to: "2026-11-12", shorts: true });
    expect(text).toMatch(
      new RegExp(`${rtag}: derived_dividends files=1 rows=1 codes=1 history_to=none`),
    );
    expect(text).toContain(
      `${tag}: extras short_rows=6 short_codes=6 dividend_rows=1 dividend_codes=2`,
    );
    expect(text).toContain(`${tag}: measures=${PROBE_ANGLE_IDS.length} announcements first=`);
    expect(text).toMatch(
      new RegExp(`${rtag}: presence A-D\\d-\\d+ stored=0 computed=\\d+ none=\\d+`),
    );
    expect(text).toMatch(
      new RegExp(
        `${rtag}: nights_scored=\\d+ skipped_no_data=\\d+ first=\\S+ last=\\S+ rows=\\d+ skip_reasons=`,
      ),
    );
    expect(text).toMatch(
      new RegExp(`${rtag}: announcement_full_coverage_from=\\S+ event_measures_count_from=\\S+`),
    );
    expect(text).toContain(`${tag}: base F1 measures=1`);
    expect(text).toMatch(
      new RegExp(
        `${rtag}: excess A-D\\d-\\d+ top1_bp=\\S+ top20_bp=\\S+ bottom20_bp=\\S+ top20_hit=\\S+`,
      ),
    );
    expect(text).toMatch(
      new RegExp(`${rtag}: probe F1 A-D\\d-\\d+ pass=0 failed=\\S+ blocks=\\S* nights=\\d+`),
    );
    if (shadowId !== undefined) expect(text).toContain(`${tag}: shadow ${shadowId} pass=0`);
    const summary = r.lines.at(-1)!;
    expect(summary).toMatch(
      new RegExp(
        `^${rtag}: sessions=\\d+ opened=\\S+ tested_to=\\S+ probes=\\d+ bh_family=\\d+ corrections=0 promotions=none$`,
      ),
    );
    // nothing was written
    expect(await count(db, "cortex_angle_day")).toBe(0);
    expect(await count(db, "cortex_feature_daily")).toBe(0);
    expect(await count(db, "cortex_base_version")).toBe(0);
  }, 300_000);

  it("`--all` widens the measures; a real run writes the probe rows, opens the probes and runs the weekly step", async () => {
    const db = await seedDb();
    const r = await run(MODE, ["--sessions", "3", "--all"], db);
    expect(r.code).toBe(0);
    const tag = "replay cortex-probe-history";
    const m = /measures=(\d+) announcements/.exec(r.lines.join("\n"));
    expect(Number(m![1])).toBeGreaterThan(PROBE_ANGLE_IDS.length);
    expect(r.lines.at(-3)).toMatch(new RegExp(`^${tag}: sessions=\\d+ `));
    expect(r.lines.at(-2)).toBe(`${tag}: corrected none`);
    expect(r.lines.at(-1)).toMatch(
      new RegExp(`^${tag}: applied rows_inserted=\\d+ probes_opened=\\d+ base_changes=`),
    );
    const rows = await count(db, "cortex_angle_day");
    expect(rows).toBeGreaterThan(0);
    expect(Number(/rows_inserted=(\d+)/.exec(r.lines.at(-1)!)![1])).toBe(rows);
    // the manifest of every row marks it a historic probe row
    const manifests = (
      await db.execute("SELECT DISTINCT manifest_id FROM cortex_angle_day")
    ).rows.map((x) => String(x.manifest_id));
    expect(manifests.every((x) => x.startsWith("probehist:"))).toBe(true);
    // base version 1 exists for the family, and the probes are charged
    expect(await count(db, "cortex_base_version")).toBeGreaterThan(0);
    // the same run again inserts no probe row twice
    const again = await run(MODE, ["--sessions", "3", "--all"], db);
    expect(again.code).toBe(0);
    expect(again.lines.at(-1)).toContain("rows_inserted=0 probes_opened=0");
  }, 400_000);

  it("without injected parameters or a sleep it reads the parameters from the database and pings at once", async () => {
    const db = await seedDb();
    const r = await run(MODE, ["--sessions", "1", "--dry-run"], db, {
      params: undefined,
      sleep: undefined,
    });
    expect(r.code).toBe(0);
    expect(r.lines.at(-1)).toContain("sessions=1 ");
    // the snapshot range comes from the default event back-fill window
    const range = r.asked[0] as { from: string; to: string };
    expect(range.from).toBe(`${2026 - (params.replay.eventBackfillYears + 1)}-11-12`);
  }, 120_000);

  it("a database that fails after the snapshot is reported at its stage", async () => {
    const db = await seedDb();
    let opened = 0;
    const r = await run(MODE, ["--sessions", "2"], db, {
      openDb: () => {
        opened += 1;
        if (opened === 1) return keepOpen(db);
        return new Proxy(keepOpen(db), {
          get: (t, p) =>
            p === "execute"
              ? async (s: unknown) => {
                  if (s === "SELECT 1") return { rows: [] };
                  throw new TypeError("secret detail");
                }
              : (t as never)[p],
        });
      },
    });
    expect(r.code).toBe(1);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(/^replay cortex-probe-history: failed \(TypeError\) stage=compute/);
    expect(r.lines[0]).not.toContain("secret");
  }, 120_000);
});

describe("cortex-prereg", () => {
  const MODE = "cortex-prereg";
  const spec = (over: Record<string, unknown> = {}) => ({
    id: "zz-prereg",
    measures: [
      { angleId: "A-D1-02", horizon: 5, orientation: 1 },
      { angleId: "A-D2-01", horizon: 5, orientation: -1 },
    ],
    familySize: 2,
    window: { from: CAL[330]!, to: CAL[379]! },
    placeboWindow: { from: CAL[300]!, to: CAL[359]! },
    passportsAt: "2026-06-01",
    eras: [
      { label: "first", from: CAL[330]!, to: CAL[354]! },
      { label: "second", from: CAL[355]!, to: CAL[379]! },
    ],
    q: 0.05,
    tMin: 3,
    moneyTMin: 1.65,
    moneyEras: 1,
    costRoundTrip: 0.016,
    winsorQ: 0.01,
    minCodes: 8,
    regimeVetoT: -2,
    regimeMinNights: 10,
    ...over,
  });
  const specFile = (over: Record<string, unknown> = {}): string => {
    const p = path.join(tmpDir(), "spec.json");
    writeFileSync(p, JSON.stringify(spec(over)));
    return p;
  };

  it("usage: a spec is required", async () => {
    const r = await run(MODE, [], null);
    expect(r.code).toBe(2);
    expect(r.lines).toEqual(["replay: failed (usage: --mode cortex-prereg --spec <file.json>)"]);
  });

  it("database not configured, and no snapshot source", async () => {
    const f = specFile();
    const a = await run(MODE, ["--spec", f], null, {}, {});
    expect([a.code, a.lines]).toEqual([1, ["replay: failed (database not configured)"]]);
    const db = await seedDb();
    const b = await run(MODE, ["--spec", f], db, { prepareSnapshot: undefined });
    expect([b.code, b.lines]).toEqual([1, ["replay: failed (no snapshot source)"]]);
  });

  it("a window with no session of the snapshot fails after the snapshot is read", async () => {
    const db = await seedDb();
    const r = await run(
      MODE,
      ["--spec", specFile({ window: { from: "2031-01-01", to: "2031-03-01" } })],
      db,
    );
    expect(r.code).toBe(1);
    expect(r.lines).toEqual(["replay cortex-prereg: failed (no sessions in the window)"]);
    expect((r.asked[0] as { from: string }).from).toBe("2029-01-01"); // two years of warm-up
  });

  it("an unreadable spec is reported by its message, never written to", async () => {
    const db = await seedDb();
    const bad = path.join(tmpDir(), "bad.json");
    writeFileSync(bad, "{ not json");
    await expect(run(MODE, ["--spec", bad], db)).rejects.toThrow(SyntaxError);
  });

  it("the registered run prints one verdict per measure and the passed list, and writes the --out file", async () => {
    const db = await seedDb();
    const divs = tmpDir();
    writeFileSync(
      path.join(divs, "ZZ03.json"),
      JSON.stringify({
        dividends: { "1": { amount: 0.1, date: Date.parse(`${CAL[340]}T00:00:00Z`) / 1000 } },
      }),
    );
    const out = path.join(tmpDir(), "verdicts.json");
    const r = await run(MODE, ["--spec", specFile(), "--dividends-dir", divs, "--out", out], db);
    expect(r.code).toBe(0);
    const tag = "replay cortex-prereg";
    expect(r.lines[0]).toMatch(
      new RegExp(
        `^${tag}: spec=zz-prereg window=${CAL[330]}\\.\\.${CAL[379]} sessions=50 computed=\\d+$`,
      ),
    );
    const verdicts = r.lines.filter((l) => l.includes(": verdict "));
    expect(verdicts).toHaveLength(2);
    expect(verdicts[0]).toMatch(
      /: verdict A-D1-02 h=5 pass=[01] failed=\S+ nights=\d+ df=\d+ ic=\S+ t=\S+ p=\S+ p_bh=\S+ eras=first:\S+;second:\S+ money_bp=\S+ money_t=\S+ money_eras=\d+ turnover=\S+ regimes=/,
    );
    expect(r.lines.at(-1)).toMatch(new RegExp(`^${tag}: passed=\\S+$`));
    const file = JSON.parse(readFileSync(out, "utf8")) as {
      spec: string;
      verdicts: { angleId: string }[];
    };
    expect(file.spec).toBe("zz-prereg");
    expect(file.verdicts.map((v) => v.angleId)).toEqual(["A-D1-02", "A-D2-01"]);
    // read only: nothing was written to the database
    expect(await count(db, "cortex_angle_day")).toBe(0);
  }, 400_000);

  it("the placebo run scores a random score and a shuffle of A-D1-02 and reports the plumbing check", async () => {
    const db = await seedDb();
    const r = await run(MODE, ["--spec", specFile(), "--placebo"], db);
    const rtag = "replay cortex-prereg \\(placebo\\)";
    expect(r.lines[0]).toMatch(
      new RegExp(
        `^${rtag}: spec=zz-prereg window=${CAL[300]}\\.\\.${CAL[359]} sessions=60 computed=\\d+$`,
      ),
    );
    const rows = r.lines.filter((l) => l.includes(": placebo PLACEBO-"));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(
      /placebo PLACEBO-RANDOM nights=\d+ top_bp=\S+ top_t=\S+ ic=\S+ ic_t=\S+ hit=\S+ (ok|FAIL)$/,
    );
    expect(rows[1]).toMatch(/placebo PLACEBO-SHUFFLE nights=\d+ /);
    const last = r.lines.at(-1)!;
    expect(last).toMatch(new RegExp(`^${rtag}: placebo (passed|FAILED)$`));
    // the exit code follows the verdict, and the verdict follows the rows
    expect(r.code).toBe(last.endsWith("passed") ? 0 : 1);
    expect(rows.every((x) => x.endsWith(" ok"))).toBe(last.endsWith("passed"));
  }, 400_000);

  it("a failure while computing is reported with its message", async () => {
    const db = await seedDb();
    const r = await run(MODE, ["--spec", specFile()], db, {
      prepareSnapshot: async () => {
        throw new Error("snapshot store unavailable");
      },
    });
    expect(r.code).toBe(1);
    expect(r.lines).toEqual(["replay cortex-prereg: failed (snapshot store unavailable)"]);
    const odd = await run(MODE, ["--spec", specFile()], db, {
      prepareSnapshot: async () => {
        throw "plain";
      },
    });
    expect(odd.lines).toEqual(["replay cortex-prereg: failed (unexpected error)"]);
  });
});

void params;
