// D-1903: dividend history for the historic probe check (A-D4-05), derived from the Yahoo history files
// the M15 pull keeps (one `<CODE>.json` per code with `timestamps`, `close` and `adjclose`). Yahoo's
// adjusted close carries every cash distribution as a back-adjustment factor: across an ex-date the
// ratio adjclose/close steps up by 1 / (1 - dps / prior close), so dps = prior close x (1 - r(t-1) /
// r(t)). Prod holds no dividend actions (corporate_action has none), so this is the only history the
// measure can be tested on. Read only; a local replay input, never written to the database.
// Point in time: a record is known at its ex-date (the measure reads only ex-dates <= tonight).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CorpActionRecord } from "@/lib/arena/corpActions";
import { homeProfile } from "@/lib/market/staticProfile.mjs";

/** A ratio step smaller than this is rounding in the vendor's adjustment, not a distribution. */
export const DIVIDEND_MIN_STEP = 0.0005; // threshold-ok: 0.05 % of the price
/** A step bigger than this is a capital event (split, return of capital), not a cash dividend. */
export const DIVIDEND_MAX_STEP = 0.25; // threshold-ok: 25 % of the price in one go

export type PriceHistoryFile = {
  readonly timestamps: readonly number[];
  readonly close: readonly (number | null)[];
  readonly adjclose: readonly (number | null)[];
  /** The exchange's time zone (Yahoo `tz`): bars are stamped at the local open, 23:00 UTC in summer. */
  readonly tz?: string;
};

/** Yahoo's own dividend events (`events=div`): unix seconds -> { amount, date }. */
export type DividendEvents = Readonly<
  Record<string, { readonly amount?: number; readonly date?: number }>
>;

const DEFAULT_TZ: string = homeProfile().tz!;

/** The market date of a Yahoo timestamp, in the exchange's own zone (never UTC: AEDT opens at 23:00Z). */
export function marketDay(sec: number, tz = DEFAULT_TZ): string {
  // one formatter per zone: building one per bar (millions of ICU objects) crashed the replay
  let f = FORMATTERS.get(tz);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    FORMATTERS.set(tz, f);
  }
  return f.format(new Date(sec * 1000)); // threshold-ok: seconds to milliseconds
}
const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

const record = (code: string, d: string, dps: number, source: string): CorpActionRecord => ({
  id: `derived:${code}:${d}`,
  code,
  type: "cash_dividend",
  exDate: d,
  payload: { dps: Number(dps.toPrecision(6)), source }, // threshold-ok: significant digits kept
  knownAt: `${d}T00:00:00.000Z`,
});

/** Yahoo's explicit dividend events as records with ex-date >= from, oldest first. */
export function dividendsFromEvents(
  code: string,
  events: DividendEvents,
  from = "0000-00-00",
  tz = DEFAULT_TZ,
): CorpActionRecord[] {
  const out: CorpActionRecord[] = [];
  for (const e of Object.values(events)) {
    if (typeof e.amount !== "number" || typeof e.date !== "number" || !(e.amount > 0)) continue;
    const d = marketDay(e.date, tz);
    if (d >= from) out.push(record(code, d, e.amount, "yahoo_events"));
  }
  return out.sort((a, b) => (a.exDate < b.exDate ? -1 : a.exDate > b.exDate ? 1 : 0));
}

/** Cash dividends per share implied by the adjusted-close factor, oldest first. */
export function dividendsFromAdjClose(
  code: string,
  h: PriceHistoryFile,
  from = "0000-00-00",
): CorpActionRecord[] {
  const out: CorpActionRecord[] = [];
  let prev: { ratio: number; close: number } | null = null;
  for (let i = 0; i < h.timestamps.length; i++) {
    const c = h.close[i];
    const a = h.adjclose[i];
    if (c === null || c === undefined || a === null || a === undefined || c <= 0 || a <= 0)
      continue;
    const ratio = a / c;
    if (prev !== null) {
      const step = 1 - prev.ratio / ratio;
      if (step > DIVIDEND_MIN_STEP && step < DIVIDEND_MAX_STEP) {
        const d = marketDay(h.timestamps[i]!, h.tz);
        if (d >= from) out.push(record(code, d, prev.close * step, "yahoo_adjclose"));
      }
    }
    prev = { ratio, close: c };
  }
  return out;
}

/**
 * Every `<CODE>.json` in each of `dirs` -> dividends with ex-date >= from, by code. A file with
 * Yahoo's explicit `dividends` events uses them; a price file without events uses the adjclose factor.
 * Dirs later in the list add only ex-dates the earlier ones lack (one dividend per code and ex-date).
 */
export function loadDerivedDividends(
  dirs: readonly string[],
  from: string,
): { byCode: Map<string, CorpActionRecord[]>; rows: number; files: number; last: string | null } {
  const byCode = new Map<string, CorpActionRecord[]>();
  let rows = 0;
  let files = 0;
  let last: string | null = null;
  for (const dir of dirs) {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      const code = f.slice(0, -".json".length);
      const h = JSON.parse(readFileSync(join(dir, f), "utf8")) as Partial<PriceHistoryFile> & {
        dividends?: DividendEvents;
        fetched_at?: string;
      };
      const events =
        h.dividends !== undefined && Object.keys(h.dividends).length > 0 ? h.dividends : null;
      let list: CorpActionRecord[];
      let end: string | null = null;
      if (Array.isArray(h.timestamps) && Array.isArray(h.close) && Array.isArray(h.adjclose)) {
        list =
          events !== null
            ? dividendsFromEvents(code, events, from, h.tz)
            : dividendsFromAdjClose(code, h as PriceHistoryFile, from);
        const n = h.timestamps.length;
        if (n > 0) end = marketDay(h.timestamps[n - 1]!, h.tz);
      } else if (h.dividends !== undefined) {
        list = events === null ? [] : dividendsFromEvents(code, events, from, h.tz);
        end = typeof h.fetched_at === "string" ? h.fetched_at.slice(0, 10) : null; // threshold-ok: ISO date prefix
      } else continue;
      files += 1;
      if (end !== null && (last === null || end > last)) last = end;
      if (list.length === 0) continue;
      const have = byCode.get(code) ?? [];
      const days = new Set(have.map((a) => a.exDate));
      const add = list.filter((a) => !days.has(a.exDate));
      byCode.set(code, [...have, ...add]);
      rows += add.length;
    }
  }
  return { byCode, rows, files, last };
}
