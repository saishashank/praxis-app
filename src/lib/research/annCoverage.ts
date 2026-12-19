// CXA-004a (D-1911): the coverage rule of the announcement counter. The frozen amendment is
// `docs/research/prereg/CXA-004a.json`; its sha256 is pinned below and a test checks the file against it.
//   - full:    sessions on or after 2026-11-25: every archived item with a timing class counts (as in CXA-004).
//   - ps_only: sessions before that, on or after the `coveredFrom` of an `asx-ps-backfill` success marker: only
//              price-sensitive archived items count and are read.
//   - With no marker, or an amendment file that does not match its pinned hash, the counter is exactly CXA-004's
//     (forward only): the rule is never applied on a guess.
// The holdout-full rule lives in the pure engine (lineages/annAngles.ts); the marker is written by the ASX store
// step (data/asxIngest.ts) only after the contiguity and overlap audits pass.
import type { Client } from "@libsql/client";
import { FULL_COVERAGE_FROM, readPsBackfillMarker } from "@/lib/data/psBackfill";
import { sha256Hex } from "./registry";
import type { LedgerIo } from "./steps/lookSync";

export const ANN_AMENDMENT_PATH = "docs/research/prereg/CXA-004a.json";
/** The sha256 of the frozen amendment's text (LF line endings). */
export const ANN_AMENDMENT_SHA256 =
  "0463d0ec3cc0df7e7881834704886a4514b6119c306f2773c6e82183cd0bd5f3";

const MAX_HOPS = 4000; // threshold-ok: a bound on the session list read (about sixteen years of sessions)
const TIMED = "timing IN ('pre_open','intraday','post_close')";

export type AnnCoverage = {
  /** First session date (inclusive) whose price-sensitive items count. */
  readonly coveredFrom: string;
  /** First full-coverage session date. */
  readonly fullFrom: string;
  /** When the marker was recorded (ISO): meter rows written before it were counted without the back-fill. */
  readonly markerAt: string;
};

/** The coverage in force for a market, or null (no marker, or the amendment is unreadable or changed). */
export async function loadCoverage(
  db: Client,
  market: string,
  io: LedgerIo,
): Promise<AnnCoverage | null> {
  const marker = await readPsBackfillMarker(db, market);
  if (marker === null) return null;
  const text = io.read(ANN_AMENDMENT_PATH)?.replace(/\r\n/g, "\n") ?? null;
  if (text === null || sha256Hex(text) !== ANN_AMENDMENT_SHA256) return null;
  if (marker.coveredFrom >= FULL_COVERAGE_FROM) return null; // nothing before the full period is covered
  return { coveredFrom: marker.coveredFrom, fullFrom: FULL_COVERAGE_FROM, markerAt: marker.at };
}

/** The ISO date one day before `d`. */
export function dayBefore(d: string): string {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() - 1);
  return x.toISOString().slice(0, 10);
}

/** The distinct session dates after `after` and up to `to` with a timed archive item; `psOnly` also needs price_sensitive = 1. */
async function hops(
  db: Client,
  market: string,
  after: string,
  to: string,
  psOnly: boolean,
): Promise<string[]> {
  const out: string[] = [];
  let cursor = after;
  for (let i = 0; i < MAX_HOPS; i += 1) {
    // rows-ok: one index seek on (market, session_d), LIMIT 1; one hop per new session
    const r = await db.execute({
      sql:
        "SELECT session_d FROM announcement_archive WHERE market = ? AND session_d > ? AND session_d <= ? " +
        `AND ${TIMED}${psOnly ? " AND price_sensitive = 1" : ""} ORDER BY session_d LIMIT 1`,
      args: [market, cursor, to],
    });
    const next = r.rows[0]?.session_d;
    if (next === undefined || next === null) break;
    cursor = String(next);
    out.push(cursor);
  }
  return out;
}

/**
 * The counted sessions (oldest first, distinct) after `after` and up to `to`, and which of them are ps_only. Without a
 * coverage this is the CXA-004 count. With one, the ps_only range is [coveredFrom, fullFrom) with price-sensitive items
 * only, then the full range from fullFrom with every timed item; the two ranges never overlap.
 */
export async function countedSessions(
  db: Client,
  market: string,
  after: string,
  to: string,
  coverage: AnnCoverage | null,
): Promise<{ sessions: string[]; psOnly: Set<string> }> {
  if (coverage === null)
    return { sessions: await hops(db, market, after, to, false), psOnly: new Set() };
  const psFrom = after > dayBefore(coverage.coveredFrom) ? after : dayBefore(coverage.coveredFrom);
  const psTo = to < dayBefore(coverage.fullFrom) ? to : dayBefore(coverage.fullFrom);
  const ps = psFrom < psTo ? await hops(db, market, psFrom, psTo, true) : [];
  const fullFrom = after > dayBefore(coverage.fullFrom) ? after : dayBefore(coverage.fullFrom);
  const full = fullFrom < to ? await hops(db, market, fullFrom, to, false) : [];
  return { sessions: [...ps, ...full], psOnly: new Set(ps) };
}
