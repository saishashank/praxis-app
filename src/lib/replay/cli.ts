// Command-line entry of the replay workflow (M4 T16; D-095 draft). Bundled and run by
// scripts/replay/run.mjs (the GitHub Actions job `replay.yml`, `production` environment, approved
// commit). All logic lives here so the tests can call it with fakes.
//
//   replay --mode light|full|null|injected|evidence|learning [--date YYYY-MM-DD] [--since YYYY-MM-DD]
//          [--runs N] [--synthetic] [--budget-minutes N]
//   replay --mode pick-scorecard [--sessions N] [--date YYYY-MM-DD]   (D-1068, O-84: a report only)
//   replay --mode cortex-warm-start [--sessions N] [--trial]   (D-1078: fills the learning Cortex's scorecard)
//   replay --mode cortex-trial-warm-start [--sessions N]   (D-1860: the same with --trial: back-scores the
//          angles not yet proven as trial evidence and stores the computed feature nights)
//   replay --mode cortex-probe-history [--sessions N] [--dry-run] [--all] [--dividends-dir DIR]   (D-1902: the historic probe check:
//          scores the candidate measures back over N sessions and runs the strict promotion test once)
//
// env: TURSO_MAIN_URL, TURSO_MAIN_TOKEN, DATA_REPO, DATA_REPO_TOKEN, COMMIT_SHA (optional)
// Output: statuses, counts and minutes only (SEC-110). Never a row, a code, a URL, a token or a driver
// error. Exit codes: 0 success, expected skip or a clean `paused_budget` stop (recorded), 1 failed,
// 2 usage. The run is idempotent: a run id that already exists is a no-op.
import type { Client, InStatement } from "@libsql/client";
import { readFileSync, writeFileSync } from "node:fs";
import {
  neweyWest,
  nightObservation,
  preregVerdicts,
  type NightObs,
  type PreregMeasure,
  type PreregSpec,
} from "@/lib/cortex/learn/prereg";
import { belowInt, scopedPrng } from "@/lib/stats/rng";
import type { CorpActionRecord } from "@/lib/arena/corpActions";
import { scriptDb } from "@/lib/db/scriptClient.mjs";
import { withReadRetry } from "@/lib/cortex/transient";
import { defaultAgentParams, loadAgentParams, type AgentParams } from "@/lib/agents/params";
import { marketDate } from "@/lib/data/calendar";
import { HOME_MARKET } from "@/lib/market/profileCore.mjs";
import { homeProfile } from "@/lib/market/staticProfile.mjs";
import { splitFromRow, type LineageSplitRecord, type TrialLedgerRow } from "@/lib/stats/splits";
import { parseSessions, runPickScorecard } from "@/lib/scorecard/pickScorecardRun";
import { loadCalendar } from "@/lib/arena/closeBooks";
import { runPicksParity } from "@/lib/picks/parity";
import { errorNote } from "@/lib/ops/errorNote";
import {
  planWarmStart,
  warmStart,
  WARM_SESSIONS_DEFAULT,
  WARM_SESSIONS_MAX,
  WARM_SESSIONS_MIN,
  WARM_TRIAL_SESSIONS_DEFAULT,
  type FeatureNightSource,
  type WarmWorld,
} from "@/lib/cortex/learn/warmStart";
import {
  PROBE_HISTORY_SESSIONS_DEFAULT,
  PROBE_HISTORY_SESSIONS_MAX,
} from "@/lib/cortex/learn/warmStart";
import {
  PROBE_ANGLE_IDS,
  allProbeAngleIds,
  applyCorrections,
  excessByAngle,
  historicCorrections,
  promotedMeasures,
  shadowVerdicts,
  readsAnnouncements,
  applyHistoricCheck,
  basesFor,
  evidenceByAngle,
  historicVerdicts,
  maskedAfterLock,
} from "@/lib/cortex/learn/probeHistory";
import { loadSnapshot } from "./snapshot";
import { SnapshotWorld } from "./snapshotWorld";
import { snapshotFeatureSource } from "./warmStartSource";
import { angleById } from "@/lib/cortex/angles/registry";
import { loadDerivedDividends } from "./derivedDividends";
import { loadProbeExtras } from "./probeExtras";
import type { SkipReasons } from "@/lib/cortex/learn/warmStart";
import { histogramText, newCortexTally, type CortexTally } from "@/lib/scorecard/pickReplay";
import { learningDone, learningWeek, runLearning } from "./learningMode";
import {
  RUN_MODES,
  budgetFor,
  runIdOf,
  runReplay,
  type ReplayOutput,
  type RunMode,
} from "./runner";

const MARKET = HOME_MARKET; // replay is AU-only in M19 (D-1814 j)
const MARKET_TZ: string = homeProfile().tz!;
/** D-1902: years of short interest and dividends read before the first night (250 sessions + 365 days). */
const EXTRAS_YEARS = 2; // threshold-ok: covers both trailing windows

/** D-1083: the skip-reason breakdown of a warm start, counts only. */
function warmDiagText(skips: SkipReasons, t: CortexTally): string {
  const skip = `skip_reasons=universe:${skips.universe},moves:${skips.moves},features:${skips.features},liquid:${skips.liquid},card:${skips.card}`;
  const nulls = `feature_nulls=no_session:${t.noSession},no_passports:${t.noPassports},abstained:${[...t.abstained.values()].reduce((a, b) => a + b, 0)}`;
  return `${skip} ${nulls} feature_nights=${t.featured}/${t.nights} cortex_abstain=${histogramText(t.abstained)}`;
}

/** D-1068: the pick scorecard (O-84) is a report, not a run kind: no replay_run row, no learning write. */
export const SCORECARD_MODE = "pick-scorecard";
/** D-1078: the learning Cortex's warm start: scorecard rows for past sessions; no replay_run row. */
export const WARM_START_MODE = "cortex-warm-start";
/** D-1860: the warm start with the trial angles (the workflow's way to pass `--trial`). */
export const TRIAL_WARM_START_MODE = "cortex-trial-warm-start";
/** D-1902: the historic probe check (one look; `--dry-run` writes nothing). */
export const PROBE_HISTORY_MODE = "cortex-probe-history";
/** D-1905: the one pre-registered confirmation run (and its placebo check). */
export const PREREG_MODE = "cortex-prereg";
const BATCH = 400; // threshold-ok: statements per DB batch

/** D-1905: years of history before the window (warm-up of the slowest measure, 253 sessions + 126). */
const PREREG_WARMUP_YEARS = 2; // threshold-ok: covers the registered measures' warm-up
const PLACEBO_RANDOM = "PLACEBO-RANDOM";
const PLACEBO_SHUFFLE = "PLACEBO-SHUFFLE";
const PLACEBO_BASE = "A-D1-02";
const PLACEBO_HORIZON = 20; // threshold-ok: D-1905 the placebo is measured on the 20-session money leg
/** D-1905: a placebo passes when |NW t| of its top excess and of its IC stay within 2. */
const PLACEBO_MAX_T = 2; // threshold-ok: D-1905 0 +/- 2 SE
const BP = 10_000; // threshold-ok: fraction to basis points
const has = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const flagOf = (args: readonly string[], name: string): string | null => {
  const i = args.indexOf(name);
  return i >= 0 && has(args[i + 1]) ? args[i + 1]! : null;
};

export type HistoryPut = (
  location: { tag: string; asset: string },
  bytes: Uint8Array,
) => Promise<{ result: "uploaded" | "skipped"; sha256: string }>;

export type CliDeps = {
  readonly openDb?: (url: string, token: string | undefined) => Client;
  readonly nowMs?: () => number;
  readonly out?: (line: string) => void;
  /** Download the history files and build the snapshot for [from, to]; the bytes of snapshot.jsonl.gz. */
  readonly prepareSnapshot?: (range: {
    from: string;
    to: string;
    /** D-1902: also load ASIC short interest (history files + recent table); historic probe check only. */
    shorts?: boolean;
  }) => Promise<Uint8Array>;
  /** Write-once data-repo writer (D-065 pattern); absent: files are not stored (local checks). */
  readonly makeStore?: (repo: string, token: string) => { put: HistoryPut };
  readonly params?: AgentParams;
  /** Tests only: the lock date of the masked measures (default MASKED_MEASURES_LOCK_D). */
  readonly maskedLockD?: string | null;
  readonly nodeVersion?: string;
  /** Wait between reconnect attempts (tests pass a no-op). */
  readonly sleep?: (ms: number) => Promise<void>;
};

const isRealDate = (s: unknown): s is string =>
  typeof s === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(s) && // threshold-ok: ISO date string width
  !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

function addYears(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCFullYear(t.getUTCFullYear() + n);
  return t.toISOString().slice(0, 10); // threshold-ok: ISO date prefix length
}

const NEEDS_SNAPSHOT = (mode: RunMode, synthetic: boolean): boolean =>
  !(mode === "injected" || (mode === "null" && synthetic));

// ---- persistence ---------------------------------------------------------------------------------------------

function inserts(out: ReplayOutput): InStatement[] {
  const s: InStatement[] = [];
  const ins = (table: string, cols: readonly string[], rows: readonly (readonly unknown[])[]) => {
    const sql = `INSERT OR IGNORE INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`;
    for (const args of rows) s.push({ sql, args: args as never });
  };
  ins(
    "lineage",
    ["id", "created_d", "parent"],
    out.lineages.map((l) => [l.id, l.created_d, l.parent]),
  );
  ins(
    "lineage_split",
    [
      "lineage_id",
      "version",
      "block_sessions",
      "holdout_len",
      "validation_len",
      "purge",
      "data_end_d",
      "holdout_start_d",
      "holdout_end_d",
      "validation_start_d",
      "validation_end_d",
      "dev_end_d",
      "deferred_until_d",
      "reason",
      "measured_on_run",
    ],
    out.splits.map((x) => [
      x.lineage_id,
      x.version,
      x.block_sessions,
      x.holdout_len,
      x.validation_len,
      x.purge,
      x.data_end_d,
      x.holdout_start_d,
      x.holdout_end_d,
      x.validation_start_d,
      x.validation_end_d,
      x.dev_end_d,
      x.deferred_until_d,
      x.reason,
      x.measured_on_run,
    ]),
  );
  ins(
    "trial_ledger",
    [
      "id",
      "market",
      "lineage_id",
      "split_version",
      "kind",
      "rule_version",
      "variant",
      "run_id",
      "d",
    ],
    out.trials.map((t) => [
      t.id,
      t.market,
      t.lineage_id,
      t.split_version,
      t.kind,
      t.rule_version,
      t.variant,
      t.run_id,
      t.d,
    ]),
  );
  const r = out.run;
  ins(
    "replay_run",
    [
      "id",
      "kind",
      "market",
      "snapshot_sha",
      "commit_sha",
      "params_sha",
      "seed",
      "node_version",
      "files_json",
      "minutes",
    ],
    [
      [
        r.id,
        r.kind,
        r.market,
        r.snapshot_sha,
        r.commit_sha,
        r.params_sha,
        r.seed,
        r.node_version,
        r.files_json,
        r.minutes,
      ],
    ],
  );
  ins(
    "replay_stat",
    ["run_id", "scope", "metric", "d", "value_json"],
    out.stats.map((x) => [x.run_id, x.scope, x.metric, x.d, x.value_json]),
  );
  ins(
    "validation_result",
    [
      "id",
      "run_id",
      "lineage_id",
      "rule_version",
      "variant",
      "split_version",
      "test",
      "level",
      "B",
      "n",
      "blocks",
      "stat",
      "p",
      "mde",
      "lower",
      "upper",
      "L_used",
      "m_used",
      "outcome",
      "reachable_d",
    ],
    out.validation.map((v) => [
      v.id,
      v.run_id,
      v.lineage_id,
      v.rule_version,
      v.variant,
      v.split_version,
      v.test,
      v.level,
      v.B,
      v.n,
      v.blocks,
      v.stat,
      v.p,
      v.mde,
      v.lower,
      v.upper,
      v.L_used,
      v.m_used,
      v.outcome,
      v.reachable_d,
    ]),
  );
  ins(
    "label",
    [
      "id",
      "execution_id",
      "rule_version",
      "variant",
      "label",
      "qualifiers_json",
      "cost_infeasible",
      "n",
      "mde",
      "d",
      "result_ids",
    ],
    out.labels.map((l) => [
      l.id,
      l.execution_id,
      l.rule_version,
      l.variant,
      l.label,
      l.qualifiers_json,
      l.cost_infeasible,
      l.n,
      l.mde,
      l.d,
      l.result_ids,
    ]),
  );
  return s;
}

/** Write every row of a run (idempotent: INSERT OR IGNORE; the run row is last-but-data in one chunk series). */
export async function persistOutput(db: Client, out: ReplayOutput): Promise<number> {
  const stmts = inserts(out);
  for (let i = 0; i < stmts.length; i += BATCH) {
    await db.batch(stmts.slice(i, i + BATCH), "write");
  }
  return stmts.length;
}

async function existingSplits(db: Client): Promise<LineageSplitRecord[]> {
  const rs = await db.execute({
    sql: "SELECT * FROM lineage_split WHERE lineage_id LIKE ? ORDER BY lineage_id, version",
    args: [`${MARKET}:%`],
  });
  return rs.rows.map((r) => splitFromRow(r as Record<string, unknown>));
}

async function existingTrials(db: Client): Promise<TrialLedgerRow[]> {
  const rs = await db.execute({
    sql: "SELECT * FROM trial_ledger WHERE market = ?",
    args: [MARKET],
  });
  const t = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  return rs.rows.map((r) => ({
    id: String(r.id),
    market: String(r.market),
    lineage_id: String(r.lineage_id),
    split_version: Number(r.split_version),
    kind: String(r.kind) as TrialLedgerRow["kind"],
    rule_version: t(r.rule_version),
    variant: t(r.variant),
    run_id: t(r.run_id),
    d: String(r.d),
  }));
}

// ---- main ------------------------------------------------------------------------------------------------------

export async function replayMain(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  deps: CliDeps = {},
): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const nowMs = deps.nowMs ?? (() => Date.now());
  const mode = flagOf(argv, "--mode");
  if (mode === SCORECARD_MODE) return pickScorecardMain(argv, env, deps, out, nowMs);
  if (mode === WARM_START_MODE || mode === TRIAL_WARM_START_MODE) {
    return warmStartMain(argv, env, deps, out, nowMs, mode === TRIAL_WARM_START_MODE);
  }
  if (mode === PROBE_HISTORY_MODE) return probeHistoryMain(argv, env, deps, out, nowMs);
  if (mode === PREREG_MODE) return preregMain(argv, env, deps, out, nowMs);
  if (mode === null || !RUN_MODES.includes(mode as RunMode)) {
    out(
      `replay: failed (usage: --mode ${[...RUN_MODES, SCORECARD_MODE, WARM_START_MODE, TRIAL_WARM_START_MODE].join("|")})`,
    );
    return 2;
  }
  const m = mode as RunMode;
  const date = flagOf(argv, "--date") ?? marketDate(new Date(nowMs()), MARKET_TZ);
  const since = flagOf(argv, "--since") ?? undefined;
  const runsText = flagOf(argv, "--runs");
  const runs = runsText === null ? undefined : Number(runsText);
  const budgetText = flagOf(argv, "--budget-minutes");
  const synthetic = argv.includes("--synthetic");
  if (
    !isRealDate(date) ||
    (since !== undefined && !isRealDate(since)) ||
    (runs !== undefined && !(Number.isInteger(runs) && runs >= 1)) ||
    (budgetText !== null && !(Number(budgetText) > 0))
  ) {
    out("replay: failed (bad argument)");
    return 2;
  }
  const url = env.TURSO_MAIN_URL;
  const token = env.TURSO_MAIN_TOKEN;
  if (!has(url) || (!has(token) && !url.startsWith("file:"))) {
    out("replay: failed (database not configured)");
    return 1;
  }
  const open = deps.openDb ?? ((u, t) => scriptDb({ url: u, token: t }));
  let db = open(url, has(token) ? token : undefined);
  let stage = "setup";
  try {
    const params = deps.params ?? (await loadAgentParams(db).catch(() => defaultAgentParams()));
    // D-1915: the daily 00:15 run also checks the last night's shortlist picks from a fresh read, before the long
    // snapshot work; a failure here never stops the replay (the night then has no parity record and reads Failed)
    if (m === "light") out(await parityLine(db, params, new Date(nowMs()).toISOString()));
    // D-1931: the nightly light replay itself ran about an hour, always past its budget, and stored no figures,
    // while its snapshot read the whole recent window from the database. It runs weekly (Sunday, as ARN-080 plans
    // it); a run for a named date always does the whole replay.
    if (m === "light" && flagOf(argv, "--date") === null && !isSunday(date)) {
      out("replay light: skipped (the replay itself runs on Sundays)");
      return 0;
    }
    if (m === "learning" && (await learningDone(db, MARKET, learningWeek(date)))) {
      out("replay learning: already recorded");
      return 0;
    }
    const commitSha = has(env.COMMIT_SHA)
      ? env.COMMIT_SHA
      : "0000000000000000000000000000000000000000";
    // D-883: read the stored splits and trials BEFORE the snapshot build; the build takes ~20 min and
    // the server drops the idle connection meanwhile (UND_ERR_SOCKET at stage=compute, as D-198)
    // D-282: the cost gate reads the stored split; null and injected runs have no cost gate
    const splitsBefore =
      m === "learning" || m === "null" || m === "injected" ? [] : await existingSplits(db);
    const trialsBefore = m === "evidence" ? await existingTrials(db) : [];
    let bytes: Uint8Array | null = null;
    if (NEEDS_SNAPSHOT(m, synthetic)) {
      if (deps.prepareSnapshot === undefined) {
        out("replay: failed (no snapshot source)");
        return 1;
      }
      const to = date;
      const from = addYears(to, -(params.replay.eventBackfillYears + 1));
      stage = "snapshot";
      bytes = await deps.prepareSnapshot({ from, to });
    }
    stage = "compute";
    const o =
      m === "learning"
        ? await runLearning({
            db,
            market: MARKET,
            d: date,
            params,
            commitSha,
            nodeVersion: deps.nodeVersion ?? process.version,
            snapshotBytes: bytes!,
            now: nowMs,
            budgetMinutes: budgetText === null ? undefined : Number(budgetText),
          })
        : runReplay({
            mode: m,
            d: date,
            params,
            commitSha,
            nodeVersion: deps.nodeVersion ?? process.version,
            snapshotBytes: bytes,
            since,
            existingSplits: splitsBefore,
            existingTrials: trialsBefore,
            nullRuns: runs,
            synthetic,
            now: nowMs,
            budgetMinutes: budgetText === null ? undefined : Number(budgetText),
          });
    if (o === null) {
      out("replay learning: already recorded");
      return 0;
    }
    // D-198: a full replay computes for hours without touching the database, and the server drops the
    // idle connection meanwhile; record the results over a fresh one.
    stage = "record";
    if (m !== "learning") {
      db.close();
      db = open(url, has(token) ? token : undefined);
      // D-198: a fresh client can still be handed a pooled socket that died meanwhile (EPIPE); the
      // failed request drops it, so a short ping with retries makes the connection live again
      await ping(db, deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))));
    }
    // a paused learning run resumes under the same run id: its rows are INSERT OR IGNORE
    const seen =
      m === "learning"
        ? { rows: [] }
        : await db.execute({ sql: "SELECT 1 FROM replay_run WHERE id = ?", args: [o.run.id] });
    if (seen.rows.length > 0) {
      out(`replay ${m}: already recorded`);
      return 0;
    }
    let stored = 0;
    stage = "upload";
    if (o.files.length > 0 && has(env.DATA_REPO) && has(env.DATA_REPO_TOKEN) && deps.makeStore) {
      const store = deps.makeStore(env.DATA_REPO, env.DATA_REPO_TOKEN);
      const tag = `replay-${date.slice(0, 7)}`;
      for (const f of o.files) {
        await store.put({ tag, asset: f.name }, f.bytes);
        stored += 1;
      }
    }
    stage = "persist";
    const rows = await persistOutput(db, o);
    const r = o.report;
    out(
      `replay ${m}: ${r.status}${r.pausedAt === null ? "" : ` at ${r.pausedAt}`} minutes=${r.totalMinutes.toFixed(2)} budget=${r.budgetMinutes} within=${r.within} stages=${r.stages
        .map((s) => `${s.stage}:${s.minutes.toFixed(2)}`)
        .join(
          ",",
        )} ledger_rows=${r.ledgerRows} cohorts=${r.cohorts} files=${stored}/${o.files.length} rows=${rows}`,
    );
    return 0;
  } catch (e) {
    // Never print a driver or store error: it can carry the database URL or the repository name.
    const name = e instanceof Error ? e.name : "Error";
    out(`replay ${m}: failed (${name}) stage=${stage}${codeFrames(e)}${causeCode(e)}`);
    return 1;
  } finally {
    db.close();
  }
}

/**
 * D-1068 (O-84): `--mode pick-scorecard [--sessions N] [--date D]`. Replays the last N sessions night by
 * night with today's fixed rules and scores the picks against the next day's top 5 gainers and losers.
 * A REPORT: it reads the rule versions, labels and stored development records (all dated before the
 * holdout), writes only the two scorecard tables and one report-only trial-ledger look, and never
 * touches a config, Cortex, learner, promotion or arena table.
 */
async function pickScorecardMain(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  deps: CliDeps,
  out: (line: string) => void,
  nowMs: () => number,
): Promise<number> {
  const date = flagOf(argv, "--date") ?? marketDate(new Date(nowMs()), MARKET_TZ);
  const sessions = parseSessions(flagOf(argv, "--sessions"));
  if (
    !isRealDate(date) ||
    sessions === null ||
    argv.includes("--sessions") !== (flagOf(argv, "--sessions") !== null)
  ) {
    out("replay: failed (bad argument)");
    return 2;
  }
  const url = env.TURSO_MAIN_URL;
  const token = env.TURSO_MAIN_TOKEN;
  if (!has(url) || (!has(token) && !url.startsWith("file:"))) {
    out("replay: failed (database not configured)");
    return 1;
  }
  const open = deps.openDb ?? ((u, t) => scriptDb({ url: u, token: t }));
  let db = open(url, has(token) ? token : undefined);
  let stage = "setup";
  try {
    if (deps.prepareSnapshot === undefined) {
      out("replay: failed (no snapshot source)");
      return 1;
    }
    const params = deps.params ?? (await loadAgentParams(db).catch(() => defaultAgentParams()));
    stage = "snapshot";
    const bytes = await deps.prepareSnapshot({
      from: addYears(date, -(params.replay.eventBackfillYears + 1)),
      to: date,
    });
    stage = "compute";
    // D-883, D-198: the snapshot build takes about 20 minutes and the server drops the idle connection
    // meanwhile; the replay's reads and its one write go over a fresh one
    db.close();
    db = open(url, has(token) ? token : undefined);
    await ping(db, deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))));
    const r = await runPickScorecard({
      db,
      params,
      snapshotBytes: bytes,
      sessions,
      commitSha: has(env.COMMIT_SHA) ? env.COMMIT_SHA : "0000000000000000000000000000000000000000",
      nowMs,
    });
    if (r.kind === "already") {
      out("replay pick-scorecard: already recorded");
      return 0;
    }
    if (r.kind === "empty") {
      out("replay pick-scorecard: failed (no scorable nights)");
      return 1;
    }
    const s = r.run.summary;
    out(
      `replay pick-scorecard: ${r.run.status} sessions=${r.run.sessions} nights=${s.days} picks=${s.picksN} gainers=${s.gainers.hits}/${s.gainers.total} losers=${s.losers.hits}/${s.losers.total} cortex_nights=${s.cortex.days} minutes=${r.minutes.toFixed(2)} rows=${r.rows} passport_nights=${r.cortex.nights - r.cortex.noPassports} cortex_abstain=${histogramText(r.cortex.abstained)}`,
    );
    return 0;
  } catch (e) {
    const name = e instanceof Error ? e.name : "Error";
    out(`replay pick-scorecard: failed (${name}) stage=${stage}${codeFrames(e)}${causeCode(e)}`);
    return 1;
  } finally {
    db.close();
  }
}

/**
 * D-1078: `--mode cortex-warm-start [--sessions N]`. Fills the learning Cortex's nightly scorecard
 * (`cortex_angle_day`) for the last N sessions (default 60, 1..120) exactly as the live stage would have
 * on those nights, so the next weekly run has the evidence to fit a weight generation. The stored
 * Cortex features are used where they exist; the snapshot is built only when a needed night was never
 * stored. Writes only `cortex_angle_day` and one `cortex_learn_event`; needs no pick-scorecard run.
 */
async function warmStartMain(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  deps: CliDeps,
  out: (line: string) => void,
  nowMs: () => number,
  trialMode = false,
): Promise<number> {
  const trial = trialMode || argv.includes("--trial"); // D-1860
  const date = marketDate(new Date(nowMs()), MARKET_TZ);
  const text = flagOf(argv, "--sessions");
  const sessions =
    text === null ? (trial ? WARM_TRIAL_SESSIONS_DEFAULT : WARM_SESSIONS_DEFAULT) : Number(text);
  if (
    !Number.isInteger(sessions) ||
    sessions < WARM_SESSIONS_MIN ||
    sessions > WARM_SESSIONS_MAX ||
    argv.includes("--sessions") !== (text !== null)
  ) {
    out("replay: failed (bad argument)");
    return 2;
  }
  const url = env.TURSO_MAIN_URL;
  const token = env.TURSO_MAIN_TOKEN;
  if (!has(url) || (!has(token) && !url.startsWith("file:"))) {
    out("replay: failed (database not configured)");
    return 1;
  }
  const open = deps.openDb ?? ((u, t) => scriptDb({ url: u, token: t }));
  let db = open(url, has(token) ? token : undefined);
  let stage = "setup";
  try {
    const calendar = await loadCalendar(db, MARKET);
    stage = "plan";
    const plan = await planWarmStart(db, { market: MARKET, calendar, sessions, trial });
    let source: FeatureNightSource | undefined;
    let warmWorld: WarmWorld | undefined;
    const tally = newCortexTally();
    // D-1084: the snapshot world is always built when there are nights: stored feature nights do not
    // guarantee that the database universe and bars cover the planned nights
    if (plan.nights.length > 0) {
      if (deps.prepareSnapshot === undefined) {
        out("replay: failed (no snapshot source)");
        return 1;
      }
      const params = deps.params ?? (await loadAgentParams(db).catch(() => defaultAgentParams()));
      stage = "snapshot";
      const bytes = await deps.prepareSnapshot({
        from: addYears(date, -(params.replay.eventBackfillYears + 1)),
        to: date,
      });
      stage = "compute";
      // D-883, D-198: the snapshot build takes about 20 minutes and the server drops the idle connection
      db.close();
      db = open(url, has(token) ? token : undefined);
      await ping(db, deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))));
      const world = new SnapshotWorld(loadSnapshot(bytes), { params, tierSource: "bars" });
      // D-1084: the universe, closes and bars come from the snapshot (bar-derived tiers, point in time)
      warmWorld = {
        tiersOn: (d) => world.warmTiersOn(d),
        closesOn: (d) => world.warmClosesOn(d),
        barsOf: (codes, from, to) => world.warmBars(codes, from, to),
        regimeBefore: (d) => world.warmRegimeBefore(d),
      };
      if (plan.missingFeatureNights.length > 0) {
        source = await snapshotFeatureSource({
          db,
          world,
          params,
          market: MARKET,
          firstNight: plan.nights[0]!,
          tally,
          ...(trial ? { trial: true } : {}),
        });
      }
    }
    stage = "write";
    const r = await warmStart(db, {
      market: MARKET,
      calendar,
      sessions,
      now: new Date(nowMs()).toISOString(),
      ...(trial ? { trial: true } : {}),
      ...(source === undefined ? {} : { source }),
      ...(warmWorld === undefined ? {} : { world: warmWorld }),
    });
    const trialText = trial
      ? ` trial=1 feature_nights_stored=${r.featureNightsStored} feature_nights_kept=${r.featureNightsKept}`
      : "";
    out(
      `replay cortex-warm-start: nights_written=${r.written} skipped_existing=${r.skippedExisting} skipped_no_data=${r.skippedNoData} first=${r.firstD ?? "none"} last=${r.lastD ?? "none"} rows=${r.rows} ${warmDiagText(r.skipReasons, tally)}${trialText}`,
    );
    return 0;
  } catch (e) {
    const name = e instanceof Error ? e.name : "Error";
    out(`replay cortex-warm-start: failed (${name}) stage=${stage}${codeFrames(e)}${causeCode(e)}`);
    return 1;
  } finally {
    db.close();
  }
}

/** A number for the report: four significant digits, or "na". */
const fmt = (v: number | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(v) ? "na" : Number(v.toPrecision(4)).toString(); // threshold-ok: significant digits printed

/**
 * D-1902: `--mode cortex-probe-history [--sessions N] [--dry-run]`. Scores the candidate measures
 * (PROBE_ANGLE_IDS) back over the last N sessions as of each evening (snapshot world, point in time)
 * and runs the strict promotion test once (learn/probeHistory.ts). A dry run reads only. A real run
 * writes the probe rows, opens the probes on the window's first night and runs the weekly base step,
 * which promotes a measure that passes. Output: angle ids, families and statistics; never a code.
 */
async function probeHistoryMain(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  deps: CliDeps,
  out: (line: string) => void,
  nowMs: () => number,
): Promise<number> {
  const dryRun = argv.includes("--dry-run");
  // D-1902 `--all`: every untested measure the replay can compute, not only the mover-cause ones
  const all = argv.includes("--all");
  let ids: readonly string[] = all ? allProbeAngleIds() : PROBE_ANGLE_IDS;
  // D-1903 `--shadow-ids A,B`: measures that cannot be probed yet (needsData), scored and tested as
  // evidence only; each is one more try in the BH family; never promoted, never written
  const shadowText = flagOf(argv, "--shadow-ids");
  let shadow = shadowText === null ? [] : shadowText.split(",").filter((x) => x !== "");
  if (
    shadow.some((id) => {
      const a = angleById(id);
      return a === undefined || a.kind !== "score" || a.compute === undefined || ids.includes(id);
    })
  ) {
    out("replay: failed (bad argument)");
    return 2;
  }
  const date = marketDate(new Date(nowMs()), MARKET_TZ);
  const text = flagOf(argv, "--sessions");
  const sessions = text === null ? PROBE_HISTORY_SESSIONS_DEFAULT : Number(text);
  if (
    !Number.isInteger(sessions) ||
    sessions < WARM_SESSIONS_MIN ||
    sessions > PROBE_HISTORY_SESSIONS_MAX ||
    argv.includes("--sessions") !== (text !== null)
  ) {
    out("replay: failed (bad argument)");
    return 2;
  }
  const url = env.TURSO_MAIN_URL;
  const token = env.TURSO_MAIN_TOKEN;
  if (!has(url) || (!has(token) && !url.startsWith("file:"))) {
    out("replay: failed (database not configured)");
    return 1;
  }
  const open = deps.openDb ?? ((u, t) => scriptDb({ url: u, token: t }));
  let db = withReadRetry(open(url, has(token) ? token : undefined));
  let stage = "setup";
  const tag = `replay ${PROBE_HISTORY_MODE}${dryRun ? " (dry run)" : ""}`;
  try {
    const calendar = await loadCalendar(db, MARKET);
    stage = "plan";
    const plan = await planWarmStart(db, {
      market: MARKET,
      calendar,
      sessions,
      probeIds: ids,
    });
    if (plan.nights.length === 0) {
      out(`${tag}: failed (no nights)`);
      return 1;
    }
    // D-1913: measures kept for a forward test are not scored on sessions after their lock, and the log says why
    const masked = maskedAfterLock(
      [...ids, ...shadow],
      plan.nights[plan.nights.length - 1]!,
      deps.maskedLockD,
    );
    if (masked.length > 0) {
      ids = ids.filter((id) => !masked.includes(id));
      shadow = shadow.filter((id) => !masked.includes(id));
      out(
        `${tag}: refused ${masked.join(",")} (kept for a forward test: not scored on sessions after its lock date)`,
      );
    }
    if (deps.prepareSnapshot === undefined) {
      out("replay: failed (no snapshot source)");
      return 1;
    }
    const params = deps.params ?? (await loadAgentParams(db).catch(() => defaultAgentParams()));
    stage = "snapshot";
    const bytes = await deps.prepareSnapshot({
      from: addYears(date, -(params.replay.eventBackfillYears + 1)),
      to: date,
      shorts: true,
    });
    stage = "compute";
    db.close();
    db = withReadRetry(open(url, has(token) ? token : undefined));
    await ping(db, deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))));
    // D-1904: the measure check counts an announcement from its ASX publish time (the back-filled
    // archive is usable); decision replays keep GL-05
    const world = new SnapshotWorld(loadSnapshot(bytes), {
      params,
      tierSource: "bars",
      announcementsAtPublish: true,
    });
    const tally = newCortexTally();
    // D-1902: short interest and confirmed dividends the snapshot lacks (A-D6-01, A-D4-05): two years
    // before the first night cover a 250-session short window and a 365-day dividend window
    const extras = await loadProbeExtras(db, MARKET, addYears(plan.nights[0]!, -EXTRAS_YEARS));
    // D-1903 `--dividends-dir <dir>[,<dir>]`: dividends from the Yahoo history files (adjclose factor or
    // explicit events), merged over the database's confirmed actions (prod has none); one <CODE>.json per code
    const divDir = flagOf(argv, "--dividends-dir");
    if (divDir !== null) {
      const derived = loadDerivedDividends(
        divDir.split(","),
        addYears(plan.nights[0]!, -EXTRAS_YEARS),
      );
      for (const [code, list] of derived.byCode) {
        const have = extras.corpActions.get(code) ?? [];
        const days = new Set(have.map((a) => a.exDate));
        extras.corpActions.set(code, [...have, ...list.filter((a) => !days.has(a.exDate))]);
      }
      out(
        `${tag}: derived_dividends files=${derived.files} rows=${derived.rows} codes=${derived.byCode.size} history_to=${derived.last ?? "none"}`,
      );
    }
    out(
      `${tag}: extras short_rows=${extras.shortRows} short_codes=${extras.shorts.size} dividend_rows=${extras.dividendRows} dividend_codes=${extras.corpActions.size}`,
    );
    const source = await snapshotFeatureSource({
      db,
      world,
      params,
      market: MARKET,
      firstNight: plan.nights[0]!,
      tally,
      trial: true,
      events: true,
      extraShorts: extras.shorts,
      extraCorpActions: extras.corpActions,
      // D-1905: every named measure is computed every night (a per-night passport status must not drop it)
      shadowTrial: [...ids, ...shadow],
    });
    const cov = world.announcementCoverage();
    out(
      `${tag}: measures=${ids.length} announcements first=${cov.first ?? "none"} last=${cov.last ?? "none"} per_month=${[
        ...cov.perMonth,
      ]
        .sort()
        .map(([m, n]) => `${m}:${n}`)
        .join(",")}`,
    );
    const r = await warmStart(db, {
      market: MARKET,
      calendar,
      sessions,
      now: new Date(nowMs()).toISOString(),
      probeIds: [...ids, ...shadow],
      dryRun: true,
      source,
      world: {
        tiersOn: (d) => world.warmTiersOn(d),
        closesOn: (d) => world.warmClosesOn(d),
        // D-1905: the measure check measures total-return, adjusted, break-segmented outcomes
        barsOf: (codes, from, to) => world.outcomeBarsOf(codes, from, to, extras.corpActions),
        regimeBefore: (d) => world.warmRegimeBefore(d),
      },
    });
    const rows = r.collected ?? [];
    for (const [id, p] of Object.entries(r.probePresence ?? {}).sort((a, b) =>
      a[0] < b[0] ? -1 : 1,
    ))
      out(`${tag}: presence ${id} stored=${p.stored} computed=${p.computed} none=${p.none}`);
    out(
      `${tag}: nights_scored=${r.written} skipped_no_data=${r.skippedNoData} first=${r.firstD ?? "none"} last=${r.lastD ?? "none"} rows=${rows.length} ${warmDiagText(r.skipReasons, tally)}`,
    );
    if (r.firstD === null || r.lastD === null) {
      out(`${tag}: failed (no scored nights)`);
      return 1;
    }
    stage = "test";
    const { bases, status, charged, openPairs } = await basesFor(db, MARKET, r.lastD);
    // D-1902: an announcement-reading measure counts only from the second session of FULL announcement
    // coverage (it reads D-1 and D); before that "no announcement" would be missing data, not a fact
    const nights = evidenceByAngle(rows);
    const covFrom =
      cov.fullFrom === null ? null : (world.sessions.filter((s) => s >= cov.fullFrom!)[1] ?? null);
    out(
      `${tag}: announcement_full_coverage_from=${cov.fullFrom ?? "none"} event_measures_count_from=${covFrom ?? "none"}`,
    );
    for (const [id, list] of nights) {
      if (!readsAnnouncements(id)) continue;
      nights.set(id, covFrom === null ? [] : list.filter((n) => n.d >= covFrom));
    }
    const check = historicVerdicts({
      openedD: r.firstD,
      d: r.lastD,
      calendar,
      bases,
      status,
      nights,
      charged,
      ids,
      alreadyCharged: openPairs,
    });
    for (const [family, base] of [...bases].sort()) {
      out(`${tag}: base ${family} measures=${base.length}`);
    }
    // D-1902: the money side, once per measure: does its top tenth beat the liquid universe?
    const excess = excessByAngle(
      rows.filter((x) => !readsAnnouncements(x.angleId) || (covFrom !== null && x.d >= covFrom)),
    );
    for (const id of [...ids, ...shadow]) {
      const x = excess.get(id);
      if (x === undefined) continue;
      out(
        `${tag}: excess ${id} top1_bp=${fmt(x.top1Bp)} top20_bp=${fmt(x.top20Bp)} bottom20_bp=${fmt(x.bottom20Bp)} top20_hit=${fmt(x.top20Hit)}`,
      );
    }
    for (const p of check.probes) {
      const e = p.evidence;
      out(
        `${tag}: probe ${p.family} ${p.angleId} pass=${p.verdict.pass ? 1 : 0} failed=${p.verdict.failed.join(",") || "none"} blocks=${e.blockMeans.map(fmt).join("/")} nights=${e.nights} mean_ic1=${fmt(e.mean)} t=${fmt(e.t)} p=${fmt(e.p)} p_bh=${fmt(p.verdict.adjustedP)} mean_ic20=${fmt(e.mean20)} regimes=${e.regimes.map((g) => `${g.regime}:${g.nights}:${fmt(g.mean)}`).join(";")}`,
      );
    }
    // D-1902: a measure a historic check promoted that fails the stricter test (money included)
    const freshPairs = check.probes.filter(
      (p) => !openPairs.has(`${p.family}|${p.angleId}`),
    ).length;
    const corrections = historicCorrections({
      openedD: check.openedD,
      d: check.d,
      calendar,
      promoted: await promotedMeasures(db, MARKET),
      nights,
      familySize: charged + freshPairs + shadow.length,
    });
    for (const s of shadowVerdicts({
      openedD: check.openedD,
      d: check.d,
      calendar,
      nights,
      ids: shadow,
      familySize: charged + freshPairs + shadow.length,
    })) {
      const e = s.evidence;
      out(
        `${tag}: shadow ${s.angleId} pass=${s.verdict.pass ? 1 : 0} failed=${s.verdict.failed.join(",") || "none"} blocks=${e.blockMeans.map(fmt).join("/")} nights=${e.nights} t=${fmt(e.t)} p_bh=${fmt(s.verdict.adjustedP)} top20_bp=${fmt(e.top20Mean === null ? null : e.top20Mean / 100)} top20_hit=${fmt(e.top20Hit)}`,
      );
    }
    for (const c of corrections) {
      const e = c.evidence;
      out(
        `${tag}: correction ${c.family} ${c.angleId} failed=${c.verdict.failed.join(",")} t=${fmt(e.t)} p_bh=${fmt(c.verdict.adjustedP)} top20_bp=${fmt(e.top20Mean === null ? null : e.top20Mean / 100)} top20_hit=${fmt(e.top20Hit)}`,
      );
    }
    out(
      `${tag}: sessions=${check.sessions} opened=${check.openedD} tested_to=${check.d} probes=${check.probes.length} bh_family=${charged + freshPairs} corrections=${corrections.length} promotions=${check.promotions.map((x) => `${x.family}:${x.angleId}`).join(",") || "none"}`,
    );
    if (dryRun) return 0;
    stage = "apply";
    const applied = await applyHistoricCheck(db, {
      market: MARKET,
      calendar,
      check,
      // the same coverage cut as the verdicts, so the weekly step sees exactly what was tested
      rows: rows.filter(
        (x) => !readsAnnouncements(x.angleId) || (covFrom !== null && x.d >= covFrom),
      ),
      nowMs: nowMs(),
    });
    const corrected = await applyCorrections(db, {
      market: MARKET,
      d: check.d,
      calendar,
      now: new Date(nowMs() + 3_000).toISOString(), // threshold-ok: after the weekly step's instants
      corrections,
    });
    out(
      `${tag}: corrected ${corrected.map((x) => `${x.family}:${x.angleId}:v${x.version}`).join(",") || "none"}`,
    );
    const changes = (applied.weekly?.families ?? [])
      .filter((f) => f.change !== null)
      .map(
        (f) =>
          `${f.family}:${f.change}${f.angleId === undefined ? "" : `:${f.angleId}`}:v${f.version}`,
      );
    out(
      `${tag}: applied rows_inserted=${applied.rowsInserted} probes_opened=${applied.opened.length} base_changes=${changes.join(",") || "none"}`,
    );
    return 0;
  } catch (e) {
    const name = e instanceof Error ? e.name : "Error";
    out(`${tag}: failed (${name}) stage=${stage}${codeFrames(e)}${causeCode(e)}`);
    return 1;
  } finally {
    db.close();
  }
}

/**
 * D-188: where an error came from, without its message (which can carry a URL or row data): the
 * function names and file:line of our own code in the stack (the replay bundle lives under
 * node_modules/.cache/praxis-*; other packages and Node internals are skipped), at most three.
 */
export function codeFrames(e: unknown): string {
  if (!(e instanceof Error) || typeof e.stack !== "string") return "";
  const frames: string[] = [];
  for (const raw of e.stack.split("\n").slice(1)) {
    const line = raw.trim();
    const ours = !line.includes("node_modules") || /[\\/]\.cache[\\/]praxis-/.test(line);
    if (!ours || line.includes("node:")) continue;
    const m =
      /^at (?:async )?(?:([\w$.<>]+) )?\(?(?:.*[\\/])?([\w.-]+\.(?:ts|mjs|js)):(\d+):\d+\)?$/.exec(
        line,
      );
    if (m === null) continue;
    frames.push(`${m[1] ?? "?"}:${m[2]}:${m[3]}`);
    if (frames.length === 3) break; // threshold-ok: enough frames to place the error
  }
  return frames.length === 0 ? "" : ` at=${frames.join(",")}`;
}

/** D-198: `SELECT 1` until it answers, at most PING_TRIES times; the last error is thrown. */
export const PING_TRIES = 4; // threshold-ok: reconnect attempts after a long compute
/**
 * D-1905: `--mode cortex-prereg --spec <file.json> [--dividends-dir <dirs>] [--placebo] [--out <file>]`.
 * Replays every session of the registered window point in time (the snapshot world), computes the named
 * measures each night (passports as of the spec's `passportsAt`; named measures regardless of status),
 * measures them on the OUTCOME series (total return, adjusted, break-segmented) at each measure's own
 * horizon, and prints the registered verdicts (learn/prereg.ts). Read only: nothing is written to the
 * database. `--placebo` replaces the measures with a random score and a per-night shuffle of A-D1-02 on
 * the spec's placebo window, the plumbing check that must pass BEFORE the registration is hashed.
 */
async function preregMain(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  deps: CliDeps,
  out: (line: string) => void,
  nowMs: () => number,
): Promise<number> {
  const specPath = flagOf(argv, "--spec");
  if (specPath === null) {
    out("replay: failed (usage: --mode cortex-prereg --spec <file.json>)");
    return 2;
  }
  const spec = JSON.parse(readFileSync(specPath, "utf8")) as PreregSpec & {
    readonly passportsAt: string;
    readonly placeboWindow: { readonly from: string; readonly to: string };
  };
  const placebo = argv.includes("--placebo");
  const url = env.TURSO_MAIN_URL;
  const token = env.TURSO_MAIN_TOKEN;
  if (!has(url) || (!has(token) && !url.startsWith("file:"))) {
    out("replay: failed (database not configured)");
    return 1;
  }
  const open = deps.openDb ?? ((u, t) => scriptDb({ url: u, token: t }));
  const db = withReadRetry(open(url, has(token) ? token : undefined));
  const tag = `replay ${PREREG_MODE}${placebo ? " (placebo)" : ""}`;
  try {
    const window = placebo ? spec.placeboWindow : spec.window;
    const hMax = Math.max(...spec.measures.map((m) => m.horizon));
    const params = deps.params ?? (await loadAgentParams(db).catch(() => defaultAgentParams()));
    if (deps.prepareSnapshot === undefined) {
      out("replay: failed (no snapshot source)");
      return 1;
    }
    const bytes = await deps.prepareSnapshot({
      from: addYears(window.from, -PREREG_WARMUP_YEARS),
      to: marketDate(new Date(nowMs()), MARKET_TZ),
    });
    const world = new SnapshotWorld(loadSnapshot(bytes), { params, tierSource: "bars" });
    const nights = world.sessions.filter((d) => d >= window.from && d <= window.to);
    if (nights.length === 0) {
      out(`${tag}: failed (no sessions in the window)`);
      return 1;
    }
    const divDir = flagOf(argv, "--dividends-dir");
    const dividends =
      divDir === null
        ? new Map<string, CorpActionRecord[]>()
        : loadDerivedDividends(divDir.split(","), addYears(window.from, -PREREG_WARMUP_YEARS))
            .byCode;
    const ids = placebo ? [PLACEBO_BASE] : spec.measures.map((m) => m.angleId);
    const source = await snapshotFeatureSource({
      db,
      world,
      params,
      market: MARKET,
      firstNight: nights[0]!,
      tally: newCortexTally(),
      trial: true,
      extraCorpActions: dividends,
      shadowTrial: ids,
      passportsAt: spec.passportsAt,
    });
    // the outcome series of every code liquid on some night of the window
    const liquidOn = (d: string): string[] =>
      [...world.warmTiersOn(d)].filter(([, t]) => t === "U1" || t === "U2").map(([c]) => c);
    const codes = new Set<string>();
    for (const d of nights) for (const c of liquidOn(d)) codes.add(c);
    const sIdx = new Map(world.sessions.map((d, i) => [d, i] as const));
    const lastNeeded =
      world.sessions[Math.min(world.sessions.length - 1, sIdx.get(nights.at(-1)!)! + hMax)]!;
    const outcome = world.outcomeBarsOf([...codes].sort(), nights[0]!, lastNeeded, dividends);
    const at = new Map<string, Map<string, { c: number; seg: number }>>();
    for (const [c, list] of outcome)
      at.set(c, new Map(list.map((b) => [b.d, { c: b.c, seg: b.seg ?? 0 }])));
    const fwd = (code: string, d: string, h: number): number | null => {
      const i = sIdx.get(d);
      const to = i === undefined ? undefined : world.sessions[i + h];
      const m = at.get(code);
      const a = m?.get(d);
      const b = to === undefined ? undefined : m?.get(to);
      return a === undefined || b === undefined || a.seg !== b.seg ? null : b.c / a.c - 1;
    };
    const measures: readonly PreregMeasure[] = placebo
      ? [
          { angleId: PLACEBO_RANDOM, horizon: PLACEBO_HORIZON, orientation: 1 },
          { angleId: PLACEBO_SHUFFLE, horizon: PLACEBO_HORIZON, orientation: 1 },
        ]
      : spec.measures;
    const obs = new Map<string, NightObs[]>(measures.map((m) => [m.angleId, []]));
    const tops = new Map<string, Map<string, Set<string>>>(
      measures.map((m) => [m.angleId, new Map()]),
    );
    let computed = 0;
    for (const d of nights) {
      const night = await source(d);
      if (night === null) continue;
      computed += 1;
      const liquid = new Set(liquidOn(d));
      const valuesOf = (id: string): Map<string, number> => {
        const m = new Map<string, number>();
        for (const r of night.rows) {
          if (!liquid.has(r.code)) continue;
          const v = r.features[id] ?? r.features[`trial:${id}`];
          if (typeof v === "number" && Number.isFinite(v)) m.set(r.code, v);
        }
        return m;
      };
      const regime = world.warmRegimeBefore(d) ?? "unknown";
      for (const m of measures) {
        let values: Map<string, number>;
        if (m.angleId === PLACEBO_RANDOM) {
          values = new Map([...liquid].map((c) => [c, hashUnit(`${c}|${d}`)]));
        } else if (m.angleId === PLACEBO_SHUFFLE) {
          const base = [...valuesOf(PLACEBO_BASE)].sort((a, b) => (a[0] < b[0] ? -1 : 1));
          const vs = base.map(([, v]) => v);
          const prng = scopedPrng(`placebo-shuffle|${d}`);
          for (let i = vs.length - 1; i > 0; i--) {
            const j = belowInt(prng, i + 1);
            [vs[i], vs[j]] = [vs[j]!, vs[i]!];
          }
          values = new Map(base.map(([c], i) => [c, vs[i]!]));
        } else values = valuesOf(m.angleId);
        const returns = new Map<string, number>();
        for (const c of values.keys()) {
          const r = fwd(c, d, m.horizon);
          if (r !== null) returns.set(c, r);
        }
        const i = sIdx.get(d)!;
        const prevD = world.sessions[i - m.horizon];
        const prevTop = prevD === undefined ? null : (tops.get(m.angleId)!.get(prevD) ?? null);
        const o = nightObservation(values, returns, prevTop, {
          orientation: m.orientation,
          winsorQ: spec.winsorQ,
          minCodes: spec.minCodes,
          cost: spec.costRoundTrip,
        });
        if (o === null) continue;
        tops.get(m.angleId)!.set(d, o.top);
        obs.get(m.angleId)!.push({ d, regime, ...o.obs });
      }
    }
    out(
      `${tag}: spec=${spec.id} window=${window.from}..${window.to} sessions=${nights.length} computed=${computed}`,
    );
    if (placebo) {
      let ok = true;
      for (const m of measures) {
        const list = obs.get(m.angleId)!;
        const nw = neweyWest(
          list.map((x) => x.grossMoney),
          m.horizon - 1,
        );
        const icNw = neweyWest(
          list.map((x) => x.ic),
          m.horizon - 1,
        );
        const hit =
          list.length === 0 ? null : list.filter((x) => x.grossMoney > 0).length / list.length;
        const pass =
          nw !== null &&
          Math.abs(nw.t) <= PLACEBO_MAX_T &&
          icNw !== null &&
          Math.abs(icNw.t) <= PLACEBO_MAX_T;
        ok &&= pass;
        out(
          `${tag}: placebo ${m.angleId} nights=${list.length} top_bp=${fmt(nw === null ? null : nw.mean * BP)} top_t=${fmt(nw?.t)} ic=${fmt(icNw?.mean)} ic_t=${fmt(icNw?.t)} hit=${fmt(hit)} ${pass ? "ok" : "FAIL"}`,
        );
      }
      out(`${tag}: placebo ${ok ? "passed" : "FAILED"}`);
      return ok ? 0 : 1;
    }
    const verdicts = preregVerdicts(spec, obs);
    for (const v of verdicts) {
      out(
        `${tag}: verdict ${v.angleId} h=${v.horizon} pass=${v.pass ? 1 : 0} failed=${v.failed.join(",") || "none"} nights=${v.nights} df=${v.df} ic=${fmt(v.meanIc)} t=${fmt(v.t)} p=${fmt(v.p)} p_bh=${fmt(v.adjustedP)} eras=${v.eraIc.map((e) => `${e.label}:${fmt(e.mean)}`).join(";")} money_bp=${fmt(v.moneyMean === null ? null : v.moneyMean * BP)} money_t=${fmt(v.moneyT)} money_eras=${v.moneyErasPositive} turnover=${fmt(v.meanTurnover)} regimes=${v.regimes.map((r) => `${r.regime}:${r.nights}:${fmt(r.t)}`).join(";")}`,
      );
    }
    const outPath = flagOf(argv, "--out");
    if (outPath !== null)
      writeFileSync(outPath, JSON.stringify({ spec: spec.id, verdicts }, null, 2));
    out(
      `${tag}: passed=${
        verdicts
          .filter((v) => v.pass)
          .map((v) => v.angleId)
          .join(",") || "none"
      }`,
    );
    return 0;
  } catch (e) {
    out(`${tag}: failed (${e instanceof Error ? e.message : "unexpected error"})`);
    return 1;
  } finally {
    db.close();
  }
}

/** D-1905 placebo: a score with no information (a hash of code and night, uniform on [0, 1)). */
function hashUnit(s: string): number {
  let h = 2166136261; // threshold-ok: FNV-1a offset basis
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); // threshold-ok: FNV-1a prime
  return (h >>> 0) / 4294967296; // threshold-ok: 2^32, to a unit interval
}

/** True when the local date YYYY-MM-DD is a Sunday. */
const isSunday = (d: string): boolean => new Date(`${d}T00:00:00Z`).getUTCDay() === 0;

/** D-1915: the second calculation of the last night's picks, as one log line. Never throws. */
async function parityLine(db: Client, params: AgentParams, now: string): Promise<string> {
  try {
    const calendar = await loadCalendar(db, MARKET);
    const r = await runPicksParity(db, { market: MARKET, params, calendar, now });
    return r.state === "stored"
      ? `picks-parity ${r.d}: checked=${r.checked} mismatched=${r.mismatched}`
      : `picks-parity: ${r.state}`;
  } catch (error) {
    return `picks-parity: failed (${errorNote(error)})`;
  }
}

async function ping(db: Client, sleep: (ms: number) => Promise<void>): Promise<void> {
  for (let i = 1; ; i += 1) {
    try {
      await db.execute("SELECT 1");
      return;
    } catch (e) {
      if (i >= PING_TRIES) throw e;
      await sleep(1000 * i); // threshold-ok: back-off between reconnect attempts
    }
  }
}

/**
 * D-198: a network error (fetch failed, a dropped socket) has only Node frames; its cause carries a
 * fixed code such as ECONNRESET or UND_ERR_SOCKET, which says what happened without any data.
 */
export function causeCode(e: unknown): string {
  const cause = e instanceof Error ? (e.cause as { code?: unknown } | undefined) : undefined;
  const code = typeof cause === "object" && cause !== null ? cause.code : undefined;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(code) ? ` cause=${code}` : ""; // threshold-ok: code width
}

export { budgetFor, runIdOf };

// ---- local null / injected checks (no database, no data repo) -----------------------------------------------------

/**
 * `nullRuns --kind null|injected [--runs N] [--snapshot <file>]`: prints the AT-17 size or detection
 * report as aggregates (B = bootstrap_size_check_replications). Without --snapshot the rows are
 * synthetic and public. Exit 0 when the check passes, 1 when not, 2 usage.
 */
export async function nullRunsMain(
  argv: readonly string[],
  deps: {
    out?: (line: string) => void;
    nowMs?: () => number;
    readFile?: (p: string) => Uint8Array;
  } = {},
): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const nowMs = deps.nowMs ?? (() => Date.now());
  const kind = flagOf(argv, "--kind");
  if (kind !== "null" && kind !== "injected") {
    out("nullRuns: failed (usage: --kind null|injected [--runs N] [--snapshot FILE])");
    return 2;
  }
  const runs = Number(flagOf(argv, "--runs") ?? (kind === "null" ? 2000 : 30)); // threshold-ok: default replay run counts, design 4.9 / AT-17 (null 2000, injected 30)
  if (!Number.isInteger(runs) || runs < 1) {
    out("nullRuns: failed (bad argument)");
    return 2;
  }
  const snap = flagOf(argv, "--snapshot");
  const t0 = nowMs();
  const bytes = snap !== null && deps.readFile !== undefined ? deps.readFile(snap) : null;
  const o = runReplay({
    mode: kind,
    d: marketDate(new Date(nowMs()), MARKET_TZ),
    params: defaultAgentParams(),
    commitSha: "0000000000000000000000000000000000000000",
    nodeVersion: process.version,
    snapshotBytes: bytes,
    nullRuns: runs,
    synthetic: bytes === null,
    now: nowMs,
    budgetMinutes: Number.MAX_SAFE_INTEGER,
  });
  const minutes = (nowMs() - t0) / 60_000; // threshold-ok: ms per minute
  const s = o.size;
  if (kind === "null" && s !== null) {
    const lv = s.levels
      .map((l) => `${l.level}:${l.rejections}/${s.n}[${l.lo},${l.hi}]${l.within ? "" : "!"}`)
      .join(" ");
    const ex = s.extrapolated.map((e) => `${e.level.toFixed(6)}:${e.rate.toFixed(5)}`).join(" ");
    out(
      `nullRuns null: n=${s.n} rejections ${lv} ks_p=${s.uniformity.p.toFixed(4)} extrapolated ${ex} pass=${s.pass} minutes=${minutes.toFixed(2)}`,
    );
    return s.pass ? 0 : 1;
  }
  const det = o.stats.find((x) => x.scope === "injected" && x.metric === "detection");
  const com = o.stats.find((x) => x.scope === "injected" && x.metric === "committed_seed");
  const d =
    det === undefined
      ? null
      : (JSON.parse(det.value_json) as { rate: number; pass: boolean; n: number });
  const c = com === undefined ? null : (JSON.parse(com.value_json) as { p: number; level: number });
  out(
    `nullRuns injected: detection_rate=${d?.rate} n=${d?.n} committed_p=${c?.p} level=${c?.level} minutes=${minutes.toFixed(2)}`,
  );
  return d?.pass === true && c !== null && c.p <= c.level ? 0 : 1;
}
