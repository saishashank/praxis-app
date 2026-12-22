// D-1924 (CXA-004b): where the frozen CXA-004 look reads its values from. It is built only on the night the session
// floor is met (annCalibration), so no outcome is read before the look. For a session on or after the first stored
// night the values are the ones stored that night; for an earlier one they are computed again from the announcement
// archive, using only items the app had stored by that session's cut-off, and the session is named in `recomputed`.
// Before full coverage (CXA-004a) only price-sensitive items are read, by their publication time: they were
// back-filled, so their storing time says nothing. A missed night after the lock is computed again and named too.
// The outcome is CXA-004's: open after the session to the open 20 sessions later, minus the median of the same return
// over the session's U1 codes. Nothing here writes, logs a value or is read by anything that trades or ranks.
// rows-ok: run once per market at the one look; every read is a key or date range, IN lists chunked at 200.
import type { Client } from "@libsql/client";
import { dedupAnnouncements } from "@/lib/agents/announcementDedup";
import { decisionCutoffUtc } from "@/lib/agents/decisionView";
import { buildEventRow, day0Of, type DayZeroMarket } from "@/lib/agents/events";
import { eventRowOf } from "@/lib/agents/candidates";
import { eventFactFromRow } from "@/lib/agents/families/facts";
import { loadAgentParams } from "@/lib/agents/params";
import type { EventRow as AgentEventRow } from "@/lib/agents/schema";
import { buildAsOfView } from "@/lib/cortex/pit/asOfView";
import type { AsOfView, EventRow } from "@/lib/cortex/pit/types";
import { loadStageRows, worldFromRows } from "@/lib/cortex/stage";
import { marketHoursOf } from "@/lib/cortex/store/movers";
import { nextTradingDay, type CalendarRow } from "@/lib/data/calendar";
import { loadCalendarRows } from "@/lib/data/calendarAdmin";
import { FULL_COVERAGE_FROM } from "@/lib/data/psBackfill";
import { filterCountedEvidence } from "@/lib/llm/lookahead";
import { benchmarkIndexOf, staticProfile } from "@/lib/market/staticProfile.mjs";
import { ANN_LABEL_KEYS, type DayReading, type PanelReader } from "../lineages/annAngles";
import { LABEL_VALUE, type LabelKind } from "../lineages/labels";
import {
  ANN_VALUE_ANGLES,
  annNightValues,
  annValueOf,
  firstStoredSession,
  readAnnNights,
  type AnnNight,
} from "./store";

export const ANN_OUTCOME_SESSIONS = 20; // threshold-ok: CXA-004 the outcome horizon
const SESSION_CHUNK = 20; // threshold-ok: sessions of archive items per read
const LOOKBACK_BARS = 30; // threshold-ok: enough adjusted bars to hold the entry and exit sessions

/** The reader, plus the sessions whose values were computed again (reported beside the verdict). */
export type AnnPanelReader = PanelReader & { readonly recomputed: ReadonlySet<string> };

type Item = {
  readonly source: string;
  readonly ann_id: string;
  readonly code: string;
  readonly published_at: string;
  /** The instant the item counts as known: its publication, or when the app first stored it if later. */
  readonly visibleAt: string;
  readonly sessionD: string;
  readonly type: string | null;
  readonly priceSensitive: 0 | 1;
  readonly title: string;
};

const str = (v: unknown): string => String(v);

/**
 * The instant an archived item counts as known for a recomputed session, or null when it is not read at all.
 * `psOnly` non-empty means a back-fill marker is in force (CXA-004a).
 */
export function visibleAt(
  row: { publishedAt: string; knownAt: string; sessionD: string; priceSensitive: number },
  backfilled: boolean,
): string | null {
  if (backfilled && row.sessionD < FULL_COVERAGE_FROM)
    return row.priceSensitive === 1 ? row.publishedAt : null;
  return Date.parse(row.knownAt) > Date.parse(row.publishedAt) ? row.knownAt : row.publishedAt;
}

async function loadItems(
  db: Client,
  market: string,
  sessions: readonly string[],
  backfilled: boolean,
): Promise<Item[]> {
  const out: Item[] = [];
  for (let i = 0; i < sessions.length; i += SESSION_CHUNK) {
    const chunk = sessions.slice(i, i + SESSION_CHUNK);
    // rows-ok: index range (market, session_d) over 20 sessions of announcements
    const r = await db.execute({
      sql:
        "SELECT source, ann_id, code, published_at, known_at, session_d, type, price_sensitive, title " +
        "FROM announcement_archive WHERE market = ? AND session_d >= ? AND session_d <= ?",
      args: [market, chunk[0]!, chunk[chunk.length - 1]!],
    });
    for (const x of r.rows) {
      const priceSensitive = Number(x.price_sensitive) === 1 ? 1 : 0;
      const seen = visibleAt(
        {
          publishedAt: str(x.published_at),
          knownAt: str(x.known_at),
          sessionD: str(x.session_d),
          priceSensitive,
        },
        backfilled,
      );
      if (seen === null) continue;
      out.push({
        source: str(x.source),
        ann_id: str(x.ann_id),
        code: str(x.code),
        published_at: str(x.published_at),
        visibleAt: seen,
        sessionD: str(x.session_d),
        type: x.type === null ? null : str(x.type),
        priceSensitive,
        title: str(x.title),
      });
    }
  }
  return out;
}

/** The day-0 facts of an item the app never built an event for, from adjusted bars up to day 0. */
function dayZeroOf(
  view: AsOfView,
  code: string,
  day0: string,
  need: number,
  benchmark: string,
): DayZeroMarket | null {
  const t = view.sessions.indexOf(day0);
  if (t < 0) return null;
  const bars = view.adj(code, t, need);
  const n = bars.adj.length;
  const idx = view.index(benchmark, t, 2);
  if (n < 2 || bars.adj[n - 1]!.d !== day0 || idx.length < 2 || idx[1]!.d !== day0) return null;
  return {
    close0: bars.adj[n - 1]!.close,
    closePrev: bars.adj[n - 2]!.close,
    index0: idx[1]!.close,
    indexPrev: idx[0]!.close,
    volumes: bars.adjVolume,
  };
}

/** The events of the archive items: the stored event row where the app built one, else built from the item. */
async function eventsOf(
  db: Client,
  market: string,
  items: readonly Item[],
  from: string,
  to: string,
  view: AsOfView,
  calendar: readonly CalendarRow[],
): Promise<Map<string, EventRow[]>> {
  const p = await loadAgentParams(db);
  const hours = await marketHoursOf(db, market);
  // rows-ok: the market's event rows whose day 0 is inside the loaded span, read once at the look
  const stored = await db.execute({
    sql: "SELECT * FROM event WHERE market = ? AND day0_d >= ? AND day0_d <= ?",
    args: [market, from, to],
  });
  const byKey = new Map<string, AgentEventRow>();
  for (const r of stored.rows) {
    const row = eventRowOf(r as Record<string, unknown>);
    byKey.set(`${row.source}|${row.ann_id}`, row);
  }
  const day0s = new Map<string, { day0: string; timed: boolean }>();
  for (const a of items) {
    try {
      day0s.set(
        `${a.source}|${a.ann_id}`,
        day0Of(a.published_at, calendar, hours, p.windows.day0CloseOffsetMin),
      );
    } catch {
      // D-1899: an item with no day 0 gives no event
    }
  }
  const { duplicates } = dedupAnnouncements(
    items.flatMap((a) => {
      const d0 = day0s.get(`${a.source}|${a.ann_id}`);
      return d0 === undefined ? [] : [{ ...a, session: d0.day0 }];
    }),
    {
      calendar,
      windowSessions: p.entry.dedupWindowSessions,
      threshold: p.entry.dedupMinhashThreshold,
    },
  );
  const benchmark = benchmarkIndexOf(market);
  const out = new Map<string, EventRow[]>();
  for (const a of items) {
    const key = `${a.source}|${a.ann_id}`;
    let row = byKey.get(key);
    let low: bigint | null = null;
    if (row === undefined) {
      const d0 = day0s.get(key);
      if (d0 === undefined || duplicates.has(key)) continue;
      row = buildEventRow(
        market,
        { ...a, price_sensitive: a.priceSensitive },
        d0,
        dayZeroOf(view, a.code, d0.day0, p.windows.volumeRatio + 2, benchmark),
        p,
      );
    }
    const t = view.sessions.indexOf(row.day0_d);
    if (t >= 0) {
      const bar = view.bars(a.code, t, 1)[0];
      if (bar !== undefined && bar.d === row.day0_d) low = bar.low;
    }
    if (!out.has(row.code)) out.set(row.code, []);
    out.get(row.code)!.push({ ...eventFactFromRow(row, low), publishedAt: a.visibleAt });
  }
  return out;
}

/** session -> code -> the mean value of the labels of the announcements of that session (D-1870 applies). */
async function labelValues(
  db: Client,
  market: string,
  kind: LabelKind,
  items: readonly Item[],
  cutoffOf: (d: string) => number,
): Promise<Map<string, Map<string, number>>> {
  // rows-ok: the newest machine label of each announcement for one kind
  const r = await db.execute({
    sql:
      "SELECT announcement_id, value, model_id, MAX(produced_at) AS p FROM text_label " +
      "WHERE market = ? AND label_kind = ? GROUP BY announcement_id",
    args: [market, kind],
  });
  const byId = new Map(items.map((a) => [`${a.source}|${a.ann_id}`, a]));
  const found = r.rows.flatMap((x) => {
    const a = byId.get(str(x.announcement_id));
    const value = LABEL_VALUE[kind][str(x.value)];
    if (a === undefined || value === undefined) return [];
    if (Date.parse(a.visibleAt) > cutoffOf(a.sessionD)) return [];
    return [{ d: a.sessionD, code: a.code, value, model: str(x.model_id) }];
  });
  const kept = filterCountedEvidence(found, (e) => ({ modelId: e.model, evidenceD: e.d })).kept;
  const sums = new Map<string, Map<string, number[]>>();
  for (const e of kept) {
    if (!sums.has(e.d)) sums.set(e.d, new Map());
    const codes = sums.get(e.d)!;
    if (!codes.has(e.code)) codes.set(e.code, []);
    codes.get(e.code)!.push(e.value);
  }
  return new Map(
    [...sums].map(([d, codes]) => [
      d,
      new Map([...codes].map(([c, v]) => [c, v.reduce((s, x) => s + x, 0) / v.length])),
    ]),
  );
}

/** code -> CXA-004 outcome of session index `t`; empty when the 20 sessions have not passed or no U1 code has one. */
export function annOutcomes(
  view: AsOfView,
  t: number,
  codes: readonly string[],
): Map<string, number> {
  const entry = view.sessions[t + 1];
  const exitT = t + 1 + ANN_OUTCOME_SESSIONS;
  const exit = view.sessions[exitT];
  if (entry === undefined || exit === undefined) return new Map();
  const raw = new Map<string, number>();
  for (const code of codes) {
    const bars = view.adj(code, exitT, LOOKBACK_BARS).adj;
    const a = bars.find((b) => b.d === entry);
    const b = bars.find((x) => x.d === exit);
    if (a === undefined || b === undefined || a.open <= 0n) continue;
    raw.set(code, Number(b.open) / Number(a.open) - 1); // money-float-ok: a return, not money
  }
  const u1 = [...raw]
    .filter(([code]) => view.tier(code, t) === "U1")
    .map(([, r]) => r)
    .sort((x, y) => x - y);
  if (u1.length === 0) return new Map();
  const mid = u1.length >> 1;
  const median = u1.length % 2 === 1 ? u1[mid]! : (u1[mid - 1]! + u1[mid]!) / 2;
  return new Map([...raw].map(([code, r]) => [code, r - median]));
}

/** The `PanelLoader` of annCalibration. */
export async function annPanelLoader(
  db: Client,
  market: string,
  sessions: readonly string[],
  keys: readonly string[],
  psOnly: ReadonlySet<string> = new Set(),
): Promise<AnnPanelReader> {
  const calendar = await loadCalendarRows(db, market);
  const params = await loadAgentParams(db);
  const zone = staticProfile(market).decisionCutoffZone!;
  const lock = await firstStoredSession(db, market);
  const nights = await readAnnNights(
    db,
    market,
    sessions.filter((d) => lock !== null && d >= lock),
  );
  const recomputed = new Set(sessions.filter((d) => !nights.has(d)));
  // the outcome needs the sessions after the last one asked for
  let end = sessions[sessions.length - 1]!;
  for (let i = 0; i <= ANN_OUTCOME_SESSIONS; i += 1) end = nextTradingDay(end, calendar);
  const rows = await loadStageRows(db, {
    market,
    d: end,
    params,
    calendar,
    liveIngestBound: false,
    heldCodes: [],
    from: sessions[0]!,
  });
  const world = worldFromRows(rows, {
    market,
    cutoffHhmm: params.decisionCutoff,
    calendar,
    params,
  });
  const bare = buildAsOfView({ ...world, events: new Map() });
  const first = rows.sessions[0]!;
  const items = await loadItems(db, market, rows.sessions, psOnly.size > 0);
  const events = await eventsOf(db, market, items, first, end, bare, calendar);
  const view = buildAsOfView({ ...world, events });
  const indexOf = new Map(view.sessions.map((d, i) => [d, i]));

  const cutoffOf = (d: string): number =>
    Date.parse(decisionCutoffUtc(d, params.decisionCutoff, zone));
  const labels = new Map<string, Map<string, Map<string, number>>>();
  for (const kind of ANN_LABEL_KEYS.filter((k) => keys.includes(k)))
    labels.set(kind, await labelValues(db, market, kind as LabelKind, items, cutoffOf));

  type Day = { night: AnnNight; outcomes: Map<string, number> } | null;
  const days = new Map<string, Day>();
  const dayOf = (d: string): Day => {
    let v = days.get(d);
    if (v !== undefined) return v;
    const t = indexOf.get(d);
    if (t === undefined) v = null;
    else {
      let night = nights.get(d);
      if (night === undefined) {
        const active = rows.members?.get(d);
        const codes = view.codes(t).filter((c) => active === undefined || active.has(c));
        // the sector measure reads the session's codes only, as on the night
        night = annNightValues({ ...view, codes: (i) => (i === t ? codes : view.codes(i)) }, t);
      }
      v = { night, outcomes: annOutcomes(view, t, night.codes) };
    }
    days.set(d, v);
    return v;
  };

  const read = (key: string, d: string): DayReading | null => {
    const byLabel = labels.get(key);
    // the eleven angles with no compute are absent: the look leaves them out as inconclusive
    if (byLabel === undefined && !ANN_VALUE_ANGLES.includes(key)) return null;
    const day = dayOf(d);
    if (day === null) return null;
    const scores: number[] = [];
    const outcomes: number[] = [];
    for (const code of day.night.codes) {
      const score =
        byLabel === undefined
          ? annValueOf(day.night, code, key)
          : (byLabel.get(d)?.get(code) ?? null);
      const outcome = day.outcomes.get(code);
      if (score === null || outcome === undefined) continue;
      scores.push(score);
      outcomes.push(outcome);
    }
    return scores.length === 0 ? null : { scores, outcomes };
  };
  return Object.assign(read, { recomputed });
}
