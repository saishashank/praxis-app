// ASX store step (D-194): the commit half of the GitHub ASX fetch. Reads what scripts/asx/fetch.mjs
// wrote (no secret was involved in fetching) and stores it with the app's own code paths:
//   feed.json / history-NNN.json -> ingestFeed (first-seen announcements, then the Sentinel queue)
//   psdeep-NNN.json          -> (D-1911) the price-sensitive back-fill: only items flagged price sensitive, and only
//                               after psdeep-meta.json says the paged list was contiguous AND at least 95 % of the
//                               items dated 25 Nov to 19 Dec already exist as price-sensitive rows within a minute;
//                               otherwise NOTHING from those files is stored and the step exits non-zero. On success
//                               a run_record marker (job asx-ps-backfill) records coveredFrom for the CXA-004a counter.
//   companies.csv            -> importUniverse (once per trading day; a repeat is "already applied")
// and records the poll in `sentinel_poll_day` with the Worker's own statement, so System Health
// sees the Sentinel polling. Bundled and run by scripts/asx/ingest.mjs. Output: counts only, never
// a row, a URL or a driver error.
//   asx-ingest --dir <dir>
//   asx-ingest --write-state <file> [--company-deep-since YYYY-MM-DD]
//                                     read-only: the delisted codes, the list-failure counter and
//                                     whether the Wikidata fallback row is enabled (D-1789, D-1791);
//                                     with the date, the codes the per-company deep walk finished (D-1909)
// env: TURSO_MAIN_URL, TURSO_MAIN_TOKEN
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "@libsql/client";
import { scriptDb } from "@/lib/db/scriptClient.mjs";
import { getConfig } from "@/lib/config/store";
import { ASX_SOURCE } from "@/lib/data/asxToken";
import { sydneyDate } from "@/lib/data/pipeline/rules.mjs";
import { HOME_CUTOFF, HOME_MARKET } from "@/lib/market/homeMarket.mjs";
import { decisionCutoffUtc } from "@/lib/agents/decisionView";
import { cutoffPollStatement } from "@/lib/sentinel/cutoffPoll";
import { importUniverse } from "@/lib/data/universe/import";
import { parseListedCompanies } from "@/lib/data/universe/parse.mjs";
import {
  applyFetchStatus,
  parseFetchStatus,
  readFetchState,
  recordCompanyDeepDone,
} from "@/lib/data/codeHistory";
import { loadEffectiveCap } from "@/lib/sentinel/cap";
import { ingestFeed } from "@/lib/sentinel/ingest";
import {
  overlapAudit,
  parsePsMeta,
  psItemsOf,
  recordPsBackfill,
  type RawItem,
} from "@/lib/data/psBackfill";

/** The market of the ASX feed this module ingests: the home market (M19 C2, D-1051). */
const MARKET = HOME_MARKET;

export type AsxIngestDeps = {
  readonly openDb?: (url: string, token: string | undefined) => Client;
  readonly nowMs?: () => number;
  readonly out?: (line: string) => void;
};

const has = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** The Worker's sentinel_poll_day upsert (worker/src/asx/sentinel.ts pollDayStmt), app side. */
export function pollDayStatement(nowIso: string, date: string, ok: boolean) {
  return {
    sql:
      "INSERT INTO sentinel_poll_day (market, source, d, scheduled, ok, not_modified, failed, blocked, max_gap_s, last_ok_at) " +
      "VALUES (?, ?, ?, 1, ?, 0, ?, 0, 0, ?) " +
      "ON CONFLICT (market, source, d) DO UPDATE SET " +
      "scheduled = scheduled + 1, ok = ok + excluded.ok, failed = failed + excluded.failed, " +
      "max_gap_s = CASE WHEN excluded.last_ok_at IS NOT NULL AND sentinel_poll_day.last_ok_at IS NOT NULL " +
      "THEN MAX(max_gap_s, CAST(ROUND((julianday(excluded.last_ok_at) - julianday(sentinel_poll_day.last_ok_at)) * 86400) AS INTEGER)) " +
      "ELSE max_gap_s END, " +
      "last_ok_at = COALESCE(excluded.last_ok_at, last_ok_at)",
    args: [MARKET, ASX_SOURCE, date, ok ? 1 : 0, ok ? 0 : 1, ok ? nowIso : null],
  };
}

/**
 * D-1911: audits and stores the psdeep files of `dir`. All or nothing: a meta file that is missing, not contiguous,
 * or an overlap below 95 % stores no row from these files and returns false. Returns true when the files were
 * stored and the marker written.
 */
async function storePsBackfill(
  db: Client,
  dir: string,
  read: (name: string) => string | null,
  now: string,
  maxItems: number | undefined,
  out: (line: string) => void,
): Promise<boolean> {
  const names = readdirSync(dir)
    .filter((n) => /^psdeep-\d{3}\.json$/.test(n))
    .sort();
  const meta = parsePsMeta(read("psdeep-meta.json"));
  if (meta === null) {
    out("asx-ingest psdeep: refused (no readable psdeep-meta.json), nothing stored");
    return false;
  }
  let dropped = 0;
  const bodies: string[] = [];
  const kept: RawItem[] = [];
  for (const name of names) {
    const items = psItemsOf(read(name) ?? "");
    if (items === null) {
      out(`asx-ingest psdeep: refused (${name} is not a feed), nothing stored`);
      return false;
    }
    dropped += items.dropped;
    kept.push(...items.kept);
    bodies.push(items.keptBody);
  }
  out(`asx-ingest psdeep: dropped_non_ps=${dropped}`);
  const overlap = await overlapAudit(db, kept);
  out(`asx-ingest psdeep-audit: overlap=${overlap.matched}/${overlap.n} pass=${overlap.pass}`);
  if (!meta.contiguous || !overlap.pass) {
    out(
      `asx-ingest psdeep: refused (${!meta.contiguous ? "the paged list is not contiguous" : "the overlap audit failed"}), nothing stored`,
    );
    return false;
  }
  let ok = true;
  for (let i = 0; i < names.length; i += 1) {
    const sha = createHash("sha256").update(bodies[i]!).digest("hex");
    const r = await ingestFeed({
      db,
      feed: bodies[i]!,
      sha,
      today: sydneyDate(Date.parse(now)),
      now,
      maxItems,
    });
    if (r.ok) out(`asx-ingest ${names[i]}: ok seen=${r.seen} new=${r.new} assessed=${r.assessed}`);
    else {
      out(`asx-ingest ${names[i]}: failed (${r.error})`);
      ok = false;
    }
  }
  if (!ok) return false;
  try {
    await recordPsBackfill(db, {
      coveredFrom: meta.coveredFrom,
      contiguous: meta.contiguous,
      overlap: { matched: overlap.matched, n: overlap.n },
      items: kept.length,
      stop: meta.stop,
      now,
    });
    out(`asx-ingest ps-backfill: marker covered_from=${meta.coveredFrom} items=${kept.length}`);
    return true;
  } catch {
    out("asx-ingest ps-backfill: failed (could not store the marker)");
    return false;
  }
}

export async function asxIngestMain(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  deps: AsxIngestDeps = {},
): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const nowMs = deps.nowMs ?? Date.now;
  const i = argv.indexOf("--dir");
  const dir = i >= 0 ? argv[i + 1] : undefined;
  const w = argv.indexOf("--write-state");
  const stateFile = w >= 0 ? argv[w + 1] : undefined;
  if (w >= 0 ? !has(stateFile) : !has(dir)) {
    out("asx-ingest: failed (usage: --dir <dir> | --write-state <file>)");
    return 2;
  }
  if (!has(env.TURSO_MAIN_URL)) {
    out("asx-ingest: failed (database not configured)");
    return 1;
  }
  const open = deps.openDb ?? ((u, t) => scriptDb({ url: u, token: t }));
  const db = open(env.TURSO_MAIN_URL, has(env.TURSO_MAIN_TOKEN) ? env.TURSO_MAIN_TOKEN : undefined);
  if (w >= 0 && has(stateFile)) {
    try {
      const cs = argv.indexOf("--company-deep-since");
      const since = cs >= 0 ? argv[cs + 1] : undefined;
      const s = await readFetchState(db, since);
      writeFileSync(stateFile, JSON.stringify(s));
      out(
        `asx-ingest state: delisted=${s.delisted.length} list_failures=${s.consecutiveFailures} fallback_row=${s.wikidataEnabled ? "enabled" : "off"}`,
      );
      return 0;
    } catch {
      // the fetch then runs without a skip list and without the fallback: never a reason to stop
      out("asx-ingest state: unreadable (the fetch runs without a skip list)");
      return 0;
    } finally {
      db.close();
    }
  }
  if (!has(dir)) return 2;
  const now = new Date(nowMs()).toISOString();
  const today = sydneyDate(nowMs());
  const read = (name: string): string | null => {
    const p = path.join(dir, name);
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  };
  let exit = 0;
  try {
    // DAT-251 b (D-1783): the key, bounded by the LLM headroom and, near the Turso line, by 40.
    const cap = await loadEffectiveCap(db, new Date(nowMs())).catch(() => undefined);
    let feedOk = false;
    const history = existsSync(dir)
      ? readdirSync(dir)
          // D-1904: deep-NNN.json is the one-off back-fill of the market list (same shape);
          // D-1909: cdeep-NNN.json is the per-company walk (history shape, symbol on each item)
          .filter((n) => /^(history|deep|cdeep)-\d{3}\.json$/.test(n))
          .sort()
      : [];
    for (const name of ["feed.json", ...history]) {
      const body = read(name);
      if (body === null) continue;
      const sha = createHash("sha256").update(body).digest("hex");
      const r = await ingestFeed({
        db,
        feed: body,
        sha,
        today,
        now,
        maxItems: cap?.cap,
      });
      if (r.ok) {
        if (name === "feed.json") feedOk = true;
        out(`asx-ingest ${name}: ok seen=${r.seen} new=${r.new} assessed=${r.assessed}`);
      } else {
        out(`asx-ingest ${name}: failed (${r.error})`);
        exit = 1;
      }
    }
    // D-1911: the price-sensitive back-fill, after the feed (its own audit reads what the forward ingest holds)
    if (existsSync(dir) && readdirSync(dir).some((n) => /^psdeep-\d{3}\.json$/.test(n))) {
      if (!(await storePsBackfill(db, dir, read, now, cap?.cap, out))) exit = 1;
    }
    await db.execute(pollDayStatement(now, today, feedOk));
    // GL-05: the first poll that was fetched at or after the cut-off and fully stored is the marker
    // batch 2b waits for. The fetch step wrote feed.json just before this step, so its mtime is the
    // fetch time; the marker instant is the time the store finished (never before an ingested_at).
    if (feedOk) {
      try {
        const cutoffHm = await getConfig(db, "decision_cutoff").catch(() => undefined);
        const cutoffMs = Date.parse(
          decisionCutoffUtc(today, typeof cutoffHm === "string" ? cutoffHm : HOME_CUTOFF),
        );
        const fetchedMs = statSync(path.join(dir, "feed.json")).mtimeMs;
        if (fetchedMs >= cutoffMs) {
          const s = cutoffPollStatement(MARKET, today, new Date(nowMs()).toISOString());
          await db.execute(s);
        }
      } catch {
        // the marker is best effort: batch 2b falls back to cut-off + 4 minutes
      }
    }
    const asxCsv = read("companies.csv");
    // D-1791: the Wikidata CSV is taken only when the ASX file did not arrive (fetch.mjs wrote it only
    // after three failed runs with the register row enabled).
    const csv = asxCsv ?? read("companies-wikidata.csv");
    const fromWikidata = asxCsv === null && csv !== null;
    if (csv !== null) {
      const u = await importUniverse({
        db,
        csv,
        today,
        now: () => now,
        env,
        source: fromWikidata ? "wikidata" : undefined,
      });
      out(
        `asx-ingest companies${fromWikidata ? " (wikidata fallback)" : ""}: ${u.ok ? u.status : `failed (${u.error})`}`,
      );
      if (!u.ok) exit = 1;
    }
    // D-1789 / D-1791: what the fetch learned (causes, not_found codes, the list-failure counter).
    const status = parseFetchStatus(read("fetch-status.json"));
    if (status?.companyDeep != null && status.companyDeep.codesDone.length > 0) {
      // D-1909: the finished codes are marked once, after their items were stored above
      try {
        await recordCompanyDeepDone(
          db,
          status.companyDeep.since,
          status.companyDeep.codesDone,
          now,
        );
        out(
          `asx-ingest company-deep: done_codes=${status.companyDeep.codesDone.length} since=${status.companyDeep.since}`,
        );
      } catch {
        out("asx-ingest company-deep: failed (could not store the done markers)");
        exit = 1;
      }
    }
    if (status !== null) {
      try {
        const parsed = asxCsv !== null ? parseListedCompanies(asxCsv) : null;
        const fileCodes =
          parsed !== null && parsed.ok ? new Set(parsed.rows.map((r) => r.code)) : null;
        const a = await applyFetchStatus(db, status, fileCodes, today, now);
        out(
          `asx-ingest history: list_failures=${a.consecutiveFailures} delisted=${a.delisted.length} reappeared=${a.reappeared.length}`,
        );
      } catch {
        out("asx-ingest history: failed (could not store the fetch status)");
        exit = 1;
      }
    }
  } catch (e) {
    out(`asx-ingest: failed (unexpected error ${e instanceof Error ? e.name : "unknown"})`);
    exit = 1;
  } finally {
    db.close();
  }
  return exit;
}
