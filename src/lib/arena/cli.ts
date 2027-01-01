// Command-line entry points of the daily orchestrator (M3 T10). Bundled and run by
// scripts/arena/close-books.mjs (the GitHub Actions job `arena-close.yml`) and
// scripts/arena/replay.mjs (a replay into a local file); this module holds all the logic so the
// tests can call it directly.
//
//   close-books [--date YYYY-MM-DD] [--wait-minutes N] [--max-sessions N] [--replay]
//   close-books --kill market_off [--market <CODE>] [--date YYYY-MM-DD]   (the rollback kill, M20 D-1101: closes every
//                open book of a market in rollback at the open, then disables it; src/lib/arena/kill.ts)
//   signals [--date YYYY-MM-DD [--rerun]] [--wait-minutes N] [--replay] [--phase 2b|3|learn|words|all|core|after]
//   D-1853: `--rerun` (the workflow input `date`, the Owner rerunning a missed night) refuses any date
//   but the latest session on or before today, before any write (`rerunRefusal`).
//   D-1847: `core` = 2b then 3 (as in `all`), `after` = learn then words (as in `all`); the nightly
//   orchestrator runs core -> picks -> after so the picks never wait behind the learning stages.
//                (batch 2b, M4 T8; batch 3, T15; then A6 `learn` and the `words` text, M6 T11; all = in that order)
//   replay --db file:<path> --from YYYY-MM-DD --to YYYY-MM-DD [--market <CODE>]
//
// env: TURSO_MAIN_URL, TURSO_MAIN_TOKEN, COMMIT_SHA (optional), GITHUB_OUTPUT (optional).
// Output: statuses and counts only. Never a row, a code, a URL, a token or a driver error.
// Exit codes: 0 success / expected skip, 1 failed (or Batch 1 still missing after the wait),
// 2 usage.
//
// Batch 2a runs as soon as Batch 1 has written D's completion marker (design 4.1). If Batch 1 is
// late the job waits (`--wait-minutes`, default 20) and then fails visibly; it never closes the
// books on a stale ledger. A missed earlier session is caught up first, oldest first.
import { appendFileSync } from "node:fs";
import type { Client } from "@libsql/client";
import { scriptDb } from "@/lib/db/scriptClient.mjs";
import { addDays, marketDate, sessionsBetween } from "@/lib/data/calendar";
import { signalsDay, type SignalsResult } from "@/lib/agents/batch2b";
import { reviewDay, type ReviewResult } from "@/lib/agents/batch3";
import { loadAgentParams, type AgentParams } from "@/lib/agents/params";
import { decisionCutoffUtc } from "@/lib/agents/decisionView";
import { waitForCutoffPoll } from "@/lib/sentinel/cutoffPoll";
import { learnDay, type LearnResult } from "@/lib/learning/learnStage";
import { wordsDay, type WordsLlm, type WordsResult } from "@/lib/learning/wordsStage";
import { readLiveRoles } from "@/lib/llm/factory";
import { nightlyLlm } from "@/lib/llm/nightlyLlm";
import {
  ARENA_JOB,
  closeBooksDay,
  closeBooksKey,
  loadCalendar,
  recordCatchUpCapped,
  type CloseBooksResult,
} from "./closeBooks";
import { loadProfile } from "@/lib/market/profile";
import { closeBooksKill, KILL_REASON } from "./kill";
import { resolveCliMarket } from "./marketFlag";
import { replaySessions } from "./replay";

const DEFAULT_WAIT_MINUTES = 20;
const POLL_MS = 30_000;
const DEFAULT_MAX_SESSIONS = 10;

const has = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

function flag(args: readonly string[], name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 && has(args[i + 1]) ? args[i + 1] : null;
}

/**
 * D-1853: the Owner's manual rerun of a missed night (`arena-signals.yml` input `date`, passed as
 * `--date D --rerun`). Batch 2b decides ONE session and never a past one, because its orders would
 * be filled after the fact. So a rerun may only name the latest session on or before today in the
 * market's zone: a Friday decided on the Saturday is allowed; a Thursday decided after Friday has
 * traded is not. Returns the refusal reason, or null when the date may be decided.
 */
// A string, not a regex literal: the no-float-money check reads `/` outside rational.ts as division.
const ISO_DATE = new RegExp("^\\d{4}-\\d{2}-\\d{2}$");

export function rerunRefusal(
  date: string | null,
  today: string,
  calendar: Parameters<typeof sessionsBetween>[2],
): string | null {
  if (date === null || !ISO_DATE.test(date) || Number.isNaN(Date.parse(date)))
    return "--rerun needs --date YYYY-MM-DD";
  if (date > today) return "rerun date is in the future";
  if (date < today && sessionsBetween(addDays(date, 1), today, calendar).length > 0)
    return "rerun date is not the latest session (a later session has traded)";
  return null;
}

export type CliDeps = {
  /** Test seam: the routers of the `words` phase (default: rules-only, no provider; LLM-040). */
  readonly wordsLlm?: (ctx: {
    db: Client;
    params: AgentParams;
    kbVersion: string;
    liveRoles?: readonly string[] | null;
  }) => WordsLlm;
  readonly openDb?: (url: string, token: string | undefined) => Client;
  readonly nowMs?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly out?: (line: string) => void;
};

function defaults(deps: CliDeps) {
  return {
    openDb:
      deps.openDb ??
      ((url: string, authToken: string | undefined) =>
        scriptDb({ url, token: authToken, intMode: "bigint" })),
    nowMs: deps.nowMs ?? (() => Date.now()),
    sleep: deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
    out: deps.out ?? ((line: string) => console.log(line)),
  };
}

function summary(r: CloseBooksResult): string {
  const why = r.reason === null ? "" : ` (${r.reason})`;
  return (
    `arena-2a ${r.market} ${r.d}: ${r.status}${why} cohorts=${r.closed.length}` +
    ` failed=${r.failed.length} frozen=${r.frozen.length} terminal=${r.terminal.length}` +
    ` fills=${r.stats.fills} navDays=${r.stats.navDays}`
  );
}

async function hasMarker(db: Client, market: string, d: string): Promise<boolean> {
  const rs = await db.execute({
    sql: "SELECT 1 FROM completion_marker WHERE market = ? AND d = ? AND kind = 'data'",
    args: [market, d],
  });
  return rs.rows.length > 0;
}

/** Last session with a successful batch 2a (the record's scheduled_for), or null. */
async function lastClosed(db: Client, market: string): Promise<string | null> {
  const rs = await db.execute({
    sql: `SELECT MAX(scheduled_for) AS d FROM run_record
          WHERE job = ? AND market = ? AND status = 'success'`,
    args: [ARENA_JOB, market],
  });
  const d = rs.rows.length === 0 ? null : rs.rows[0].d;
  return d === null || d === undefined ? null : String(d);
}

export async function closeBooksMain(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps: CliDeps = {},
): Promise<number> {
  if (argv.includes("--kill")) return killMain(argv, env, deps);
  const { openDb, nowMs, sleep, out } = defaults(deps);
  const replay = argv.includes("--replay");
  const url = env.TURSO_MAIN_URL;
  const token = env.TURSO_MAIN_TOKEN;
  if (!has(url) || (!has(token) && !url.startsWith("file:"))) {
    out("arena-2a: failed (database not configured)");
    return 1;
  }
  // D-066 / BLD-024: a replay writes arena tables of a data_only market, so it may only ever
  // run against a local file, never a remote (production) database.
  if (replay && !url.startsWith("file:")) {
    out("arena-2a: refused (--replay needs a local file: database)");
    return 2;
  }
  const waitMinutes = Number.parseInt(flag(argv, "--wait-minutes") ?? "", 10);
  const maxSessions = Number.parseInt(flag(argv, "--max-sessions") ?? "", 10);
  const wait =
    Number.isInteger(waitMinutes) && waitMinutes >= 0 ? waitMinutes : DEFAULT_WAIT_MINUTES;
  const cap =
    Number.isInteger(maxSessions) && maxSessions >= 1 ? maxSessions : DEFAULT_MAX_SESSIONS;
  const date = flag(argv, "--date");
  let db: Client;
  try {
    db = openDb(url, has(token) ? token : undefined);
  } catch {
    out("arena-2a: failed (cannot open database)");
    return 1;
  }
  let exit = 0;
  const lines: string[] = [];
  try {
    const chosen = await resolveCliMarket(db, argv);
    if (!chosen.ok) {
      out(`arena-2a: ${chosen.line}`);
      return 2;
    }
    const market = chosen.market;
    const tz = (await loadProfile(db, market)).tz!;
    const target = date ?? marketDate(new Date(nowMs()), tz);
    const calendar = await loadCalendar(db, market);
    const done = await lastClosed(db, market);
    let sessions =
      done === null || done >= target
        ? [target]
        : sessionsBetween(addDays(done, 1), target, calendar);
    if (sessions.length === 0) sessions = [target];
    // R3-I5 (D-821): the ledger closes in order, so a gap longer than the cap keeps the OLDEST sessions (the
    // newest-first slice used before made the first kept session fail the previous-session guard). The rest
    // wait for the next dispatch; the run says so and exits 1 so the Owner sees that the target is still open.
    const capped = sessions.length > cap ? sessions.length - cap : 0;
    if (capped > 0) sessions = sessions.slice(0, cap);
    const mode = await db.execute({
      sql: "SELECT mode FROM market WHERE code = ?",
      args: [market],
    });
    const writes = mode.rows.length > 0 && (String(mode.rows[0].mode) === "full" || replay);
    for (const d of sessions) {
      const isTarget = d === target;
      // Batch 1 late: wait for the target's marker only when this run could actually write
      if (writes && isTarget) {
        const deadline = nowMs() + wait * 60_000;
        while (!(await hasMarker(db, market, d)) && nowMs() < deadline) await sleep(POLL_MS);
      }
      const result = await closeBooksDay(db, {
        market: market,
        d,
        replay,
        strictCalendar: !replay, // D-711
        calendar,
        now: () => new Date(nowMs()).toISOString(),
        commitSha: has(env.COMMIT_SHA) ? env.COMMIT_SHA : undefined,
        notify: { env },
      });
      out(summary(result));
      lines.push(`status=${result.status}`);
      if (result.status === "failed") {
        exit = 1;
        break;
      }
      if (result.status === "skipped" && result.reason === "no_completion_marker") {
        // an older session without Batch 1 data blocks the later ones (the ledger closes in order)
        exit = 1;
        break;
      }
    }
    if (capped > 0 && exit === 0) {
      out(
        `arena-2a: capped at ${cap} sessions per run; ${capped} more still to close, oldest first: dispatch Arena close again`,
      );
      // R4-I3 (D-833): a record, so System Health shows the open target without GitHub
      if (!replay) {
        await recordCatchUpCapped(db, {
          market: market,
          d: target,
          closed: sessions.length,
          remaining: capped,
          now: new Date(nowMs()).toISOString(),
          commitSha: has(env.COMMIT_SHA) ? env.COMMIT_SHA : undefined,
        });
      }
      exit = 1;
    }
  } catch (error) {
    // Never print a driver error message: it can carry the database URL. The class name is safe.
    out(`arena-2a: failed (unexpected error ${error instanceof Error ? error.name : "unknown"})`);
    exit = 1;
  } finally {
    db.close();
  }
  if (has(env.GITHUB_OUTPUT) && lines.length > 0) {
    appendFileSync(env.GITHUB_OUTPUT, `${lines[lines.length - 1]}\n`);
  }
  return exit;
}

/**
 * `close-books --kill market_off` (M20 S1, D-1101): the rollback kill. Refused unless the value is `market_off`, never
 * with `--replay`, and only against a market the resolver accepts (enabled: a market in rollback still is). Exit 0 when
 * the books are closed and the market disabled (or the run is an expected skip), 1 when a position could not be sold,
 * 2 on a usage error.
 */
export async function killMain(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps: CliDeps = {},
): Promise<number> {
  const { openDb, nowMs, out } = defaults(deps);
  if (flag(argv, "--kill") !== KILL_REASON || argv.includes("--replay")) {
    out(`arena-kill: refused (usage: --kill ${KILL_REASON}, never with --replay)`);
    return 2;
  }
  const url = env.TURSO_MAIN_URL;
  const token = env.TURSO_MAIN_TOKEN;
  if (!has(url) || (!has(token) && !url.startsWith("file:"))) {
    out("arena-kill: failed (database not configured)");
    return 1;
  }
  let db: Client;
  try {
    db = openDb(url, has(token) ? token : undefined);
  } catch {
    out("arena-kill: failed (cannot open database)");
    return 1;
  }
  let exit = 0;
  try {
    const chosen = await resolveCliMarket(db, argv);
    if (!chosen.ok) {
      out(`arena-kill: ${chosen.line}`);
      return 2;
    }
    const market = chosen.market;
    const tz = (await loadProfile(db, market)).tz!;
    const d = flag(argv, "--date") ?? marketDate(new Date(nowMs()), tz);
    const r = await closeBooksKill(db, {
      market,
      d,
      now: () => new Date(nowMs()).toISOString(),
      commitSha: has(env.COMMIT_SHA) ? env.COMMIT_SHA : undefined,
      notify: { env },
    });
    const why = r.reason === null ? "" : ` (${r.reason})`;
    out(
      `arena-kill ${market} ${d}: ${r.status}${why} sold=${r.sold} sleeve=${r.sleeveClosed} cancelled=${r.cancelled}` +
        ` open=${r.basis.open} lastClose=${r.basis.lastClose} remaining=${r.remaining} disabled=${r.disabled}`,
    );
    if (r.status === "failed") exit = 1;
    if (has(env.GITHUB_OUTPUT))
      appendFileSync(
        env.GITHUB_OUTPUT,
        `status=${r.status}
`,
      );
  } catch (error) {
    out(`arena-kill: failed (unexpected error ${error instanceof Error ? error.name : "unknown"})`);
    exit = 1;
  } finally {
    db.close();
  }
  return exit;
}

export async function replayMain(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps: CliDeps = {},
): Promise<number> {
  const { openDb, nowMs, out } = defaults(deps);
  const url = flag(argv, "--db") ?? env.TURSO_MAIN_URL;
  const from = flag(argv, "--from");
  const to = flag(argv, "--to");
  if (!has(url) || from === null || to === null) {
    out("arena-replay: failed (usage: --db file:<path> --from YYYY-MM-DD --to YYYY-MM-DD)");
    return 2;
  }
  if (!url.startsWith("file:")) {
    out("arena-replay: refused (a replay runs against a local file: database only)");
    return 2;
  }
  const db = openDb(url, undefined);
  try {
    const chosen = await resolveCliMarket(db, argv);
    if (!chosen.ok) {
      out(`arena-replay: ${chosen.line}`);
      return 2;
    }
    const market = chosen.market;
    const results = await replaySessions(db, {
      market,
      from,
      to,
      now: () => new Date(nowMs()).toISOString(),
    });
    const by: Record<string, number> = {};
    for (const r of results) by[r.status] = (by[r.status] ?? 0) + 1;
    out(
      `arena-replay ${market} ${from}..${to}: sessions=${results.length} ` +
        Object.entries(by)
          .sort()
          .map(([k, v]) => `${k}=${v}`)
          .join(" "),
    );
    return results.some((r) => r.status === "failed") ? 1 : 0;
  } catch (error) {
    out(
      `arena-replay: failed (unexpected error ${error instanceof Error ? error.name : "unknown"})`,
    );
    return 1;
  } finally {
    db.close();
  }
}

function signalsSummary(r: SignalsResult): string {
  const why = r.reason === null ? "" : ` (${r.reason})`;
  const s = r.stats;
  return (
    `arena-2b ${r.market} ${r.d}: ${r.status}${why} cohorts=${s.cohorts} signals=${s.signals}` +
    ` orders=${s.orders} rejected=${s.rejected} exits=${s.exits} stopLevels=${s.stopLevels}` +
    ` controls=${s.controls} skips=${s.skips}`
  );
}

function reviewSummary(r: ReviewResult): string {
  const why = r.reason === null ? "" : ` (${r.reason})`;
  const s = r.stats;
  const l = s.ledger;
  return (
    `arena-3 ${r.market} ${r.d}: ${r.status}${why} rowsOpened=${l?.opened ?? 0} rowsClosed=${l?.closed ?? 0}` +
    ` controlRows=${l?.controlRows ?? 0} cohorts=${s.cohorts} statRows=${s.statRows}` +
    ` invariantViolations=${s.invariantViolations} killLooks=${s.killLooks} killTriggered=${s.killTriggered}` +
    ` evidenceRows=${s.evidenceRows}`
  );
}

function learnSummary(r: LearnResult): string {
  const why = r.reason === null ? "" : ` (${r.reason})`;
  const s = r.stats;
  return (
    `arena-learn ${r.market} ${r.d}: ${r.status}${why} variant=${s.variant ?? "none"}` +
    ` comparisons=${s.comparisons} lessonsChanged=${s.lessonsChanged}` +
    ` playbookChanges=${s.laneA?.changes ?? 0} injectionEvents=${s.laneA?.injectionEvents ?? 0}` +
    ` planItems=${s.planItems} planReviewed=${s.planReviewed} stepsFailed=${s.stepsFailed.length}` +
    (s.stepNotes.length > 0 ? ` errors=${s.stepNotes.join(",")}` : "") +
    conflictNote(s.attribution?.finalConflicts, s.blocked?.finalConflicts)
  );
}

/** D-1900: final attribution rows the night contradicted (kept as stored): the count and the first one's fields. */
export function conflictNote(
  ...sinks: ({ n: number; first: string | null } | undefined)[]
): string {
  let n = 0;
  let first: string | null = null;
  for (const c of sinks) {
    if (c === undefined) continue;
    n += c.n;
    first ??= c.first;
  }
  return n === 0 ? "" : ` final_conflicts=${n}${first === null ? "" : ` (${first})`}`;
}

function wordsSummary(r: WordsResult): string {
  const why = r.reason === null ? "" : ` (${r.reason})`;
  const s = r.stats;
  return (
    `arena-words ${r.market} ${r.d}: ${r.status}${why} subjects=${s.subjects} worded=${s.worded}` +
    ` deferred=${s.deferred} reserved=${s.reservedTokens} narrative=${s.narrative ?? "none"}`
  );
}

/**
 * The words phase's routers from the nightly seam (D-1445, D-1460): rules-only unless `llm_live_roles` (read once before the
 * phase, `ctx.liveRoles`) lists a role whose bake-off passed and whose key is present; an unreadable list is rules-only (LLM-040).
 */
function nightWordsLlm(ctx: {
  db: Client;
  params: AgentParams;
  kbVersion: string;
  liveRoles?: readonly string[] | null;
}): WordsLlm {
  const night = nightlyLlm(ctx);
  return {
    r5Router: night.routerFor("R5"),
    providers: night.providers,
    routerFor: () => night.routerFor("R3"),
    store: night.store,
  };
}

async function hasClosedBooks(db: Client, market: string, d: string): Promise<boolean> {
  const rs = await db.execute({
    sql: `SELECT 1 FROM run_record WHERE concurrency_key = ? AND status IN ('success', 'degraded')`,
    args: [closeBooksKey(market, d)],
  });
  return rs.rows.length > 0;
}

/**
 * Batch 2b "signals and orders" for ONE session (M4 T8, design 4.1). It waits (default 20 minutes)
 * for batch 2a of the same session, then decides it. There is no catch-up: an order for a past
 * session would be filled after the fact (look-ahead), so a missed session simply has no orders.
 * Statuses and counts only; never a row, a code, a URL, a token or a driver error.
 */
export async function signalsMain(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps: CliDeps = {},
): Promise<number> {
  const { openDb, nowMs, sleep, out } = defaults(deps);
  const replay = argv.includes("--replay");
  const url = env.TURSO_MAIN_URL;
  const token = env.TURSO_MAIN_TOKEN;
  if (!has(url) || (!has(token) && !url.startsWith("file:"))) {
    out("arena-2b: failed (database not configured)");
    return 1;
  }
  if (replay && !url.startsWith("file:")) {
    out("arena-2b: refused (--replay needs a local file: database)");
    return 2;
  }
  const phase = flag(argv, "--phase") ?? "all";
  if (!["2b", "3", "learn", "words", "all", "core", "after"].includes(phase)) {
    out("arena-2b: refused (--phase must be 2b, 3, learn, words, all, core or after)");
    return 2;
  }
  const waitMinutes = Number.parseInt(flag(argv, "--wait-minutes") ?? "", 10);
  const wait =
    Number.isInteger(waitMinutes) && waitMinutes >= 0 ? waitMinutes : DEFAULT_WAIT_MINUTES;
  let db: Client;
  try {
    db = openDb(url, has(token) ? token : undefined);
  } catch {
    out("arena-2b: failed (cannot open database)");
    return 1;
  }
  let exit = 0;
  let last = "";
  let lastReview = "";
  let lastLearn = "";
  let lastWords = "";
  try {
    const chosen = await resolveCliMarket(db, argv);
    if (!chosen.ok) {
      out(`arena-2b: ${chosen.line}`);
      return 2;
    }
    const market = chosen.market;
    const tz = (await loadProfile(db, market)).tz!;
    const d = flag(argv, "--date") ?? marketDate(new Date(nowMs()), tz);
    const calendar = await loadCalendar(db, market);
    if (argv.includes("--rerun")) {
      const why = rerunRefusal(flag(argv, "--date"), marketDate(new Date(nowMs()), tz), calendar);
      if (why !== null) {
        out(`arena-2b: refused (${why})`);
        return 2;
      }
    }
    const mode = await db.execute({
      sql: "SELECT mode FROM market WHERE code = ?",
      args: [market],
    });
    const writes = mode.rows.length > 0 && (String(mode.rows[0].mode) === "full" || replay);
    // D-1847: `core` is the 2b -> 3 half of `all`, `after` its learn -> words half
    const chain = phase === "all" || phase === "core";
    const tail = phase === "all" || phase === "after";
    let runReview = phase === "3";
    if (phase === "2b" || chain) {
      if (writes) {
        const deadline = nowMs() + wait * 60_000;
        while (!(await hasClosedBooks(db, market, d)) && nowMs() < deadline) await sleep(POLL_MS);
        // GL-05: then the "first completed poll after the cut-off" marker, at most 4 minutes (bounded,
        // never past cut-off + 4 min). A missing marker never stalls the night: signalsDay records
        // `cutoff_poll_missing` on the run and the announcements are bounded at cut-off + 4 min.
        if (!replay) {
          let found = false;
          try {
            found = await waitForCutoffPoll(db, {
              market: market,
              d,
              cutoffIso: decisionCutoffUtc(d, (await loadAgentParams(db)).decisionCutoff),
              nowMs,
              sleep,
            });
          } catch {
            // the wait is best effort: never a reason to stop the night
          }
          if (!found) out("arena-2b: cut-off poll marker missing after the wait; going on");
        }
      }
      const result = await signalsDay(db, {
        market: market,
        d,
        replay,
        // D-1856: only the Owner's dated rerun (checked by rerunRefusal above) reads late bars
        rerun: argv.includes("--rerun"),
        strictCalendar: !replay, // D-711
        calendar,
        now: () => new Date(nowMs()).toISOString(),
        commitSha: has(env.COMMIT_SHA) ? env.COMMIT_SHA : undefined,
        onTiming: (stage, ms, note) =>
          out(
            `arena-2b ${market} ${d}: stage=${stage} ms=${ms}${note === undefined ? "" : ` ${note}`}`,
          ),
      });
      out(signalsSummary(result));
      last = `status=${result.status}`;
      if (result.status === "failed") exit = 1;
      // D-1901: a lost Cortex night fails the job (red run, the 19:00 fixer sees it); batch 3 and the
      // picks still run, the exit code is decided at the end
      if (result.cortexFailed === true) {
        out(
          `arena-2b ${market} ${d}: failed (cortex stage: no Cortex night saved) error=${result.cortexNote ?? "unknown"}`,
        );
        exit = 1;
      }
      // 2a missing after the wait: a visible failure, never orders on a stale ledger
      if (result.status === "skipped" && result.reason === "no_2a_success") exit = 1;
      // M18 (D-1782): after 18:40 the night is recorded degraded `late_2a`: just as visible, and 2b decided nothing
      const late2a = result.status === "degraded" && result.reason === "late_2a";
      if (late2a) exit = 1;
      // batch 3 follows 2b back-to-back (design 4.1), unless 2b failed or never had its inputs
      runReview =
        chain &&
        !late2a &&
        (result.status === "success" ||
          result.status === "degraded" ||
          result.status === "already_done");
    }
    if (runReview) {
      const review = await reviewDay(db, {
        market: market,
        d,
        replay,
        strictCalendar: !replay, // D-711
        calendar,
        now: () => new Date(nowMs()).toISOString(),
        commitSha: has(env.COMMIT_SHA) ? env.COMMIT_SHA : undefined,
        // D-105 / M8 T5: a ledger-invariant violation opens an S1 incident; with the Resend
        // variables in the job env it is also emailed, without them it is recorded only.
        notify: { env },
        onStage: (stage, ms, note) =>
          out(
            `arena-3 ${market} ${d}: stage=${stage} ms=${ms}${note === undefined ? "" : ` ${note}`}`,
          ),
      });
      out(reviewSummary(review));
      lastReview = `review=${review.status}`;
      if (review.status === "failed") exit = 1;
      // 2b missing (phase 3 alone): a visible failure, never numbers on a day without signals
      if (review.status === "skipped" && review.reason === "no_2b_success") exit = 1;
    }
    // A6 `learn` and the `words` text follow back-to-back (M6 T11, design 4.1). In `all` they run
    // whatever became of the phases before (a missing predecessor makes their output partial, AGT-050),
    // but not at all in data-only mode: there is nothing to learn and the guard would only add noise.
    const nowIso = (): string => new Date(nowMs()).toISOString();
    const commitSha = has(env.COMMIT_SHA) ? env.COMMIT_SHA : undefined;
    if (phase === "learn" || (tail && writes)) {
      const learn = await learnDay(db, {
        market: market,
        d,
        replay,
        calendar,
        now: nowIso,
        commitSha,
        clockMs: nowMs,
      });
      out(learnSummary(learn));
      lastLearn = `learn=${learn.status}`;
      if (learn.status === "failed") exit = 1;
    }
    if (phase === "words" || (tail && writes)) {
      const llm = deps.wordsLlm ?? nightWordsLlm;
      // D-1460: the list is read here, before the synchronous words phase; null (unreadable) keeps every role rules-only.
      const liveRoles = await readLiveRoles(db);
      const words = await wordsDay(db, {
        market: market,
        d,
        replay,
        calendar,
        now: nowIso,
        commitSha,
        llm: (ctx) => llm({ db, ...ctx, liveRoles }),
      });
      out(wordsSummary(words));
      lastWords = `words=${words.status}`;
      if (words.status === "failed") exit = 1;
    }
  } catch (error) {
    out(`arena-2b: failed (unexpected error ${error instanceof Error ? error.name : "unknown"})`);
    exit = 1;
  } finally {
    db.close();
  }
  if (has(env.GITHUB_OUTPUT) && [last, lastReview, lastLearn, lastWords].some((x) => x !== "")) {
    const lines = [last, lastReview, lastLearn, lastWords].filter((x) => x !== "");
    appendFileSync(env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  }
  return exit;
}
