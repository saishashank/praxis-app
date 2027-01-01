// Batch 1 pipeline core (M2 T6): the database side of the end-of-day ingest. Plain ESM + JSDoc so
// the Actions CLI runs it without a build. Pure rules live in ./rules.mjs. The typed facade, the
// spec quotes and the stage list are in ./batch1.ts.
//
// What it writes (BLD-024 data-only mode): `universe_snapshot`, `price_bar`, `bar_refetch`,
// `completion_marker`, `ingest_cursor` (refetch hash only) and its own `run_record`. Nothing else.
// Every data write is `INSERT ... ON CONFLICT DO NOTHING` (DAT-003, D-058): a re-run never
// duplicates and never overwrites; price_bar is first-seen immutable (DAT-002).
// Errors surface only as a stage name plus a fixed short text: never a driver message, URL, token
// or data row (SEC-110 b). Row counts only.
import {
  BACKFILL_WRITE_CAP_MONTH,
  BarsFormatError,
  compareBar,
  isRealDate,
  isValidCode,
  LOOKBACK_DAYS,
  MARKET,
  MAX_DATES_PER_RUN,
  monthBoundsUtc,
  parseBarsText,
  planDates,
  previousTradingDay,
  refetchHash,
  rejectSummary,
  SOURCE,
  sydneyDate,
  throttleFrom,
  addDays,
} from "./rules.mjs";
import { corporateActionsHook } from "../corporateActions/engine.mjs";
import { qualityHook, readQualityConfig } from "../quality/engine.mjs";
import { RULES, TIERS } from "../quality/rules.mjs";
import { TIER_RULES, assignTiers, medianMicro } from "../universe/tiers.mjs";
import { INDEX_YAHOO_SYMBOL, parseIndexText, US_INDEX_YAHOO_SYMBOLS } from "../index/indexBars.mjs";
import { parseVendorActionsText } from "../vendorActions/vendorActions.mjs";
import { inputsStage } from "../index/inputsStage.mjs";
import { seedOf } from "../../market/seed/index.mjs";
import { staticProfile } from "../../market/staticProfile.mjs";
import {
  parseShortText,
  planShortDates,
  shortModeAllowsFetch,
  shortSourceMode,
} from "../shortInterest.mjs";

export const JOB = "ingest-batch1";
export const STAGE_NAMES = [
  "calendar",
  "universe",
  "bars",
  "corporate_actions",
  "announcements",
  "macro_and_other",
  "fundamentals",
  "quality",
  "marker",
];
/** Stages 5 and 7 are not built (design section 1); they are recorded as stubs. Stage 6
 * (macro_and_other) carries the index bars and the ASIC short positions since M4 T3. */
const STUB_STAGES = ["announcements", "fundamentals"];
const CALENDAR_BACK_DAYS = 90;
const ROWS_PER_STATEMENT = 100;

export class StageError extends Error {
  /** @param {string} stage @param {string} [detail] */
  constructor(stage, detail) {
    super(detail ? `${stage}: ${detail}` : stage);
    this.name = "StageError";
    this.stage = stage;
  }
}

/** A stage-4 hook that does nothing (tests that need the pipeline without corporate actions). */
export const noopCorporateActionsHook = async () => undefined;

/** A hook that does nothing (tests that need to see the pipeline without stage 8). */
export const noopQualityHook = async () => ({ flags: 0 });

const keyFor = (market, d) => `batch1:${market}:${d}`;

/**
 * @typedef {import("@libsql/client").Client} Client
 * @typedef {{ read: number, written: number }} Io
 */

/** @param {Client} db @param {Io} io */
async function sel(db, io, sql, args = []) {
  const r = await db.execute({ sql, args });
  io.read += r.rows.length;
  return r.rows;
}

/** Multi-row INSERT ... ON CONFLICT DO NOTHING in one atomic batch. Returns rows inserted. */
async function insertRows(db, table, cols, rows) {
  if (rows.length === 0) return 0;
  const ph = `(${cols.map(() => "?").join(",")})`;
  const stmts = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) {
    const slice = rows.slice(i, i + ROWS_PER_STATEMENT);
    stmts.push({
      sql: `INSERT INTO ${table} (${cols.join(",")}) VALUES ${slice.map(() => ph).join(",")} ON CONFLICT DO NOTHING`,
      args: slice.flat(),
    });
  }
  const res = await db.batch(stmts, "write");
  return res.reduce((a, r) => a + r.rowsAffected, 0);
}

async function hasSuccess(db, key) {
  const r = await db.execute({
    sql: "SELECT 1 FROM run_record WHERE concurrency_key = ? AND status = 'success' LIMIT 1",
    args: [key],
  });
  return r.rows.length > 0;
}

async function startRun(db, market, key, date, nowIso, commitSha) {
  const r = await db.execute({
    sql: `INSERT INTO run_record (job, market, concurrency_key, scheduled_for, started_at, status, commit_sha)
          VALUES (?, ?, ?, ?, ?, 'running', ?)`,
    args: [JOB, market, key, date, nowIso, commitSha ?? null],
  });
  return Number(r.lastInsertRowid);
}

async function finishRun(db, id, nowIso, r) {
  const cur = await db.execute({
    sql: "SELECT started_at FROM run_record WHERE id = ?",
    args: [id],
  });
  const duration = Math.max(0, Date.parse(nowIso) - Date.parse(String(cur.rows[0].started_at)));
  await db.execute({
    sql: `UPDATE run_record SET status = ?, ended_at = ?, duration_ms = ?, items_processed = ?,
          rows_read = ?, rows_written = ?, llm_tokens = 0, error_summary = ?, details_json = ?
          WHERE id = ?`,
    args: [
      r.status,
      nowIso,
      duration,
      r.items ?? 0,
      r.rowsRead ?? 0,
      r.rowsWritten ?? 0,
      r.error === undefined ? null : r.error.slice(0, 500),
      r.details === undefined ? null : JSON.stringify(r.details),
      id,
    ],
  });
}

/**
 * GL-01: per code, the previous session's and the day's Yahoo adj_close from the fetched bars,
 * only where both are present and finite and positive (a null adj_close, GL-04, is skipped).
 * @param {{ code: string, date: string, adj_close?: number | null }[]} rows validated bars
 * @param {string} prev previous trading day @param {string} d the day
 * @returns {Record<string, { prevAdj: number, exAdj: number }>}
 */
export function buildAdjClose(rows, prev, d) {
  const ok = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
  const prevBy = new Map();
  for (const r of rows) if (r.date === prev && ok(r.adj_close)) prevBy.set(r.code, r.adj_close);
  /** @type {Record<string, { prevAdj: number, exAdj: number }>} */
  const out = {};
  for (const r of rows) {
    if (r.date !== d || !ok(r.adj_close) || !prevBy.has(r.code)) continue;
    out[r.code] = { prevAdj: prevBy.get(r.code), exAdj: r.adj_close };
  }
  return out;
}

function adjCloseFor(ctx, d) {
  if (!ctx.parsed) return {};
  try {
    return buildAdjClose(ctx.parsed.rows, previousTradingDay(d, ctx.calRows), d);
  } catch {
    return {};
  }
}

/** Active codes on date `d` from `instrument` (the only universe source in T6). */
async function loadUniverse(db, io, market, d) {
  const rows = await sel(
    db,
    io,
    `SELECT code FROM instrument WHERE market = ? AND (listed_on IS NULL OR listed_on <= ?)
     AND (delisted_on IS NULL OR delisted_on > ?) ORDER BY code`,
    [market, d, d],
  );
  const all = rows.map((r) => String(r.code));
  const codes = all.filter(isValidCode);
  return { codes, excluded: all.length - codes.length };
}

/**
 * Throttle for the Python fetch step from the Owner-editable config (decision 8), validated
 * against the bounds; absent or invalid values fall back to the defaults.
 * @param {Client} db
 */
export async function readThrottle(db) {
  const get = async (key) => {
    const r = await db.execute({
      sql: "SELECT value_json FROM config_version WHERE key = ? AND scope = 'global' ORDER BY id DESC LIMIT 1",
      args: [key],
    });
    if (!r.rows.length) return undefined;
    try {
      return JSON.parse(String(r.rows[0].value_json));
    } catch {
      return undefined;
    }
  };
  return throttleFrom(await get("yahoo_chunk_size"), await get("yahoo_min_gap_s"));
}

/**
 * Steps 1..5 of a run, read-only: market mode, PLT-076 early exit, catch-up plan, source gate and
 * universe. Shared by `prepareBatch1` (decides whether to fetch) and `runBatch1` (decides what to
 * write), so the two can never disagree about the plan.
 * @param {Client} db
 * @param {{ nowMs: number, market?: string, maxDates?: number, lookbackDays?: number }} o
 */
export async function assess(db, o) {
  const market = o.market ?? MARKET;
  const target = sydneyDate(o.nowMs);
  /** @type {Io} */
  const io = { read: 0, written: 0 };
  const base = { target, market, io };

  const mode = await sel(db, io, "SELECT mode FROM market WHERE code = ?", [market]);
  if (!mode.length) return { ...base, kind: "failed", stage: "config", reason: "market_missing" };
  if (String(mode[0].mode) === "off") return { ...base, kind: "skip", reason: "market_off" };

  // PLT-076: first step. A success record for today's key means there is nothing to do.
  if (await hasSuccess(db, keyFor(market, target))) {
    return { ...base, kind: "done", reason: "already_done" };
  }

  const lookback = o.lookbackDays ?? LOOKBACK_DAYS;
  const calRows = (
    await sel(
      db,
      io,
      "SELECT d, kind, confirmed FROM trading_calendar WHERE market = ? AND d >= ? AND d <= ?",
      [market, addDays(target, -(CALENDAR_BACK_DAYS + lookback)), target],
    )
  ).map((r) => ({ d: String(r.d), kind: String(r.kind), confirmed: Number(r.confirmed) }));
  const markerRows = await sel(
    db,
    io,
    `SELECT d FROM completion_marker WHERE market = ? AND kind IN ('data','non-trading')
     AND d >= ? AND d <= ?`,
    [market, addDays(target, -lookback), target],
  );
  const first = await sel(
    db,
    io,
    "SELECT MIN(d) AS d FROM completion_marker WHERE market = ? AND kind IN ('data','non-trading')",
    [market],
  );
  const firstMarker = first[0]?.d == null ? null : String(first[0].d);
  // D-202: the newest bar before the pipeline started (the end of the seeded history)
  const before =
    firstMarker === null
      ? []
      : await sel(db, io, "SELECT MAX(d) AS d FROM price_bar WHERE market = ? AND d < ?", [
          market,
          firstMarker,
        ]);
  const lastBarBefore = before[0]?.d == null ? null : String(before[0].d);
  const plan = planDates({
    lastBarBefore,
    target,
    markers: new Set(markerRows.map((r) => String(r.d))),
    firstMarker,
    rows: calRows,
    strictCalendar: true, // D-711: a weekday with no calendar row is not a session
    maxDates: o.maxDates ?? MAX_DATES_PER_RUN,
    lookbackDays: lookback,
  });
  if (plan.dates.length === 0) {
    if (plan.calendarMissing) return { ...base, kind: "skip", reason: "calendar_missing" };
    return { ...base, kind: "done", reason: "complete" };
  }

  const trading = plan.dates.filter((x) => x.trading);
  if (trading.length === 0) return { ...base, kind: "go", plan, calRows, codes: [], request: null };

  // DAT-120 / DAT-123 / DAT-127: fetch only from a source the Owner has accepted and that is on.
  const reg = await sel(db, io, "SELECT status FROM source_register WHERE source = ?", [SOURCE]);
  const regStatus = reg.length ? String(reg[0].status) : "missing";
  if (regStatus === "disabled") return { ...base, kind: "skip", reason: "source_disabled" };
  if (regStatus !== "enabled") return { ...base, kind: "skip", reason: "source_not_accepted" };
  const st = await sel(db, io, "SELECT mode FROM source_status WHERE source = ?", [SOURCE]);
  if (!st.length || String(st[0].mode) !== "on")
    return { ...base, kind: "skip", reason: "source_off" };

  const uni = await loadUniverse(db, io, market, target);
  if (uni.codes.length === 0) return { ...base, kind: "skip", reason: "no_universe" };

  const oldest = trading[0].d;
  const newest = trading[trading.length - 1].d;
  const profile = staticProfile(market);
  const request = {
    codes: uni.codes,
    start: previousTradingDay(oldest, calRows), // one session back: the D-1 re-fetch (DAT-002)
    end: newest,
    // M20 A2 (D-1034, D-1090): the Yahoo fetch has no market default; the request carries the profile's values
    suffix: profile.yahooSuffix,
    currency: profile.currency,
    // M4 T3: the benchmark index rides the same Yahoo fetch; the ASIC dates only when that source
    // is on (the Node ASIC step has no secrets and skips an empty list).
    indices: [INDEX_YAHOO_SYMBOL, ...Object.values(US_INDEX_YAHOO_SYMBOLS)], // D-308: + ^GSPC, ^VIX
    short_dates: shortModeAllowsFetch(await shortSourceMode(db))
      ? await planShortDates(db, { target, market })
      : [],
  };
  return { ...base, kind: "go", plan, calRows, codes: uni.codes, excluded: uni.excluded, request };
}

// ---- the per-market dispatcher (M20 A2, D-1127) -------------------------------------------------------------
// This file is the home market's day (what it has always been, byte for byte). Any OTHER built market (a seed
// module exists) runs its own day, found by convention: `src/lib/data/sources/<code lowercase>/day.mjs` exports
//   prepareDay(db, o)   -> the shape of prepareBatch1  ({ action: "fetch" | "nothing_to_fetch" | "skip", ... })
//   runDay(db, o)       -> the shape of runBatch1      ({ exit, status, reason?, target, dates, ... })
// with `o.market` set to the code. No registry is edited to add a market: the stream that builds one adds its
// folder (D-1127, so IN and US never touch one file). A built market whose module does not exist throws
// `not built` (a fixed word, no path, no value) - never the home pipeline for another market. A market with NO seed
// (an unknown code) is not dispatched: it falls through to the home pipeline's own `market_missing` refusal.
// Every day module calls `assertMarketEnabled` before its first write (the CLI already resolved the market).
const CODE_RE = /^[A-Z][A-Z0-9]{1,7}$/;

/** True when the market's day is the home pipeline in this file. */
export function runsHomeDay(market) {
  return market === MARKET || seedOf(market) === undefined;
}

/**
 * The day module of a built market, by convention. `o.dayLoader` (tests) replaces the import.
 * @param {string} market
 * @param {(code: string) => Promise<any>} [loader]
 */
export async function loadDayModule(market, loader) {
  if (!CODE_RE.test(market)) throw new Error("not built");
  const code = market.toLowerCase();
  let mod;
  try {
    mod = loader
      ? await loader(code)
      : await import(
          /* @vite-ignore */ /* webpackIgnore: true */
          new URL(`../sources/${code}/day.mjs`, import.meta.url).href
        );
  } catch {
    throw new Error("not built");
  }
  if (
    mod === null ||
    typeof mod !== "object" ||
    typeof mod.prepareDay !== "function" ||
    typeof mod.runDay !== "function"
  )
    throw new Error("not built");
  return mod;
}

/**
 * The read-only "what should the fetch step ask for" call (workflow step 1). Writes nothing. The home market runs
 * this file's pipeline; any other built market runs its `sources/<code>/day.mjs` (see the dispatcher above).
 * @param {Client} db @param {Parameters<typeof assess>[1] & { dayLoader?: (code: string) => Promise<any> }} o
 */
export async function prepareBatch1(db, o) {
  const market = o.market ?? MARKET;
  if (runsHomeDay(market)) return prepareHomeDay(db, o);
  return (await loadDayModule(market, o.dayLoader)).prepareDay(db, { ...o, market });
}

/**
 * The home market's "what should the fetch step ask for" call.
 * @param {Client} db @param {Parameters<typeof assess>[1]} o
 */
export async function prepareHomeDay(db, o) {
  const a = await assess(db, o);
  if (a.kind === "go" && a.request) {
    return {
      action: "fetch",
      target: a.target,
      dates: a.plan.dates.length,
      codes: a.request.codes.length,
      excluded: a.excluded ?? 0,
      request: a.request,
      throttle: await readThrottle(db),
    };
  }
  if (a.kind === "go")
    return { action: "nothing_to_fetch", target: a.target, dates: a.plan.dates.length };
  return { action: "skip", target: a.target, reason: a.kind === "failed" ? a.reason : a.reason };
}

/**
 * @typedef {object} RunOptions
 * @property {() => number} nowMs
 * @property {string | null} [barsText]  contents of bars.json, null when no file exists
 * @property {string | null} [indexText]  contents of index.json (M4 T3), null when absent
 * @property {string | null} [actionsText]  contents of actions.json (DAT-231), null when absent
 * @property {string | null} [shortText]  contents of short.json (M4 T3), null when absent
 * @property {(ctx: any) => Promise<object | void>} [inputsHook]  stage 6 override
 * @property {string} [commitSha]
 * @property {string} [market]
 * @property {number} [maxDates]
 * @property {number} [lookbackDays]
 * @property {number} [writeCap]  decision 13 cap on catch-up writes per UTC month
 * @property {number} [refetchPct]
 * @property {(ctx: any) => Promise<{ flags?: number } | void>} [qualityHook]
 * @property {(ctx: any, io: any, d: string, universe: string[]) => Promise<Map<string, { tier: string, status: string, adv: number | null }>>} [tiersHook] stage 2 tiers (D-189)
 * @property {(ctx: any) => Promise<object | void>} [corporateActionsHook] stage 4 (T8)
 * @property {(d: string) => object[]} [corporateActionCandidates] structured candidates for date d
 * @property {(code: string) => boolean} [corporateActionRelevant] held or candidate codes (DAT-221)
 */

/**
 * Run the pipeline. Never throws for pipeline problems: it records them and returns an exit code. The home market
 * runs this file's pipeline; any other built market runs its `sources/<code>/day.mjs` (the dispatcher above).
 * @param {Client} db @param {RunOptions & { dayLoader?: (code: string) => Promise<any> }} o
 */
export async function runBatch1(db, o) {
  const market = o.market ?? MARKET;
  if (runsHomeDay(market)) return runHomeDay(db, o);
  return (await loadDayModule(market, o.dayLoader)).runDay(db, { ...o, market });
}

/**
 * The home market's pipeline (the body of runBatch1 before M20).
 * @param {Client} db @param {RunOptions} o
 */
export async function runHomeDay(db, o) {
  const market = o.market ?? MARKET;
  const a = await assess(db, {
    nowMs: o.nowMs(),
    market,
    maxDates: o.maxDates,
    lookbackDays: o.lookbackDays,
  });
  const iso = () => new Date(o.nowMs()).toISOString();

  if (a.kind === "done")
    return { exit: 0, status: "skipped", reason: a.reason, target: a.target, dates: [] };

  // M19 (D-1050, D-1823): a market with no row writes no run record - the guard trigger would refuse it.
  if (a.kind === "failed" && a.reason === "market_missing")
    return { exit: 1, status: "failed", reason: a.reason, target: a.target, dates: [] };

  if (a.kind === "skip" || a.kind === "failed") {
    const failed = a.kind === "failed";
    const id = await startRun(db, market, keyFor(market, a.target), a.target, iso(), o.commitSha);
    await finishRun(db, id, iso(), {
      status: failed ? "failed" : "skipped",
      rowsRead: a.io.read,
      error: failed ? `${a.stage}: ${a.reason}` : undefined,
      details: { reason: a.reason },
    });
    return {
      exit: failed ? 1 : 0,
      status: failed ? "failed" : "skipped",
      reason: a.reason,
      target: a.target,
      dates: [],
    };
  }

  const { plan, calRows, codes } = a;
  const firstTrading = plan.dates.find((x) => x.trading);

  // Parse the fetched file once. A missing or malformed file fails the first trading date visibly
  // (DAT-004: nothing is invented), the other dates are not touched.
  let parsed = null;
  if (firstTrading) {
    let problem = null;
    if (o.barsText == null) problem = "bars file missing";
    else {
      try {
        parsed = parseBarsText(o.barsText, {
          from: a.request ? a.request.start : undefined,
          to: a.request ? a.request.end : undefined,
        });
      } catch (e) {
        problem = e instanceof BarsFormatError ? e.message : "bars file unreadable";
      }
    }
    if (problem !== null) {
      const id = await startRun(
        db,
        market,
        keyFor(market, firstTrading.d),
        firstTrading.d,
        iso(),
        o.commitSha,
      );
      await finishRun(db, id, iso(), {
        status: "failed",
        rowsRead: a.io.read,
        error: `validate: ${problem}`,
        details: { stage: "validate" },
      });
      return { exit: 1, status: "failed", reason: "validate", target: a.target, dates: [] };
    }
  }

  const ctx = {
    db,
    o,
    market,
    target: a.target,
    calRows,
    codes,
    parsed,
    rejByDate: new Map(),
    rejUndated: rejectSummary([]),
    processed: new Set(),
    preReads: a.io.read,
    writeCap: o.writeCap ?? BACKFILL_WRITE_CAP_MONTH,
    monthUsed: 0,
    capStopped: false,
    firstTradingDate: firstTrading ? firstTrading.d : null,
  };
  if (parsed) {
    const byDate = new Map();
    const undated = [];
    for (const r of parsed.rejected) {
      if (isRealDate(r.date)) {
        byDate.set(r.date, [...(byDate.get(r.date) ?? []), r]);
      } else undated.push(r);
    }
    ctx.rejByDate = new Map([...byDate].map(([k, v]) => [k, rejectSummary(v)]));
    ctx.rejUndated = rejectSummary(undated);
    ctx.rejRows = parsed.rejected;
    const inPlan = new Set(plan.dates.map((x) => x.d));
    for (const x of plan.dates) if (x.trading) inPlan.add(previousTradingDay(x.d, calRows));
    ctx.fileStats = {
      total: parsed.total,
      valid: parsed.rows.length,
      rejected: rejectSummary(parsed.rejected),
      out_of_plan: parsed.rows.filter((r) => !inPlan.has(r.date)).length,
    };
  }
  ctx.inputs = {
    index: parseIndexText(
      o.indexText,
      a.request ? { from: a.request.start, to: a.request.end } : {},
    ),
    short: parseShortText(o.shortText),
    actions: parseVendorActionsText(
      o.actionsText,
      a.request ? { from: a.request.start, to: a.request.end } : {},
    ),
  };
  const { start, end } = monthBoundsUtc(o.nowMs());
  const used = await db.execute({
    sql: `SELECT COALESCE(SUM(rows_written), 0) AS w FROM run_record
          WHERE job = ? AND started_at >= ? AND started_at < ?`,
    args: [JOB, start, end],
  });
  ctx.monthUsed = Number(used.rows[0].w);

  const results = [];
  for (const item of plan.dates) {
    const isTarget = item.d === a.target;
    if (ctx.capStopped && !isTarget) continue;
    const r = await processDate(ctx, item, isTarget);
    results.push(r);
  }

  const failed = results.some((r) => r.status === "failed");
  const degraded = ctx.capStopped || plan.remaining > 0;
  return {
    exit: failed ? 1 : 0,
    status: failed ? "failed" : degraded ? "degraded" : "ok",
    target: a.target,
    remaining: plan.remaining,
    capStopped: ctx.capStopped,
    dates: results,
  };
}

/** Process one trading or non-trading date: stages 1..9 with one run record (DAT-020). */
async function processDate(ctx, item, isTarget) {
  const { db, o, market } = ctx;
  const d = item.d;
  const key = keyFor(market, d);
  const iso = () => new Date(o.nowMs()).toISOString();
  /** @type {Io} */
  const io = { read: 0, written: 0 };
  const out = {
    d,
    status: "ok",
    rowsRead: 0,
    rowsWritten: 0,
    bars: 0,
    rejected: 0,
    refetchRows: 0,
  };

  // PLT-076: a date that already succeeded is left alone.
  if (await hasSuccess(db, key)) return { ...out, status: "already_done" };

  const stages = Object.fromEntries(STAGE_NAMES.map((s) => [s, "pending"]));
  let stage = "calendar";

  // Per-date inputs that need no database.
  const todays = ctx.parsed ? ctx.parsed.rows.filter((r) => r.date === d) : [];

  // Decision 13: catch-up writes (every date but the live target) stop at the monthly cap.
  if (item.trading && !isTarget) {
    const estimate = todays.length + 2 + TIERS.length; // bars, marker, refetch hash, quality scores
    if (ctx.monthUsed + io.written + estimate > ctx.writeCap) {
      ctx.capStopped = true;
      const id = await startRun(db, market, key, d, iso(), o.commitSha);
      await finishRun(db, id, iso(), {
        status: "skipped",
        error: "backfill write cap reached",
        details: { reason: "write_cap", cap: ctx.writeCap, used: ctx.monthUsed, estimate },
      });
      return { ...out, status: "cap", capStop: true };
    }
  }

  // The workflow's concurrency group allows one run at a time, so a record still 'running' for
  // this key belongs to a run that died. Close it, or the clock would wait for it forever.
  await db.execute({
    sql: `UPDATE run_record SET status = 'failed', ended_at = ?, error_summary = ?
          WHERE concurrency_key = ? AND status = 'running'`,
    args: [iso(), "superseded: the previous run did not finish", key],
  });
  const runId = await startRun(db, market, key, d, iso(), o.commitSha);
  io.read += ctx.preReads; // the shared plan reads are charged to the first run record
  ctx.preReads = 0;
  try {
    // Stage 1: calendar check.
    if (!item.trading) {
      stage = "marker";
      const n = await insertRows(
        db,
        "completion_marker",
        ["market", "d", "kind", "at", "run_id", "outcome"],
        [[market, d, "non-trading", iso(), runId, "non-trading"]],
      );
      io.written += n;
      stages.calendar = "non-trading";
      stages.marker = n ? "written" : "exists";
      await finishRun(db, runId, iso(), {
        status: "skipped",
        rowsRead: io.read,
        rowsWritten: io.written,
        details: { reason: "non_trading_day", stages },
      });
      return { ...out, status: "non_trading", rowsWritten: io.written };
    }
    // DAT-160: say so when the day rests on a provisional or unconfirmed calendar row.
    const calRow = ctx.calRows.find((r) => r.d === d);
    stages.calendar = {
      trading_day: true,
      covered: calRow !== undefined,
      confirmed: calRow?.confirmed === 1,
    };

    // Stage 2: universe snapshot (live target only: a past day's snapshot cannot be recovered).
    stage = "universe";
    let universe = ctx.codes;
    if (isTarget) {
      const snap = await writeSnapshot(ctx, io, d, universe);
      stages.universe = { rows: snap };
    } else {
      const u = await loadUniverse(db, io, market, d);
      universe = u.codes;
      stages.universe = "snapshot_not_recoverable";
    }
    if (universe.length === 0) {
      await finishRun(db, runId, iso(), {
        status: "skipped",
        rowsRead: io.read,
        rowsWritten: io.written,
        error: "no universe for date",
        details: { reason: "no_universe", stages },
      });
      return { ...out, status: "no_universe", rowsWritten: io.written };
    }

    // Stage 3: EOD bars, first-seen immutable.
    stage = "bars";
    const set = new Set(universe);
    const valid = todays.filter((r) => set.has(r.code));
    const notInUniverse = todays.length - valid.length;
    const rejSummary = { ...(ctx.rejByDate.get(d) ?? {}) };
    if (d === ctx.firstTradingDate) {
      for (const [k, v] of Object.entries(ctx.rejUndated)) rejSummary[k] = (rejSummary[k] ?? 0) + v;
    }
    const rejectedCount = Object.values(rejSummary).reduce((a, b) => a + b, 0);
    if (valid.length === 0) throw new StageError("bars", "no valid bars for the date");
    const ingestedAt = iso();
    const barRows = valid.map((r) => [
      market,
      r.code,
      d,
      r.open,
      r.high,
      r.low,
      r.close,
      r.volume,
      SOURCE,
      ingestedAt, // DAT-001: no publication time is known, so published_at = ingested_at
      ingestedAt,
    ]);
    const inserted = await insertRows(
      db,
      "price_bar",
      [
        "market",
        "code",
        "d",
        "o",
        "h",
        "l",
        "c",
        "volume",
        "source",
        "published_at",
        "ingested_at",
      ],
      barRows,
    );
    io.written += inserted;
    stages.bars = {
      valid: valid.length,
      inserted,
      already_stored: valid.length - inserted,
      rejected: rejSummary,
      not_in_universe: notInUniverse,
    };

    // Re-fetch compare of the previous session (DAT-002, decision 4): only differences are stored.
    stage = "refetch";
    const refetch = await refetchCompare(ctx, io, d);
    io.written += refetch.written;
    stages.refetch = refetch.summary;

    for (const s of STUB_STAGES) stages[s] = "stub";

    // Stage 6: index bars + ASIC short positions (M4 T3). Never fails the bars.
    stage = "macro_and_other";
    const inHook = ctx.o.inputsHook ?? inputsStage;
    try {
      stages.macro_and_other =
        (await inHook({
          db,
          market,
          d,
          io,
          now: iso(),
          isTarget,
          universe,
          inputs: ctx.inputs,
        })) ?? "done";
    } catch {
      stages.macro_and_other = "hook_failed";
    }

    // Stage 4: corporate actions (T8, DAT-220..223). The default is the corporate action engine.
    stage = "corporate_actions";
    const caHook = ctx.o.corporateActionsHook ?? corporateActionsHook;
    const ca = await caHook({
      db,
      market,
      d,
      io,
      now: iso(),
      adjClose: adjCloseFor(ctx, d),
      candidates: ctx.o.corporateActionCandidates ? ctx.o.corporateActionCandidates(d) : [],
      relevant: ctx.o.corporateActionRelevant,
    });
    stages.corporate_actions = caHook === noopCorporateActionsHook ? "noop" : (ca ?? "done");

    // Stage 8: data quality (T7, DAT-200..211). The default is the quality engine.
    stage = "quality";
    const hook = ctx.o.qualityHook ?? qualityHook;
    const q = await hook({
      db,
      market,
      d,
      io,
      now: iso(),
      universe: universe.length,
      barsValid: valid.length,
      rejected: (ctx.rejRows ?? []).filter((r) => r.date === d),
      refetchDiffs: refetch.diffs,
    });
    stages.quality =
      hook === noopQualityHook
        ? "noop"
        : q && typeof q.flags === "number"
          ? { flags: q.flags, ...(q.summary ? q.summary : {}) }
          : "done";

    // D-178: late bars of the previous session answer its missing flags. Only missing flags may be
    // cleared: this re-run has no reject list or re-fetch diffs for that session.
    if (refetch.late && hook !== noopQualityHook) {
      const lq = await hook({
        db,
        market,
        d: refetch.late.d,
        io,
        now: iso(),
        rejected: [],
        refetchDiffs: [],
        clearOnly: [RULES.missing_bar.id],
      });
      stages.late_bars = { d: refetch.late.d, bars: refetch.late.bars, ...(lq?.summary ?? {}) };
    }

    // Stage 9: completion marker (insert once).
    stage = "marker";
    const covered = valid.length;
    const outcome =
      covered === universe.length && rejectedCount === 0
        ? "complete"
        : `partial:${covered}/${universe.length}`;
    const m = await insertRows(
      db,
      "completion_marker",
      ["market", "d", "kind", "at", "run_id", "outcome"],
      [[market, d, "data", iso(), runId, outcome]],
    );
    io.written += m;
    stages.marker = m ? "written" : "exists";
    ctx.processed.add(d);

    const details = {
      outcome,
      universe: universe.length,
      bars: stages.bars,
      refetch: stages.refetch,
      ...(d === ctx.firstTradingDate ? { file: ctx.fileStats } : {}),
      stages,
    };
    try {
      await finishRun(db, runId, iso(), {
        status: "success",
        items: valid.length,
        rowsRead: io.read,
        rowsWritten: io.written,
        details,
      });
    } catch {
      // The unique-success index refused a second success for this key (a racing run won).
      await finishRun(db, runId, iso(), {
        status: "skipped",
        rowsRead: io.read,
        rowsWritten: io.written,
        error: "success already recorded",
        details,
      });
    }
    return {
      ...out,
      rowsRead: io.read,
      rowsWritten: io.written,
      bars: inserted,
      rejected: rejectedCount,
      refetchRows: refetch.diffs.length,
      outcome,
    };
  } catch (e) {
    const summary = e instanceof StageError ? e.message : `${stage}: unexpected error`;
    try {
      await finishRun(db, runId, iso(), {
        status: "failed",
        rowsRead: io.read,
        rowsWritten: io.written,
        error: summary,
        details: { stage, stages },
      });
    } catch {
      // best effort: the exit code still fails the workflow
    }
    return { ...out, status: "failed", error: summary, rowsRead: io.read, rowsWritten: io.written };
  } finally {
    ctx.monthUsed += io.written;
  }
}

/**
 * The ARN-010 tiers of the night (D-189), from the stored bars of the last 60 sessions BEFORE `d`
 * (tonight's bars are stored in stage 3, so the tier is known before the close it is used on). A
 * code below the U3 floor gets status `below_floor`, which no family reads. The default tiers hook.
 * @returns {Promise<Map<string, { tier: string, status: string, adv: number | null }>>}
 */
export async function computeTiers(ctx, io, d, universe) {
  const { db, market } = ctx;
  let from = d;
  for (let i = 0; i < TIER_RULES.windowSessions; i += 1) {
    try {
      from = previousTradingDay(from, ctx.calRows);
    } catch {
      break; // the calendar rows end: a shorter window, never an invented one
    }
  }
  const bars = await sel(
    db,
    io,
    `SELECT code, d, c, volume FROM price_bar WHERE market = ? AND d >= ? AND d < ?
     AND d >= COALESCE((SELECT MAX(l.listed_on) FROM instrument_listing l WHERE l.market = price_bar.market AND l.code = price_bar.code), '') ORDER BY code, d`,
    [market, from, d],
  );
  const traded = new Map();
  const last = new Map();
  for (const b of bars) {
    const code = String(b.code);
    const price = BigInt(Math.round(Number(b.c) * 1e6)); // money-float-ok: vendor price to micro
    let list = traded.get(code);
    if (list === undefined) traded.set(code, (list = []));
    list.push(price * BigInt(Number(b.volume))); // money-float-ok: SQL integer column
    last.set(code, price);
  }
  // listing age only matters for U2 candidates: one primary-key probe each, all in ONE round trip
  // (D-203: one query per code took about two minutes a date)
  const candidates = universe.filter((code) => {
    const t = traded.get(code);
    return t !== undefined && medianMicro(t) >= TIER_RULES.u2.advMicro;
  });
  const listed = new Map();
  const firsts = await sel(
    db,
    io,
    `SELECT j.value AS code,
            (SELECT p.d FROM price_bar p WHERE p.market = ? AND p.code = j.value ORDER BY p.d LIMIT 1) AS d
       FROM json_each(?) j`,
    [market, JSON.stringify(candidates)],
  );
  for (const r of firsts) listed.set(String(r.code), String(r.d)); // every candidate has a bar
  const tiers = assignTiers(
    universe.map((code) => ({
      code,
      priceMicro: last.get(code) ?? 0n,
      tradedMicro: traded.get(code) ?? [],
      listedSince: listed.get(code) ?? null,
      mcapMicro: null,
    })),
    d,
  );
  const out = new Map();
  for (const [code, t] of tiers) {
    out.set(code, {
      tier: t.tier,
      status: t.status,
      adv: t.advMicro === null ? null : Number(t.advMicro / 1_000_000n), // money-float-ok: A$ in a REAL column
    });
  }
  return out;
}

/**
 * A tiers hook that carries each code's tier, status and ADV forward from the last snapshot (U3 and
 * active when there is none): the behaviour before D-189, kept for tests whose subject is not tiering.
 */
export async function carryTiers(ctx, io, d, universe) {
  const prev = await sel(
    ctx.db,
    io,
    `SELECT code, tier, status, adv FROM universe_snapshot
     WHERE market = ? AND d = (SELECT MAX(d) FROM universe_snapshot WHERE market = ? AND d < ?)`,
    [ctx.market, ctx.market, d],
  );
  const by = new Map(prev.map((r) => [String(r.code), r]));
  return new Map(
    universe.map((code) => {
      const p = by.get(code);
      return [
        code,
        {
          tier: p ? String(p.tier) : "U3",
          status: p ? String(p.status) : "active",
          adv: p?.adv ?? null,
        },
      ];
    }),
  );
}

/** Stage 2 write: the night's tiers (the tiers hook, default ARN-010) and the carried market cap. */
async function writeSnapshot(ctx, io, d, universe) {
  const { db, market } = ctx;
  const prev = await sel(
    db,
    io,
    `SELECT code, mcap_est FROM universe_snapshot
     WHERE market = ? AND d = (SELECT MAX(d) FROM universe_snapshot WHERE market = ? AND d < ?)`,
    [market, market, d],
  );
  const mcap = new Map(prev.map((r) => [String(r.code), r.mcap_est ?? null]));
  const tiers = await (ctx.o.tiersHook ?? computeTiers)(ctx, io, d, universe);
  const rows = universe.map((code) => {
    const t = tiers.get(code);
    return [market, d, code, t.status, t.tier, mcap.get(code) ?? null, t.adv, 0];
  });
  const n = await insertRows(
    db,
    "universe_snapshot",
    ["market", "d", "code", "status", "tier", "mcap_est", "adv", "halted"],
    rows,
  );
  io.written += n;
  return n;
}

/** DAT-002: compare the fetched bars of the previous session with the stored ones. */
async function refetchCompare(ctx, io, d) {
  const { db, market, parsed } = ctx;
  const none = { written: 0, diffs: [], summary: { compared: 0, differing: 0 } };
  if (!parsed) return none;
  let prev;
  try {
    prev = previousTradingDay(d, ctx.calRows);
  } catch {
    return none;
  }
  // Bars stored by this very run are not a re-fetch; the true re-fetch comes with tomorrow's run.
  if (ctx.processed.has(prev))
    return { ...none, summary: { compared: 0, differing: 0, skipped: "same_run" } };
  const fetched = parsed.rows.filter((r) => r.date === prev);
  if (fetched.length === 0) return none;
  const stored = await sel(
    db,
    io,
    "SELECT code, o, h, l, c, volume FROM price_bar INDEXED BY idx_price_bar_market_d WHERE market = ? AND d = ?",
    [market, prev],
  );
  const by = new Map(stored.map((r) => [String(r.code), r]));
  // ch.15 refetch_diff_flag (Owner-editable), unless a caller pins the threshold.
  const threshold = ctx.o.refetchPct ?? (await readQualityConfig(db, io)).refetchDiffPct;
  const compared = [];
  const diffs = [];
  const rows = [];
  const unseen = [];
  for (const f of fetched) {
    const s = by.get(f.code);
    if (!s) {
      unseen.push(f);
      continue;
    }
    compared.push(f);
    const cmp = compareBar(
      { o: Number(s.o), h: Number(s.h), l: Number(s.l), c: Number(s.c), volume: Number(s.volume) },
      f,
      threshold,
    );
    if (!cmp.differs) continue;
    diffs.push({ code: f.code, d: prev, maxDiffPct: cmp.maxDiffPct });
    rows.push([
      market,
      f.code,
      prev,
      f.fetched_at,
      JSON.stringify({ o: f.open, h: f.high, l: f.low, c: f.close, volume: f.volume }),
      cmp.maxDiffPct,
    ]);
  }
  let written = await insertRows(
    db,
    "bar_refetch",
    ["market", "code", "d", "fetched_at", "ohlcv_json", "max_diff_pct"],
    rows,
  );
  if (compared.length > 0) {
    // The nightly hash per session (decision 4), kept once per session.
    const hash = refetchHash(compared);
    written += await insertRows(
      db,
      "ingest_cursor",
      ["job", "market", "source", "cursor_json", "updated_at"],
      [
        [
          "refetch_hash",
          market,
          `${SOURCE}:${prev}`,
          JSON.stringify({ d: prev, hash, n: compared.length }),
          new Date(ctx.o.nowMs()).toISOString(),
        ],
      ],
    );
  }
  const late = await storeLateBars(ctx, io, prev, unseen);
  written += late;
  return {
    written,
    diffs,
    late: late > 0 ? { d: prev, bars: late } : null,
    summary: {
      compared: compared.length,
      differing: diffs.length,
      fetched: fetched.length,
      ...(late > 0 ? { late_bars: late } : {}),
    },
  };
}

/**
 * D-178: a bar the vendor publishes only after the evening fetch (an illiquid code's no-trade day
 * arrives later as a zero-volume row). The next run's re-fetch of the previous session brings it;
 * it is stored first-seen, and only for a code whose bar that session is still flagged missing, so
 * nothing already decided is replaced and nothing is filled (DAT-002, DAT-004). The caller then
 * re-evaluates that session, which clears the missing flags the stored bars answer.
 */
async function storeLateBars(ctx, io, prev, unseen) {
  if (unseen.length === 0) return 0;
  const { db, market } = ctx;
  const open = await sel(
    db,
    io,
    `SELECT code FROM data_quality_flag WHERE market = ? AND d = ? AND check_id = ?
     AND cleared_at IS NULL AND code IS NOT NULL`,
    [market, prev, RULES.missing_bar.id],
  );
  const flagged = new Set(open.map((r) => String(r.code)));
  const now = new Date(ctx.o.nowMs()).toISOString();
  const rows = unseen
    .filter((f) => flagged.has(f.code))
    .map((f) => [market, f.code, prev, f.open, f.high, f.low, f.close, f.volume, SOURCE, now, now]);
  return insertRows(
    db,
    "price_bar",
    ["market", "code", "d", "o", "h", "l", "c", "volume", "source", "published_at", "ingested_at"],
    rows,
  );
}
