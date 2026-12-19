// D-1911: the price-sensitive back-fill of the ASX announcement list. The market list the ASX serves ends after
// 100 pages per query; the `priceSensitiveOnly=true` query is another query with its own 100 pages, so it reaches
// further back (D-1910 probe). The fetch step (scripts/asx/fetch.mjs, --deep-filter price_sensitive) writes
// psdeep-NNN.json and psdeep-meta.json; the store step (asxIngest.ts) keeps only items flagged price sensitive,
// audits them against what the forward ingest already holds, and only then stores them and a success marker in
// run_record. The research counter (CXA-004a) reads the marker. Pure helpers plus keyed reads and one insert;
// rows-ok: every read here is a primary-key / index range with a LIMIT or an IN list of at most 200 keys.
import type { Client } from "@libsql/client";
import { HOME_MARKET } from "@/lib/market/homeMarket.mjs";
import { sydneyDate } from "@/lib/data/pipeline/rules.mjs";
import { ASX_SOURCE } from "@/lib/data/asxToken";
import { successOnceStatement } from "@/lib/runs/runRecord";

export const PS_BACKFILL_JOB = "asx-ps-backfill";
/** From this Sydney date the forward ingest holds every announcement (CXA-004a: coverage_kind `full`). */
export const FULL_COVERAGE_FROM = "2026-11-25";
/** The overlap audit window (Sydney dates, inclusive): back-filled items here must already be held. */
export const OVERLAP_FROM = FULL_COVERAGE_FROM;
export const OVERLAP_TO = "2026-12-19";
/** At least this share (95 %) of the window's items must match, in integer arithmetic. */
export const OVERLAP_NUM = 95; // threshold-ok: CXA-004a audit gate
export const OVERLAP_DEN = 100; // threshold-ok: CXA-004a audit gate
/** A held row matches when its published_at is within one minute of the back-filled item's. */
export const OVERLAP_TOLERANCE_MS = 60_000; // threshold-ok: CXA-004a audit gate
/** IN lists are chunked at 200 keys (Turso free-quota rule). */
export const IN_CHUNK = 200; // threshold-ok: Turso free quota, IN lists chunked at 200

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MARKET = HOME_MARKET;
const prefix = (market: string) => `${PS_BACKFILL_JOB}:${market}:`;

/** The concurrency key of the marker: one success per market and coveredFrom. */
export const psBackfillKey = (coveredFrom: string, market = MARKET): string =>
  `${prefix(market)}${coveredFrom}`;

export type PsMeta = {
  readonly contiguous: boolean;
  readonly coveredFrom: string;
  readonly stop: string;
  readonly pages: number;
  readonly items: number;
};

/** Reads psdeep-meta.json defensively: anything off is null (the files are then not stored). */
export function parsePsMeta(text: string | null): PsMeta | null {
  if (text === null) return null;
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    if (typeof j.coveredFrom !== "string" || !DATE.test(j.coveredFrom)) return null;
    return {
      contiguous: j.contiguous === true,
      coveredFrom: j.coveredFrom,
      stop: typeof j.stop === "string" ? j.stop : "unknown",
      pages: typeof j.pages === "number" ? j.pages : 0,
      items: typeof j.items === "number" ? j.items : 0,
    };
  } catch {
    return null;
  }
}

export type RawItem = { documentKey?: unknown; date?: unknown; isPriceSensitive?: unknown };

/**
 * The items of a psdeep file body. The ones flagged price sensitive go on (as a feed body the ingest takes);
 * the others are counted and dropped (the filter should have kept them out). Null when the body has no list.
 */
export function psItemsOf(
  body: string,
): { kept: RawItem[]; dropped: number; keptBody: string } | null {
  try {
    const j = JSON.parse(body) as { data?: { items?: unknown } };
    const list = j?.data?.items;
    if (!Array.isArray(list)) return null;
    const kept = list.filter((x) => (x as RawItem)?.isPriceSensitive === true) as RawItem[];
    return {
      kept,
      dropped: list.length - kept.length,
      keptBody: JSON.stringify({ data: { items: kept } }),
    };
  } catch {
    return null;
  }
}

export type OverlapResult = {
  readonly matched: number;
  readonly n: number;
  readonly pass: boolean;
};

/** True when `matched` of `n` reaches the audit share and there was something to check. */
export const overlapPasses = (matched: number, n: number): boolean =>
  n > 0 && matched * OVERLAP_DEN >= n * OVERLAP_NUM;

/**
 * The overlap audit: of the back-filled price-sensitive items dated (Sydney) OVERLAP_FROM..OVERLAP_TO, how many the
 * `announcement` table already holds with the same ann_id, price_sensitive = 1 and a published_at within a minute.
 * No items in the window is a failure (there is nothing to prove the walk right with).
 */
export async function overlapAudit(
  db: Pick<Client, "execute">,
  items: readonly RawItem[],
  market = MARKET,
): Promise<OverlapResult> {
  const window = new Map<string, number>();
  for (const x of items) {
    const key = typeof x.documentKey === "string" ? x.documentKey : "";
    const t = typeof x.date === "string" ? Date.parse(x.date) : Number.NaN;
    if (key === "" || !Number.isFinite(t)) continue;
    const d = sydneyDate(t);
    if (d >= OVERLAP_FROM && d <= OVERLAP_TO) window.set(key, t);
  }
  const keys = [...window.keys()];
  let matched = 0;
  for (let i = 0; i < keys.length; i += IN_CHUNK) {
    const chunk = keys.slice(i, i + IN_CHUNK);
    const r = await db.execute({
      sql:
        "SELECT ann_id, published_at, price_sensitive FROM announcement " +
        `WHERE source = ? AND market = ? AND ann_id IN (${chunk.map(() => "?").join(",")})`,
      args: [ASX_SOURCE, market, ...chunk],
    });
    for (const row of r.rows) {
      const t = window.get(String(row.ann_id));
      if (t === undefined || Number(row.price_sensitive) !== 1) continue;
      if (Math.abs(Date.parse(String(row.published_at)) - t) <= OVERLAP_TOLERANCE_MS) matched += 1;
    }
  }
  return { matched, n: keys.length, pass: overlapPasses(matched, keys.length) };
}

/** Writes the success marker once per market and coveredFrom (a re-run keeps the first row). */
export async function recordPsBackfill(
  db: Pick<Client, "execute">,
  o: {
    coveredFrom: string;
    contiguous: boolean;
    overlap: { matched: number; n: number };
    items: number;
    stop: string;
    now: string;
    market?: string;
  },
): Promise<void> {
  const market = o.market ?? MARKET;
  await db.execute(
    successOnceStatement({
      job: PS_BACKFILL_JOB,
      market,
      concurrencyKey: psBackfillKey(o.coveredFrom, market),
      scheduledFor: o.coveredFrom,
      now: o.now,
      itemsProcessed: o.items,
      details: {
        coveredFrom: o.coveredFrom,
        contiguous: o.contiguous,
        overlap: o.overlap,
        items: o.items,
        stop: o.stop,
      },
    }),
  );
}

export type PsMarker = { readonly coveredFrom: string; readonly at: string };

/**
 * The marker with the earliest coveredFrom (the widest cover), or null: then nothing back-filled counts. A key range
 * on the success-key index (no LIKE), LIMIT 1. `at` is when the marker was recorded.
 */
export async function readPsBackfillMarker(
  db: Pick<Client, "execute">,
  market = MARKET,
): Promise<PsMarker | null> {
  const p = prefix(market);
  const r = await db.execute({
    sql:
      "SELECT concurrency_key AS k, started_at AS at FROM run_record " +
      "WHERE status = 'success' AND concurrency_key >= ? AND concurrency_key < ? " +
      "ORDER BY concurrency_key LIMIT 1",
    args: [p, `${p.slice(0, -1)};`],
  });
  const row = r.rows[0];
  if (row === undefined) return null;
  const coveredFrom = String(row.k).slice(p.length);
  return DATE.test(coveredFrom) ? { coveredFrom, at: String(row.at) } : null;
}
