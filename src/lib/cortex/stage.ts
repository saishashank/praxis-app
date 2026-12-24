// The Cortex nightly stage (M15 P2; docs/M15_design.md 2 "P2", 3, 3a, 3c "Live hook"; D-265, D-266,
// D-280, D-281, D-289, D-307, D-321, D-332, D-336). Batch 2b calls `cortexStage` once per night after
// the v1 rule interpreter (`runVersions`) and before the cohort loop:
//
//   loadStageRows      DB reads -> plain rows (bars, tiers, indexes, shorts, events, corporate actions
//                      with provenance, index changes, industry, halts)
//   worldFromRows      PURE: rows -> `AsOfWorld`
//   buildNightInputs   PURE: world view + store reads + books -> `NightInputs`
//   runNight           the pure core (src/lib/cortex/night.ts)
//   persistNight       night, manifest, features, abstain, shadow and blocked decisions (one write)
//
// The LIVE-arm decision rows are written by `persistLiveDecisions` AFTER the cohort loop, once batch 2b
// knows which decisions became orders (the tables are append-only, so the signal, card and order links
// cannot be added later). Batch 3 scores would-have outcomes with `scoreOutcomes`.
//
// V1 stays unchanged while every family is `shadow` (D-280/D-281): the stage only WRITES cortex_* rows.
// The data window the live world carries is bounded (`STAGE_BAR_SESSIONS` raw sessions per code,
// `STAGE_INDEX_DAYS` calendar days of index closes) so a night reads a bounded amount of history.
import { listingFloor } from "@/lib/data/listing";
import type { Client } from "@libsql/client";
import { eventRowOf } from "@/lib/agents/candidates";
import type { IndexViewBar, ViewBar } from "@/lib/agents/decisionView";
import { decisionCutoffUtc } from "@/lib/agents/decisionView";
import { eventFactFromRow } from "@/lib/agents/families/facts";
import type { Family, RegimeLabel, StopSpec, Tier } from "@/lib/agents/families/types";
import { loadAgentParams, type AgentParams } from "@/lib/agents/params";
import { controlStates } from "@/lib/agents/controls";
import type { LimitFillOutcome } from "@/lib/arena/fills";
import { cardIdOf } from "@/lib/agents/cards";
import { assertBar } from "@/lib/arena/fills";
import { COST_PROFILES, cohortCostProfile } from "@/lib/arena/costs";
import { carriesSleeve, parseCohortParams, sha256Hex, type CohortParams } from "@/lib/arena/cohort";
import { loadExecutions, loadUnresolvedCohorts } from "@/lib/arena/cohortWriter";
import type { CorpActionRecord } from "@/lib/arena/corpActions";
import {
  balancesFromRows,
  pendingSettlements,
  type LedgerFill,
  type QtyAdjustment,
} from "@/lib/arena/ledger";
import { loadLedgerFills, loadLedgerRows, toBig } from "@/lib/arena/ledgerWriter";
import { loadQtyAdjustments } from "@/lib/arena/corpActionWriter";
import { derivePositions } from "@/lib/arena/nav";
import { priceMicro } from "@/lib/arena/marketData";
import { addDays, nextTradingDay, sessionsBetween, type CalendarRow } from "@/lib/data/calendar";
import { parseNote, stateOf } from "@/lib/data/corporateActions/rules.mjs";
import type { Micro } from "@/lib/money/micro";
import { scopedPrng } from "@/lib/stats/rng";
import type { CellStatistic } from "@/lib/stats/cells";
import type { AngleDef, AngleStatus, AngleValue } from "./angles/types";
import { trialId } from "./angles/trial";
import {
  atr20Micro,
  baseBookId,
  familyPlan,
  wouldHaveOutcome,
  type BookState,
  type Decision,
  type FamilyNightRule,
  type FamilyStatusMap,
  type NightChallenger,
  type NightInputs,
  type NightOutput,
  type StateRef,
} from "./night";
import { marketMoney } from "@/lib/arena/marketMoney";
import { homeProfile, staticProfile } from "@/lib/market/staticProfile.mjs";
import { groupOf } from "./gates/portfolio";
import { stageTablesFor } from "./stageTables.mjs";
import { runNight } from "./night";
import { profileReaders } from "./profileReaders";
import { buildAsOfView } from "./pit/asOfView";
import type {
  AsOfView,
  AsOfWorld,
  EventRow,
  HaltRow,
  IndexChangeRow,
  IndexCode,
  IndustryRow,
  InputKind,
  ShortPoint,
  TierRow,
} from "./pit/types";
import { openTimeChecks } from "./gates/openTime";
import type { MoversNight } from "./moversNight";
import {
  advanceHaltWatch,
  armHaltResumes,
  loadMoversNight,
  loadMoversParams,
  marketHoursOf,
  recordCreepFlags,
  writeSectorComposite,
} from "./store/movers";
import { stepCorpAction, type CorpActionState, type CorpActionStep } from "./states/corpAction";
import { stepHalt, type HaltState, type HaltStep } from "./states/halt";
import { stepPromotion } from "./states/promotion";
import { DEFAULT_STATES_PARAMS, type StatesParams } from "./states/types";
import type { OpenId, OpenTraceEntry } from "./gates/types";
import type { CortexMap } from "./score/types";
import { insertProbeRows, openProbeAngles, probeRowsOf } from "./learn/baseStore";
import type {
  CandidateSource,
  CorpActionProvenance,
  CorpActionStatus,
  CortexCorpAction,
} from "./states/types";
import {
  CORTEX_FAMILIES,
  cellsOfKind,
  familyStatusMap,
  insertAbstain,
  insertDecisions,
  insertFeatureRows,
  insertManifest,
  insertNight,
  insertState,
  insertOutcome,
  isLearnerRow,
  learnerHistory,
  mapInForce,
  latestMaps,
  latestPassports,
  statesInForce,
  unscoredDecisions,
  type CortexFamily,
  type DecisionRow,
  type FeatureRow,
  type MapRow,
  type PassportRow,
  type StateKind,
} from "./store";
import { runResearchNight } from "@/lib/research/night";
import { recordAnnValues } from "@/lib/research/annValues/store";

// ---- constants --------------------------------------------------------------------------------------

/** Raw sessions of bars per code the live world carries (angles' longest warm-up is about 312, D-325). */
export const STAGE_BAR_SESSIONS = 420; // threshold-ok: bounded read window, not a rule
/** Calendar days of index closes (regime needs 1,281 closes). */
export const STAGE_INDEX_DAYS = 2100; // threshold-ok: bounded read window, not a rule
/** Calendar days of ASIC short-interest points. */
export const STAGE_SHORT_DAYS = 400; // threshold-ok: bounded read window, not a rule
/** Ledger cell kind that carries a matched-setup `CellStatistic` as its result (the import writes it). */
export const MATCHED_CELL_KIND = "matched_cell";
/** `signal.variant` of every Cortex signal (design 3 note). */
export const CORTEX_VARIANT = "cortex";

const V1_FAMILIES: readonly Family[] = ["F1", "F2", "F3", "F4", "F5", "F6"];
/** The v1 live universe tiers of each family (rankScore.ts FAMILY_TIERS; F5 on U2/U3 with ARN-011). */
export const DEFAULT_FAMILY_TIERS: Readonly<Record<Family, readonly Tier[]>> = {
  F1: ["U1"],
  F2: ["U1", "U2"],
  F3: ["U1", "U2"],
  F4: ["U1"],
  F5: ["U2", "U3"],
  F6: ["U1", "U2"],
};

const text = (v: unknown): string => String(v);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const isV1Family = (f: string): f is Family => (V1_FAMILIES as readonly string[]).includes(f);

// ---- ids (deterministic; batch 2b and the tests use the same functions) -----------------------------------

/** `signal.rule_version` of a Cortex signal (design 3 note). */
export const cortexRuleVersion = (family: Family, mapRuleVersion: string): string =>
  `${family}.cortex.${mapRuleVersion}`;

export const cortexSignalId = (
  market: string,
  d: string,
  family: Family,
  ruleVersion: string,
  code: string,
): string => `sig:${market}:${d}:${family}:${ruleVersion}:${CORTEX_VARIANT}:${code}`;

/** The v1 entry order id (batch2b `entryOrderId`; a test asserts they agree). */
export const cortexOrderId = (cohortId: string, d: string, code: string): string =>
  `EN:${cohortId}:${d}:${code}`;

export { cardIdOf };

// ---- corporate-action provenance (D-321) -------------------------------------------------------------------

export type ActionRow = {
  readonly id: string;
  readonly code: string;
  readonly type: string;
  readonly exDate: string;
  readonly payload: Readonly<Record<string, unknown>>;
  /** `corporate_action.known_at` (GL-02): set once at confirmation. */
  readonly knownAt: string | null;
  /** `corporate_action.evidence_json` parsed (`{sources: [{src, ref}]}`), or null. */
  readonly evidence: unknown;
};
export type ActionEventRow = {
  readonly actionId: string;
  /** `corporate_action_event.at`. */
  readonly at: string;
  readonly status: string;
  readonly note: string | null;
};

const isSource = (s: unknown): s is CandidateSource =>
  s === "announcement" || s === "vendor" || s === "price";

/**
 * D-321 producer: one `CortexCorpAction` per action row. `sources` = evidence_json sources plus every
 * `add_source` note; `status` from the newest event (queued pending/owner/blocked and an action with
 * no event read `pending`); the action is known at the FIRST event for a pending row (first
 * ingestion) and at `known_at` for a confirmed one (null = known since before the column, the view
 * then applies the ex-date rule). A vendor-only confirmed row therefore carries sources ["vendor"],
 * which the state machine never re-bases on.
 */
export function corpActionsWithProvenance(
  actions: readonly ActionRow[],
  events: readonly ActionEventRow[],
): CortexCorpAction[] {
  const byAction = new Map<string, ActionEventRow[]>();
  for (const e of events) {
    const list = byAction.get(e.actionId) ?? [];
    list.push(e);
    byAction.set(e.actionId, list);
  }
  const out: CortexCorpAction[] = [];
  for (const a of actions) {
    const evs = byAction.get(a.id) ?? [];
    const sources = new Set<CandidateSource>();
    const ev = a.evidence as { sources?: unknown } | null;
    if (ev !== null && typeof ev === "object" && Array.isArray(ev.sources)) {
      for (const s of ev.sources) {
        const src = (s as { src?: unknown } | null)?.src;
        if (isSource(src)) sources.add(src);
      }
    }
    for (const e of evs) {
      const added = (parseNote(e.note) as { add_source?: { src?: unknown } }).add_source;
      if (added !== undefined && added !== null && isSource(added.src)) sources.add(added.src);
    }
    const latest = evs.length === 0 ? null : evs[evs.length - 1]!;
    const state = stateOf(latest === null ? null : { status: latest.status, note: latest.note });
    const status: CorpActionStatus =
      state.state === "confirmed"
        ? "confirmed"
        : state.state === "reversed"
          ? "reversed"
          : state.state === "rejected"
            ? "rejected"
            : "pending";
    const knownAt = status === "pending" ? (evs.length === 0 ? null : evs[0]!.at) : a.knownAt;
    const provenance: CorpActionProvenance = { sources: [...sources].sort(), status };
    out.push({
      id: a.id,
      code: a.code,
      type: a.type,
      exDate: a.exDate,
      payload: a.payload,
      knownAt,
      ...provenance,
    });
  }
  return out;
}

// ---- rows read from the database ------------------------------------------------------------------------------

export type StageRows = {
  /** D-1924: the universe codes of each session, only when `from` was asked for. */
  readonly members?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Rows the reads returned (bars, shorts, events, corporate actions, index closes, tier rows). */
  readonly readCounts: Readonly<Record<string, number>>;
  readonly sessions: readonly string[];
  readonly bars: ReadonlyMap<string, readonly ViewBar[]>;
  readonly tiers: ReadonlyMap<string, readonly TierRow[]>;
  readonly halts: ReadonlyMap<string, readonly HaltRow[]>;
  readonly index: Partial<Record<IndexCode, readonly IndexViewBar[]>>;
  readonly shorts: ReadonlyMap<string, readonly ShortPoint[]>;
  readonly events: ReadonlyMap<string, readonly EventRow[]>;
  readonly corpActions: ReadonlyMap<string, readonly CorpActionRecord[]>;
  /** null = the DAT-234 list was never loaded (G08 fails closed). */
  readonly indexChanges: ReadonlyMap<string, readonly IndexChangeRow[]> | null;
  readonly industry: ReadonlyMap<string, readonly IndustryRow[]>;
  readonly schemaSha: string;
};

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const list = m.get(k);
  if (list === undefined) m.set(k, [v]);
  else list.push(v);
}

/** PURE: rows -> the world the as-of view is built from. */
export function worldFromRows(
  rows: StageRows,
  o: { market: string; cutoffHhmm: string; calendar: readonly CalendarRow[]; params: AgentParams },
): AsOfWorld {
  return {
    market: o.market,
    sessions: rows.sessions,
    cutoffHhmm: o.cutoffHhmm,
    calendar: o.calendar,
    schemaSha: rows.schemaSha,
    bars: rows.bars,
    tiers: rows.tiers,
    index: rows.index,
    shorts: rows.shorts,
    events: rows.events,
    corpActions: rows.corpActions,
    indexChanges: rows.indexChanges,
    industry: rows.industry,
    halts: rows.halts,
    regimeParams: o.params,
  };
}

export type LoadOptions = {
  readonly market: string;
  readonly d: string;
  readonly params: AgentParams;
  readonly calendar: readonly CalendarRow[];
  /** Live runs: a bar ingested after the cut-off does not exist for the night (decisionView). */
  readonly liveIngestBound: boolean;
  readonly heldCodes: readonly string[];
  /**
   * D-1924 (the CXA-004 look only): load every session from this one to `d`, each with the same warm-up as a night,
   * and every code that was in the universe in that span. Absent (every night): the bounded window of one night.
   */
  readonly from?: string;
};

/** Codes per IN list (well under the SQLite variable limit). */
const IN_CHUNK = 400; // threshold-ok: query chunk size
function chunksOf<T>(xs: readonly T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

const MIN_CALENDAR_SPAN_DAYS = 14; // threshold-ok: slack before the first session

export async function loadStageRows(db: Client, o: LoadOptions): Promise<StageRows> {
  const { market, d } = o;
  const profile = staticProfile(market);
  const readers = profileReaders(profile); // CXA-002 e, f, g: an M20 rule set throws `not built (M20)` here
  const cutoff = decisionCutoffUtc(d, o.params.decisionCutoff, profile.decisionCutoffZone!);
  const span = Math.ceil((STAGE_BAR_SESSIONS * 7) / 5) + MIN_CALENDAR_SPAN_DAYS; // threshold-ok: weekdays to days
  const start = o.from ?? d;
  const all = sessionsBetween(addDays(start, -span), d, o.calendar);
  const sessions =
    o.from === undefined
      ? all.slice(-STAGE_BAR_SESSIONS)
      : all.slice(Math.max(0, all.filter((x) => x < start).length - STAGE_BAR_SESSIONS + 1));
  const first = sessions[0] ?? d;

  // universe rows (tier and halt flag per session, kept as change points)
  const uni = await db.execute({
    sql: `SELECT code, d, tier, halted FROM universe_snapshot
          WHERE market = ? AND d >= ? AND d <= ? AND status = 'active' ORDER BY code, d`,
    args: [market, first, d],
  });
  const tiers = new Map<string, TierRow[]>();
  const halts = new Map<string, HaltRow[]>();
  const lastTier = new Map<string, string>();
  const lastHalt = new Map<string, boolean>();
  const onD = new Set<string>();
  const members = o.from === undefined ? undefined : new Map<string, Set<string>>();
  for (const r of uni.rows) {
    const code = text(r.code);
    if (members !== undefined) {
      const day = text(r.d);
      if (!members.has(day)) members.set(day, new Set());
      members.get(day)!.add(code);
    }
    const tier = text(r.tier);
    const halted = toBig(r.halted) === 1n;
    if (text(r.d) === d) onD.add(code);
    if (lastTier.get(code) !== tier) {
      push(tiers, code, { d: text(r.d), tier: tier as Tier });
      lastTier.set(code, tier);
    }
    if (lastHalt.get(code) !== halted) {
      push(halts, code, { d: text(r.d), halted });
      lastHalt.set(code, halted);
    }
  }
  const wanted = new Set<string>([...(members === undefined ? onD : tiers.keys()), ...o.heldCodes]);

  // bars
  const wantedList = [...wanted].sort(cmp);
  const barRows: Record<string, unknown>[] = [];
  for (const chunk of chunksOf(wantedList, IN_CHUNK)) {
    const barArgs: (string | number)[] = [market, first, d];
    if (o.liveIngestBound) barArgs.push(cutoff);
    barArgs.push(...chunk);
    const rs = await db.execute({
      sql: `SELECT code, d, o, h, l, c, volume FROM price_bar
            WHERE market = ? AND d >= ? AND d <= ?${o.liveIngestBound ? " AND ingested_at <= ?" : ""}
              AND code IN (${chunk.map(() => "?").join(", ")})
              AND ${listingFloor("price_bar")}
            ORDER BY code, d`,
      args: barArgs,
    });
    for (const r of rs.rows) barRows.push(r as Record<string, unknown>);
  }
  const bars = new Map<string, ViewBar[]>();
  for (const r of barRows) {
    const code = text(r.code);
    const bar: ViewBar = {
      d: text(r.d),
      open: priceMicro(r.o),
      high: priceMicro(r.h),
      low: priceMicro(r.l),
      close: priceMicro(r.c),
      volume: toBig(r.volume),
    };
    try {
      assertBar({
        openMicro: bar.open,
        highMicro: bar.high,
        lowMicro: bar.low,
        closeMicro: bar.close,
      });
    } catch {
      continue; // a malformed bar is unusable evidence (DAT-200 flags it)
    }
    push(bars, code, bar);
  }

  // indexes (AXJO is bounded by its publication; the US closes by the index_us rule in the view)
  const idxRs = await db.execute({
    sql: `SELECT index_code, d, c_micro, published_at FROM index_bar
          WHERE market = ? AND d >= ? AND d <= ? ORDER BY index_code, d`,
    args: [market, addDays(start, -STAGE_INDEX_DAYS), d],
  });
  const index: Partial<Record<IndexCode, IndexViewBar[]>> = {};
  for (const r of idxRs.rows) {
    const code = text(r.index_code) as IndexCode;
    if (!profile.indexCodes.includes(code)) continue;
    if (code === profile.benchmarkIndex && !(text(r.published_at) < cutoff)) continue;
    (index[code] ??= []).push({ d: text(r.d), close: toBig(r.c_micro) });
  }

  // ASIC short interest
  const shortRows: Record<string, unknown>[] = [];
  for (const chunk of chunksOf(wantedList, IN_CHUNK)) {
    const rs = await db.execute({
      sql: `SELECT code, as_of, short_ppm FROM short_interest
            WHERE market = ? AND as_of <= ? AND as_of >= ? AND published_at < ?
              AND code IN (${chunk.map(() => "?").join(", ")}) ORDER BY code, as_of`,
      args: [market, d, addDays(start, -STAGE_SHORT_DAYS), cutoff, ...chunk],
    });
    for (const r of rs.rows) shortRows.push(r as Record<string, unknown>);
  }
  const shorts = new Map<string, ShortPoint[]>();
  for (const r of shortRows) {
    push(shorts, text(r.code), { asOf: text(r.as_of), ppm: Number(r.short_ppm) });
  }

  // events (day 0 <= D, published before the cut-off), with the instant they were published
  const evRs = await db.execute({
    sql: `SELECT * FROM event WHERE market = ? AND day0_d >= ? AND day0_d <= ? AND published_at < ?
          ORDER BY code, day0_d, source, ann_id`,
    args: [market, first, d, cutoff],
  });
  const events = new Map<string, EventRow[]>();
  for (const r of evRs.rows) {
    const row = eventRowOf(r as Record<string, unknown>);
    if (!wanted.has(row.code)) continue;
    const day0 = (bars.get(row.code) ?? []).find((b) => b.d === row.day0_d);
    push(events, row.code, {
      ...eventFactFromRow(row, day0 === undefined ? null : day0.low),
      publishedAt: row.published_at,
    });
  }

  // corporate actions with provenance (D-321)
  const caRs = await db.execute({
    sql: `SELECT id, code, type, ex_date, payload_json, evidence_json, known_at FROM corporate_action
          WHERE market = ? AND ex_date >= ? ORDER BY id`,
    args: [market, addDays(first, -5)],
  });
  const evtRs = await db.execute({
    sql: `SELECT e.action_id, e.at, e.status, e.note FROM corporate_action_event e
          JOIN corporate_action a ON a.id = e.action_id
          WHERE a.market = ? AND a.ex_date >= ? ORDER BY e.id`,
    args: [market, addDays(first, -5)],
  });
  const actionRows: ActionRow[] = caRs.rows.map((a) => {
    let payload: unknown = {};
    try {
      payload = JSON.parse(text(a.payload_json));
    } catch {
      payload = {};
    }
    let evidence: unknown = null;
    try {
      evidence = a.evidence_json === null ? null : JSON.parse(text(a.evidence_json));
    } catch {
      evidence = null;
    }
    return {
      id: text(a.id),
      code: text(a.code),
      type: text(a.type),
      exDate: text(a.ex_date),
      payload:
        payload !== null && typeof payload === "object" ? (payload as Record<string, unknown>) : {},
      knownAt: a.known_at === null || a.known_at === undefined ? null : text(a.known_at),
      evidence,
    };
  });
  const actionEvents: ActionEventRow[] = evtRs.rows.map((e) => ({
    actionId: text(e.action_id),
    at: text(e.at),
    status: text(e.status),
    note: e.note === null ? null : text(e.note),
  }));
  const corpActions = new Map<string, CortexCorpAction[]>();
  for (const a of corpActionsWithProvenance(actionRows, actionEvents)) push(corpActions, a.code, a);

  // DAT-234 index changes: absent list (no row at all) = null; a row counts once announced (else
  // effective) on or before D and loaded by the cut-off (D-285); known at its load instant
  const icCount = await db.execute({
    sql: "SELECT COUNT(*) AS n FROM index_change WHERE market = ?",
    args: [market],
  });
  let indexChanges: Map<string, IndexChangeRow[]> | null = null;
  if (Number(icCount.rows[0]?.n ?? 0) > 0) {
    indexChanges = new Map();
    const icRs = await db.execute({
      sql: `SELECT code, index_name, kind, announced_d, effective_d,
                   strftime('%Y-%m-%dT%H:%M:%fZ', loaded_at) AS known_at
            FROM index_change
            WHERE market = ? AND COALESCE(announced_d, effective_d) <= ?
              AND strftime('%Y-%m-%dT%H:%M:%fZ', loaded_at) <= ?
            ORDER BY code, effective_d, index_name, kind`,
      args: [market, d, cutoff],
    });
    for (const r of icRs.rows) {
      push(indexChanges, text(r.code), {
        indexName: text(r.index_name),
        kind: text(r.kind) === "add" ? "add" : "delete",
        announced: r.announced_d === null ? null : text(r.announced_d),
        effective: text(r.effective_d),
        knownAt: r.known_at === null ? null : text(r.known_at),
      });
    }
  }

  // industry: the finer manual class (loaded by the cut-off) else the ASX group (D-285)
  const industry = new Map<string, IndustryRow[]>();
  const classRs = await db.execute({
    sql: `SELECT code, industry, as_of FROM instrument_class
          WHERE market = ? AND as_of <= ? AND strftime('%Y-%m-%dT%H:%M:%fZ', loaded_at) <= ?
          ORDER BY code, as_of`,
    args: [market, d, cutoff],
  });
  for (const r of classRs.rows) {
    push(industry, text(r.code), { asOf: text(r.as_of), industry: text(r.industry) });
  }
  const groupRs = await db.execute({
    sql: "SELECT code, industry FROM instrument WHERE market = ? AND industry IS NOT NULL",
    args: [market],
  });
  for (const r of groupRs.rows) {
    const code = text(r.code);
    // D-1182: the group is the market's scheme applied to the stored value (a US code's two-digit SIC group); the home
    // scheme keeps the stored text byte for byte (AU)
    const stored = text(r.industry);
    const grouped =
      readers.classification.scheme === homeProfile().classificationScheme
        ? stored
        : groupOf(readers.classification, { industry: stored });
    if (grouped !== null && !industry.has(code))
      industry.set(code, [{ asOf: first, industry: grouped }]);
  }

  // M20 (D-1116, closing D-1016): the schema hash covers a pinned table list, not a scan of the database, so a
  // migration that adds a table does not move it. The base list is the schema-38 set without the ten tables of main's 0031 to 0033 (the AU manifests and the AT-32
  // baseline stay byte-identical, D-1007); a market's rule-set tables are added for that market only.
  const schemaSha = sha256Hex(stageTablesFor(profile).join(","));

  const sum = <T>(m: ReadonlyMap<string, readonly T[]>): number => {
    let n = 0;
    for (const v of m.values()) n += v.length;
    return n;
  };
  return {
    readCounts: {
      universe_rows: uni.rows.length,
      bars: barRows.length,
      shorts: shortRows.length,
      events: sum(events),
      corporate_actions: caRs.rows.length,
      corporate_action_events: evtRs.rows.length,
      index_bars: idxRs.rows.length,
      codes: wantedList.length,
    },
    sessions,
    bars,
    tiers,
    halts,
    index,
    shorts,
    events,
    corpActions,
    indexChanges,
    industry,
    schemaSha,
    ...(members === undefined ? {} : { members }),
  };
}

// ---- books (the 12 E cohorts) ----------------------------------------------------------------------------------

/** All E books with a sound NAV; `governed` = the Cortex decides for it (leverage twins only as context, D-347). */
export async function loadBookStates(
  db: Client,
  o: { market: string; d: string; calendar: readonly CalendarRow[]; includeLeverage?: boolean },
): Promise<(BookState & { readonly governed: boolean })[]> {
  const execs = new Map((await loadExecutions(db)).map((e) => [e.id, e] as const));
  const cohorts = (await loadUnresolvedCohorts(db, o.d))
    .filter((c) => c.live)
    .sort((a, b) => cmp(a.id, b.id));
  const out: (BookState & { readonly governed: boolean })[] = [];
  for (const cohort of cohorts) {
    const exec = execs.get(cohort.executionId);
    if (exec === undefined || exec.kind !== "E" || exec.family === null) continue;
    if (!isV1Family(exec.family)) continue;
    const governed = o.includeLeverage === true || !carriesSleeve(exec); // D-191
    const nav = await db.execute({
      sql: "SELECT nav_micro, invariants_ok FROM nav_daily WHERE cohort_id = ? AND d = ?",
      args: [cohort.id, o.d],
    });
    if (nav.rows.length === 0 || toBig(nav.rows[0]!.invariants_ok) !== 1n) continue;
    const params: CohortParams = parseCohortParams(cohort.paramsJson);
    const [fills, adjustments, rows] = await Promise.all([
      loadLedgerFills(db, cohort.id),
      loadQtyAdjustments(db, cohort.id),
      loadLedgerRows(db, cohort.id),
    ]);
    const settled = new Set(
      rows.filter((r) => r.kind === "settle" && r.refType === "fill").map((r) => text(r.refId)),
    );
    const held = derivePositions(
      fills as LedgerFill[],
      adjustments as QtyAdjustment[],
      o.d,
    ).positions;
    const trades = await db.execute({
      sql: `SELECT t.code, t.stop_micro, f.value_micro, f.d,
                   (SELECT MAX(s.level_micro) FROM stop_level s WHERE s.trade_id = t.id AND s.d <= ?) AS lvl
            FROM trade t JOIN fill f ON f.id = t.entry_fill_id
            WHERE t.cohort_id = ? AND t.exit_type IS NULL ORDER BY t.code`,
      args: [o.d, cohort.id],
    });
    const positions = [...held.entries()]
      .filter(([, qty]) => qty > 0n)
      .map(([code, qty]) => {
        const tr = trades.rows.find((r) => text(r.code) === code);
        const stop =
          tr === undefined
            ? 0n
            : tr.lvl !== null && tr.lvl !== undefined
              ? toBig(tr.lvl)
              : toBig(tr.stop_micro);
        return {
          code,
          qty,
          costMicro: tr === undefined ? 0n : toBig(tr.value_micro),
          stopMicro: stop,
          entryD: tr === undefined ? o.d : text(tr.d),
        };
      });
    const navDays = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM nav_daily WHERE cohort_id = ? AND d <= ?",
      args: [cohort.id, o.d],
    });
    out.push({
      governed,
      bookId: cohort.id,
      family: exec.family as Family,
      executionId: exec.id,
      positions,
      settledCashMicro: balancesFromRows(rows, o.d).cash_settled,
      pending: pendingSettlements(
        fills as LedgerFill[],
        settled,
        o.calendar,
        marketMoney(o.market).lagSessions, // D-1154: IN settles T+1; Cortex and the ledger must agree
      ),
      navMicro: toBig(nav.rows[0]!.nav_micro),
      costProfile: cohortCostProfile(params),
      sessionsSinceGoLive: Number(navDays.rows[0]?.n ?? 0),
    });
  }
  return out;
}

// ---- store reads -> night inputs --------------------------------------------------------------------------------

export type StoreReads = {
  readonly status: Readonly<Record<CortexFamily, "shadow" | "allowed" | "suspended">>;
  readonly maps: readonly MapRow[];
  readonly cellRows: readonly { readonly result: unknown }[];
  readonly passports: readonly PassportRow[];
  readonly states: readonly {
    code: string;
    kind: StateRef["kind"];
    state: string;
    basis: unknown;
  }[];
  readonly statesFromD: readonly { code: string; kind: StateKind; fromD: string }[];
  readonly sourcesOff: ReadonlySet<InputKind>;
  /** C.5: who leads each family as of the night (`cortex_leader`); absent family = the fixed rule. */
  readonly leaders?: LeaderMap;
  /** O-81: the probe angles open before the night (learn/baseStore `openProbeAngles`). */
  readonly probes?: readonly string[];
};

/** Reads the probe angles open before night `d` (the seam `loadStoreReads` takes). */
export type ProbeReader = (db: Client, market: string, d: string) => Promise<readonly string[]>;

/** C.5: one family's leader in force on a night (the latest `cortex_leader` row with since_d <= d). */
export type LeaderRow = {
  readonly family: Family;
  readonly sinceD: string;
  readonly leader: "fixed" | "learner";
  readonly learnerRuleVersion: string | null;
  readonly learnerGeneration: number | null;
};
export type LeaderMap = ReadonlyMap<Family, LeaderRow>;

/** Reads the leaders in force on night `d` (the seam `loadStoreReads` takes, so tests can stub it). */
export type LeaderReader = (db: Client, market: string, d: string) => Promise<LeaderMap>;

/**
 * C.5: the latest `cortex_leader` row per family with `since_d <= d` (migration 0031). A database
 * without the table yet (before 0031) has no leader: the empty map, every family led by its fixed
 * rule. Any other read error is not swallowed.
 */
export async function readLeaders(db: Client, market: string, d: string): Promise<LeaderMap> {
  let rows: readonly Record<string, unknown>[];
  try {
    const r = await db.execute({
      sql: `SELECT l.family, l.since_d, l.leader, l.learner_rule_version, l.learner_generation
            FROM cortex_leader l
            WHERE l.market = ? AND l.since_d = (SELECT MAX(x.since_d) FROM cortex_leader x
              WHERE x.market = l.market AND x.family = l.family AND x.since_d <= ?)
            ORDER BY l.family`,
      args: [market, d],
    });
    rows = r.rows as unknown as Record<string, unknown>[];
  } catch (e) {
    if (/no such table/i.test(String((e as Error)?.message ?? e))) return new Map();
    throw e;
  }
  const out = new Map<Family, LeaderRow>();
  for (const r of rows) {
    const family = text(r.family);
    if (!isV1Family(family)) continue;
    out.set(family, {
      family,
      sinceD: text(r.since_d),
      leader: text(r.leader) === "learner" ? "learner" : "fixed",
      learnerRuleVersion: r.learner_rule_version === null ? null : text(r.learner_rule_version),
      learnerGeneration: r.learner_generation === null ? null : Number(r.learner_generation),
    });
  }
  return out;
}

/** Sources switched off in `source_status` as the input kinds the Cortex names them (DAT-127). */
export async function loadSourcesOff(db: Client): Promise<ReadonlySet<InputKind>> {
  const src = await db.execute(
    "SELECT source, mode FROM source_status WHERE source IN ('asx_announcements', 'asic_short')",
  );
  const sourcesOff = new Set<InputKind>();
  for (const name of ["asx_announcements", "asic_short"]) {
    const row = src.rows.find((r) => text(r.source) === name);
    if (row === undefined || text(row.mode) !== "on") {
      sourcesOff.add(name === "asic_short" ? "asic_short" : "announcement");
    }
  }
  return sourcesOff;
}

/**
 * The store reads of night `d`. D-924: the maps are those in force at the night's decision cut-off
 * (`cutoffHhmm`, the stage passes `params.decisionCutoff`); C.5: the leaders through `readLeaders`
 * (default `readLeaders`; a test may stub it).
 */
export async function loadStoreReads(
  db: Client,
  o: {
    market: string;
    d: string;
    cutoffHhmm?: string;
    readLeaders?: LeaderReader;
    readProbes?: ProbeReader;
  },
): Promise<StoreReads> {
  const cellRows: { result: unknown }[] = [];
  for (const f of V1_FAMILIES) {
    for (const c of await cellsOfKind(db, o.market, f, MATCHED_CELL_KIND)) {
      if (c.result !== null && c.result !== undefined) cellRows.push({ result: c.result });
    }
  }
  const sourcesOff = await loadSourcesOff(db);
  return {
    status: await familyStatusMap(db, o.market, o.d),
    maps: await latestMaps(db, o.market, o.d, o.cutoffHhmm),
    cellRows,
    passports: await latestPassports(db, o.market),
    ...(await (async () => {
      const inForce = await statesInForce(db, o.market, o.d);
      return {
        states: inForce.map((s) => ({
          code: s.code,
          kind: s.kind,
          state: s.state,
          basis: s.basis,
        })),
        statesFromD: inForce.map((s) => ({ code: s.code, kind: s.kind, fromD: s.fromD })),
      };
    })()),
    sourcesOff,
    leaders: await (o.readLeaders ?? readLeaders)(db, o.market, o.d),
    probes: await (o.readProbes ?? openProbeAngles)(db, o.market, o.d),
  };
}

/** A matched cell stored as the result JSON of a ledger cell (numbers; NaN and Infinity arrive as text). */
function cellFromResult(result: unknown): CellStatistic | null {
  if (result === null || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  if (typeof r.cellKey !== "string") return null;
  const n = (v: unknown): number => {
    const x = typeof v === "string" ? Number(v) : (v as number);
    return Number.isFinite(x) ? x : Number.NaN;
  };
  return {
    ...(r as unknown as CellStatistic),
    n: n(r.n),
    blocks: n(r.blocks),
    nEff: r.nEff === undefined || r.nEff === null ? undefined : n(r.nEff),
    meanNet: n(r.meanNet),
    lower90: n(r.lower90),
    lReal: n(r.lReal),
    gap95: n(r.gap95),
    excludedUnfilledShare: n(r.excludedUnfilledShare),
  };
}

const newerMap = (m: MapRow, have: MapRow | undefined): boolean =>
  have === undefined ||
  m.fittedAt > have.fittedAt ||
  (m.fittedAt === have.fittedAt && m.ruleVersion > have.ruleVersion);

/** D-923: a family's newest learner row (of `ruleVersion` when given); undefined when none. */
function newestLearner(
  rows: readonly MapRow[],
  family: Family,
  ruleVersion: string | null,
): MapRow | undefined {
  let out: MapRow | undefined;
  for (const m of rows) {
    if (m.family !== family || !isLearnerRow(m)) continue;
    if (ruleVersion !== null && m.ruleVersion !== ruleVersion) continue;
    if (newerMap(m, out)) out = m;
  }
  return out;
}

/**
 * The map each family trades on tonight: its newest fit over the FIXED rule versions (as
 * `currentMap`). D-923 / C.5: a learner row (`params.learner === true`) is skipped unless `leaders`
 * says the learner leads the family; then the family's newest learner row (of the leader's
 * `learner_rule_version` when it names one) is the family's map, or the fixed one when none exists.
 */
export function newestPerFamily(
  rows: readonly MapRow[],
  leaders: LeaderMap = new Map(),
): Map<Family, MapRow> {
  const out = new Map<Family, MapRow>();
  for (const m of rows) {
    if (!isV1Family(m.family) || isLearnerRow(m)) continue;
    if (newerMap(m, out.get(m.family))) out.set(m.family, m);
  }
  for (const [family, l] of [...leaders].sort((a, b) => cmp(a[0], b[0]))) {
    if (l.leader !== "learner") continue;
    const learner = newestLearner(rows, family, l.learnerRuleVersion);
    if (learner !== undefined) out.set(family, learner);
  }
  return out;
}

/** The `CortexMap` of a stored row (D-923: the learner fields only when the row carries them). */
function cortexMapOf(family: Family, m: MapRow): CortexMap {
  const p = m.params as unknown as Record<string, unknown>;
  return {
    family,
    ruleVersion: m.ruleVersion,
    fittedAt: m.fittedAt,
    a: m.params.a,
    b: m.params.b,
    sMean: m.params.s_mean,
    sSd: m.params.s_sd,
    K: m.params.K,
    clusters: m.params.clusters as CortexMap["clusters"],
    activeSetHash: m.activeSetHash,
    nEff: m.nEff,
    // the stored weights as they are: the refit guard checks them against the stored hash (LRN-AT-6)
    ...(p.weights === undefined ? {} : { weights: p.weights as CortexMap["weights"] }),
    ...(typeof p.weights_hash === "string" ? { weightsHash: p.weights_hash } : {}),
    ...(typeof p.generation === "number" ? { generation: p.generation } : {}),
    ...(p.learner === true ? { learner: true } : {}),
  };
}

/**
 * D-923: the weights a rule scores with, read leniently from `params_json.weights`: every value that
 * is not a number becomes NaN and a non-object becomes {}, so a malformed row never scores — its
 * weights then differ from the stored ones and the refit guard says `map_invalid` (never fixed).
 */
function weightsOf(v: unknown): FamilyNightRule["weights"] {
  const isObj = (x: unknown): x is Record<string, unknown> =>
    typeof x === "object" && x !== null && !Array.isArray(x);
  if (!isObj(v)) return {};
  const numbers = (x: unknown): Record<string, number> | undefined =>
    isObj(x)
      ? Object.fromEntries(
          Object.entries(x).map(([k, w]) => [k, typeof w === "number" ? w : Number.NaN]),
        )
      : undefined;
  const angle = numbers(v.angle);
  const cluster = numbers(v.cluster);
  return {
    ...(angle === undefined ? {} : { angle }),
    ...(cluster === undefined ? {} : { cluster }),
  };
}

/**
 * The per-family night rule from the stored map (data of the import, D-281). Optional fields the
 * import may carry in `params_json`: `family_mean_net`, `tiers`, `top3_min_s`, `p_hidden`, `gain`,
 * `loss`, `slots`. A family without a map gets a rule with no clusters, so its candidates are
 * recorded as blocked rows at G04 `map_missing` (D-335).
 */
export function ruleFromMap(family: Family, map: MapRow | undefined): FamilyNightRule {
  if (map === undefined) {
    return {
      ruleVersion: `${family}.none`,
      clusters: [],
      familyMeanNet: 0,
      tiers: DEFAULT_FAMILY_TIERS[family],
    };
  }
  const p = map.params as unknown as Record<string, unknown>;
  const tiers = Array.isArray(p.tiers)
    ? (p.tiers.filter((t) => t === "U1" || t === "U2" || t === "U3") as Tier[])
    : DEFAULT_FAMILY_TIERS[family];
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const gain = num(p.gain);
  const loss = num(p.loss);
  const top3 = num(p.top3_min_s);
  const slots = num(p.slots);
  // D-889..D-891 (O-79): optional rule-version fields; a map without them reads exactly as before
  const angles =
    Array.isArray(p.angles) && p.angles.every((a) => typeof a === "string")
      ? (p.angles as string[])
      : undefined;
  // O-81: a system base row's promoted angles (scored as active by this rule only)
  const admitted =
    angles !== undefined &&
    Array.isArray(p.admitted) &&
    p.admitted.length > 0 &&
    p.admitted.every((a) => typeof a === "string")
      ? (p.admitted as string[])
      : undefined;
  const hold = num(p.hold);
  const entryEvery = num(p.entry_every);
  const anchor =
    typeof p.entry_anchor === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p.entry_anchor)
      ? p.entry_anchor
      : undefined;
  const cadence =
    entryEvery !== undefined &&
    Number.isInteger(entryEvery) &&
    entryEvery >= 1 &&
    anchor !== undefined
      ? { entryEvery, entryAnchor: anchor }
      : {};
  // D-923: a learner rule version's fields; a map without them reads exactly as before
  const generation = num(p.generation);
  const learner = {
    ...(p.weights === undefined ? {} : { weights: weightsOf(p.weights) }),
    ...(p.learner === true ? { learner: true } : {}),
    ...(typeof p.based_on === "string" ? { basedOn: p.based_on } : {}),
    ...(generation === undefined ? {} : { generation }),
  };
  return {
    ruleVersion: map.ruleVersion,
    clusters: map.params.clusters as FamilyNightRule["clusters"],
    familyMeanNet: num(p.family_mean_net) ?? 0,
    tiers,
    ...(top3 === undefined ? {} : { top3MinS: top3 }),
    ...(p.p_hidden === true ? { pHidden: true } : {}),
    ...(gain !== undefined && loss !== undefined ? { gainLoss: { gain, loss } } : {}),
    ...(slots === undefined ? {} : { slots }),
    ...(angles === undefined ? {} : { angles }),
    ...(admitted === undefined ? {} : { admitted }),
    ...(p.plan === "time_hold" && hold !== undefined ? { plan: "time_hold" as const, hold } : {}),
    ...cadence,
    ...learner,
  };
}

export type InputBuild = {
  readonly market: string;
  readonly d: string;
  readonly view: AsOfView;
  readonly params: AgentParams;
  readonly store: StoreReads;
  readonly books: readonly BookState[];
  readonly contextBooks?: readonly BookState[];
  readonly kills: NightInputs["kills"];
  readonly arn011Failed?: ReadonlyMap<string, readonly string[]>;
  readonly angles?: readonly AngleDef[];
  readonly goLiveD?: string | null;
  readonly movers?: MoversNight;
  readonly elapsedMinutes: number;
};

/** PURE: everything `runNight` needs, from plain data. */
export function buildNightInputs(b: InputBuild): NightInputs {
  const t = b.view.sessions.length - 1;
  if (b.view.sessions[t] !== b.d) {
    throw new RangeError(`the world ends on ${b.view.sessions[t]}, not ${b.d}`);
  }
  const leaders = b.store.leaders ?? new Map<Family, LeaderRow>();
  const newest = newestPerFamily(b.store.maps, leaders);
  const fixedNewest = newestPerFamily(b.store.maps);
  const maps = new Map<Family, CortexMap>();
  const rules = new Map<Family, FamilyNightRule>();
  // C.4: the other rule of each family runs beside it in the shadow arm: the learner while the fixed
  // rule leads, the fixed rule (`#fixed`) while the learner leads (the roles swap, same code path)
  const challengers = new Map<Family, NightChallenger>();
  for (const family of V1_FAMILIES) {
    const m = newest.get(family);
    if (m !== undefined) maps.set(family, cortexMapOf(family, m));
    rules.set(family, ruleFromMap(family, m));
    const other =
      m !== undefined && isLearnerRow(m)
        ? fixedNewest.get(family)
        : newestLearner(b.store.maps, family, null);
    if (other !== undefined) {
      challengers.set(family, {
        rule: ruleFromMap(family, other),
        map: cortexMapOf(family, other),
      });
    }
  }
  const cells = new Map<string, CellStatistic>();
  for (const c of b.store.cellRows) {
    const cell = cellFromResult(c.result);
    if (cell !== null) cells.set(cell.cellKey, cell);
  }
  // a killed family or arena is `suspended` (no live arm); D-280: absent / shadow stays shadow
  const status: Partial<Record<Family | "F7", "shadow" | "allowed" | "suspended">> = {};
  for (const f of CORTEX_FAMILIES) {
    const s = b.store.status[f];
    status[f] =
      s === "allowed" && f !== "F7" && (b.kills.arena || b.kills.families.has(f as Family))
        ? "suspended"
        : s;
  }
  const passports = new Map<string, AngleStatus>();
  for (const p of b.store.passports) passports.set(p.angleId, p.status);
  const probes = [...new Set(b.store.probes ?? [])].sort(cmp);
  return {
    ...(probes.length === 0 ? {} : { probes }),
    trial: true, // D-1860: the trial angles are scored beside the night, for the scorecard only
    market: b.market,
    d: b.d,
    t,
    view: b.view,
    params: b.params,
    status: status as FamilyStatusMap,
    maps,
    cells,
    books: b.books,
    ...(b.contextBooks === undefined || b.contextBooks.length === 0
      ? {}
      : { contextBooks: b.contextBooks }),
    rules,
    ...(challengers.size === 0 ? {} : { challengers }),
    states: b.store.states.map((s) => ({
      code: s.code,
      kind: s.kind,
      state: s.state,
      basis: s.basis,
    })),
    passports,
    ...(b.angles === undefined ? {} : { angles: b.angles }),
    kills: b.kills,
    degrade: { elapsedMinutes: b.elapsedMinutes },
    ...(b.arn011Failed === undefined ? {} : { arn011Failed: b.arn011Failed }),
    ...(b.goLiveD === undefined ? {} : { goLiveD: b.goLiveD }),
    ...(b.movers === undefined ? {} : { movers: b.movers }),
    prng: (scope) => scopedPrng(scope),
  };
}

// ---- state machines (D-348) ---------------------------------------------------------------------------

/** Sessions folded to recover a machine's state (longer than every machine's memory, 60 sessions). */
export const STATE_FOLD_SESSIONS = 70; // threshold-ok: fold window, not a rule

type StateWord = { code: string; kind: StateKind; state: string; basis: unknown };

/**
 * Steps the corporate-action, halt and promotion machines for tonight and appends the rows of the
 * ones that changed (the closing `none` row included; append-only). The machines are pure functions
 * of the view, so the state is recovered by folding the last `STATE_FOLD_SESSIONS` sessions and
 * compared with the stored word; a row is written only on a change, once per (code, kind, night).
 * Only codes with something to step are folded (an action, a halt, an event, or a stored state).
 * An Owner alert from a state goes to app_log (warn).
 */
export async function advanceStates(
  db: Client,
  o: {
    market: string;
    d: string;
    view: AsOfView;
    t: number;
    prior: readonly StateWord[];
    /** from_d of the stored states (the fold starts before it, D-355). */
    priorFromD?: readonly { code: string; kind: StateKind; fromD: string }[];
    params?: StatesParams;
  },
): Promise<{ states: StateWord[]; written: number; alerts: number }> {
  const { view, t, d } = o;
  const params = o.params ?? DEFAULT_STATES_PARAMS;
  const baseFrom = Math.max(0, t - STATE_FOLD_SESSIONS + 1);
  const prior = new Map(o.prior.map((s) => [`${s.code}|${s.kind}`, s] as const));
  const priorFromD = new Map(
    (o.priorFromD ?? []).map((s) => [`${s.code}|${s.kind}`, s.fromD] as const),
  );
  const codes = new Set<string>(view.codes(t));
  // a halted code has no bar tonight: last night's universe carries it into the fold
  if (t > 0) for (const c of view.codes(t - 1)) codes.add(c);
  for (const s of o.prior) codes.add(s.code);
  let alerts = 0;
  const changes: {
    kind: StateKind;
    code: string;
    state: string;
    basis: unknown;
    ref: string | null;
  }[] = [];
  /** The fold starts early enough to see the start of a stored state (D-355), within the window. */
  const startOf = (code: string, kind: StateKind, fromD: string | undefined): number => {
    const stored = prior.get(`${code}|${kind}`);
    if (stored === undefined || fromD === undefined) return baseFrom;
    const i = view.sessions.findIndex((x) => x >= fromD);
    return i < 0 ? baseFrom : Math.max(0, Math.min(baseFrom, i - 5)); // threshold-ok: lead-in sessions
  };
  for (const code of [...codes].sort(cmp)) {
    const from = baseFrom;
    const haltedRecently = (): boolean => {
      for (let i = from; i <= t; i += 1) if (view.halted(code, i) === true) return true;
      return false;
    };
    const wants = {
      corp_action: view.corpActions(code, t).length > 0 || prior.has(`${code}|corp_action`),
      halt: haltedRecently() || prior.has(`${code}|halt`),
      promotion: view.events(code, t).length > 0 || prior.has(`${code}|promotion`),
    };
    const fromOf = (kind: StateKind): number =>
      startOf(code, kind, priorFromD.get(`${code}|${kind}`));
    const consider = (
      kind: StateKind,
      state: string,
      row: { basis: Record<string, unknown>; sourceRef: string | null } | null,
      hasInput: boolean,
    ): void => {
      const was = prior.get(`${code}|${kind}`)?.state ?? "none";
      if (was === state) return;
      // D-355: a fold that has no input of its own cannot close a stored state
      if (state === "none" && !hasInput) return;
      changes.push({
        kind,
        code,
        state,
        basis: row?.basis ?? { folded: true },
        ref: row?.sourceRef ?? null,
      });
    };
    if (wants.corp_action) {
      let s: CorpActionState | null = null;
      let last: CorpActionStep | null = null;
      for (let i = fromOf("corp_action"); i <= t; i += 1) {
        last = stepCorpAction(view, code, i, s, params);
        s = last.next;
      }
      consider("corp_action", last!.next.state, last!.row, view.corpActions(code, t).length > 0);
      if (last!.effects.ownerAlert) {
        alerts += 1;
        await db.execute({
          sql: "INSERT INTO app_log (at, level, source, message, run_id) VALUES (?, 'warn', ?, ?, NULL)",
          args: [
            `${d}T00:00:00.000Z`,
            "cortex-states",
            `owner item: ${code} corporate action needs a decision on ${d} (${last!.reason})`.slice(
              0,
              500,
            ), // threshold-ok: log length
          ],
        });
      }
    }
    if (wants.halt) {
      let s: HaltState | null = null;
      let last: HaltStep | null = null;
      for (let i = fromOf("halt"); i <= t; i += 1) {
        last = stepHalt(view, code, i, s, params);
        s = last.next;
      }
      consider("halt", last!.next.state, last!.row, haltedRecently());
    }
    if (wants.promotion) {
      const step = stepPromotion(view, code, t, null, params);
      consider("promotion", step.next.state, step.row, view.events(code, t).length > 0);
    }
  }
  let written = 0;
  for (const c of changes) {
    try {
      await insertState(db, {
        market: o.market,
        code: c.code,
        kind: c.kind,
        fromD: d,
        state: c.state,
        basis: c.basis,
        sourceRef: c.ref,
      });
      written += 1;
    } catch {
      // a second run of the same night: the row of (code, kind, from_d) is already there
    }
  }
  const now = await statesInForce(db, o.market, d);
  return {
    states: now.map((s) => ({ code: s.code, kind: s.kind, state: s.state, basis: s.basis })),
    written,
    alerts,
  };
}

// ---- persistence --------------------------------------------------------------------------------------------------

function featureRowsOf(
  market: string,
  d: string,
  out: NightOutput,
  hash: string,
  manifestId: string,
): FeatureRow[] {
  const rows: FeatureRow[] = [];
  for (const [code, feats] of [...out.features.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    const features: Record<string, number | null> = {};
    const flags: Record<string, string> = {};
    // D-1860: the trial angles ride in the same row under `trial:<id>` keys (never in the scored set)
    const own: [string, AngleValue][] = [...feats.entries()];
    for (const [id, v] of out.trial?.get(code) ?? []) own.push([trialId(id), v]);
    for (const [id, v] of own.sort((a, b) => cmp(a[0], b[0]))) {
      if (typeof v === "number") features[id] = Number.isFinite(v) ? v : null;
      else if (v === undefined) features[id] = null;
      else {
        features[id] = null;
        flags[id] = "flag" in v ? v.flag : v.bucket;
      }
    }
    rows.push({ market, d, code, features, flags, activeSetHash: hash, manifestId });
  }
  return rows;
}

type AnyDecision = Omit<Decision, "limitMicro" | "stopMicro" | "qty" | "orderValueMicro"> & {
  readonly limitMicro: Micro | null;
  readonly stopMicro: Micro | null;
  readonly qty: bigint | null;
  readonly firstFail?: string;
};

function decisionRowOf(
  market: string,
  d: string,
  manifestId: string,
  dec: AnyDecision,
  tilt: readonly unknown[],
  links?: { signalId: string; orderId: string; cardId: string },
  ruleVersion?: string,
): DecisionRow {
  return {
    market,
    d,
    bookId: dec.bookId,
    code: dec.code,
    arm: dec.arm,
    family: dec.family,
    s: dec.s,
    p: dec.p,
    expectedNetMicro: dec.expectedNetMicro === null ? null : Number(dec.expectedNetMicro),
    rankKey: dec.rankKey.length === 0 ? null : JSON.stringify(dec.rankKey),
    limitMicro: dec.limitMicro === null ? null : Number(dec.limitMicro),
    stopMicro: dec.stopMicro === null ? null : Number(dec.stopMicro),
    qty: dec.qty === null ? null : Number(dec.qty),
    gateTrace: dec.trace,
    firstFailGate: dec.firstFail ?? null,
    signalId: links?.signalId ?? null,
    orderId: links?.orderId ?? null,
    cardId: links?.cardId ?? null,
    sectorTilt: tilt.length === 0 ? null : tilt,
    manifestId,
    ruleVersion: ruleVersion ?? null,
  };
}

export type PersistResult = {
  readonly manifestId: string;
  readonly featureRows: number;
  readonly decisionRows: number;
  readonly abstainRows: number;
};

/**
 * Night, manifest, features, abstains and every non-live decision (shadow arm and blocked candidates
 * of both arms). Insert-or-ignore everywhere: a re-run of the same night keeps the first record.
 */
export async function persistNight(
  db: Client,
  o: {
    market: string;
    d: string;
    inputs: NightInputs;
    out: NightOutput;
    runtimeMs: number;
    createdAt: string;
  },
): Promise<PersistResult> {
  const { market, d, out, inputs } = o;
  const view = inputs.view;
  const t = inputs.t;
  const codes = view.codes(t);
  const barsN = codes.filter((c) => {
    const b = view.bars(c, t, 1);
    return b.length > 0 && b[b.length - 1]!.d === d;
  }).length;
  const { manifestId } = await insertManifest(
    db,
    {
      market,
      d,
      sources: out.manifest.sources,
      schemaSha: out.manifest.schemaSha,
      rowCounts: Object.fromEntries(out.manifest.sources.map((s) => [s.kind, s.rows])),
    },
    o.createdAt,
  );
  const features = featureRowsOf(market, d, out, out.activeSetHash, manifestId);
  const fit = [...inputs.maps.values()].map((m) => m.fittedAt).sort(cmp);
  await insertNight(db, {
    market,
    d,
    status: out.status,
    reason: out.reason,
    manifestId,
    universeN: codes.length,
    barsN,
    featureRows: features.length,
    runtimeMs: o.runtimeMs,
    activeSetHash: out.activeSetHash,
    mapFittedAt: fit.length === 0 ? null : fit[fit.length - 1]!,
  });
  await insertFeatureRows(db, features);
  const tiltOf = (bookId: string): unknown[] =>
    out.sectorTilt
      .filter((x) => x.bookId === bookId)
      .map((x) => ({ sector: x.sector, tiltPp: x.tiltPp }));
  const rows: DecisionRow[] = [
    ...[...out.shadow, ...out.blocked].map((x) =>
      decisionRowOf(
        market,
        d,
        manifestId,
        x,
        tiltOf(x.bookId),
        undefined,
        // C.4: a challenger row (`#learn` / `#fixed`) carries its own rule version
        x.ruleVersion ?? inputs.rules.get(x.family)?.ruleVersion,
      ),
    ),
  ];
  await insertDecisions(db, rows);
  // O-81: the open probes' values, to cortex_feature_probe only (absent without probes)
  if (out.probes !== undefined) {
    await insertProbeRows(db, probeRowsOf(market, d, out.probes, manifestId, inputs.angles));
  }
  for (const a of out.abstains) {
    await insertAbstain(db, {
      market,
      d,
      bookId: a.bookId,
      gateId: a.gateId,
      label: a.label,
      detail: a.detail,
    });
  }
  return {
    manifestId,
    featureRows: features.length,
    decisionRows: rows.length,
    abstainRows: out.abstains.length,
  };
}

export type LiveLink = {
  readonly signalId: string;
  readonly orderId: string;
  readonly cardId: string;
};

/** Live-arm decisions (taken and queued) with the links of the orders batch 2b actually wrote. */
export async function persistLiveDecisions(
  db: Client,
  o: {
    market: string;
    d: string;
    manifestId: string;
    out: NightOutput;
    /** key = `${bookId}|${code}` */
    links: ReadonlyMap<string, LiveLink>;
    /** D-890: family → rule version of the night (the night inputs' rules). */
    ruleVersions?: ReadonlyMap<Family, string>;
  },
): Promise<number> {
  const tiltOf = (bookId: string): unknown[] =>
    o.out.sectorTilt
      .filter((x) => x.bookId === bookId)
      .map((x) => ({ sector: x.sector, tiltPp: x.tiltPp }));
  const rows = [...o.out.decisions, ...o.out.queued].map((x) =>
    decisionRowOf(
      o.market,
      o.d,
      o.manifestId,
      x,
      tiltOf(x.bookId),
      o.links.get(`${x.bookId}|${x.code}`),
      o.ruleVersions?.get(x.family),
    ),
  );
  await insertDecisions(db, rows);
  return rows.length;
}

// ---- the stage ---------------------------------------------------------------------------------------------------------

export type StageOptions = {
  readonly market: string;
  readonly d: string;
  readonly params: AgentParams;
  readonly calendar: readonly CalendarRow[];
  readonly replay?: boolean;
  /** Stamps manifests and outcomes only. */
  readonly now: () => string;
  /** Wall clock in ms for the D-289 quota-degrade measure (the core never reads a clock). */
  readonly nowMs?: () => number;
  /** Owner switches from arena_control: paused or killed (D-280: the book then trades nothing). */
  readonly killedArena?: boolean;
  readonly killedFamilies?: ReadonlySet<Family>;
  readonly arn011Failed?: ReadonlyMap<string, readonly string[]>;
  /** A synthetic registry (tests); default is the code registry. */
  readonly angles?: readonly AngleDef[];
  readonly goLiveD?: string | null;
  readonly includeLeverage?: boolean;
  /** Set by the caller's time box (D-353); the stage checks it between phases and stops writing. */
  readonly abort?: { aborted: boolean };
  /** The same budget in ms, checked after `runNight` (a local database never yields to a timer). */
  readonly timeBoxMs?: number;
};

export type StageResult = {
  readonly inputs: NightInputs;
  readonly out: NightOutput;
  readonly manifestId: string;
  readonly runtimeMs: number;
  /** Families whose status is `allowed` and not killed: their books trade the live arm (D-266). */
  readonly allowed: ReadonlySet<Family>;
  /** family -> signal.rule_version of the Cortex signals of tonight. */
  readonly signalRuleVersion: ReadonlyMap<Family, string>;
  readonly persisted: PersistResult;
  /** Rows the reads returned (the bound test and the staging runtime budget read this). */
  readonly readCounts: Readonly<Record<string, number>>;
};

/**
 * The one definition of "this family trades the Cortex live arm tonight" (D-266, N3): status
 * `allowed` and neither the arena nor the family paused or killed. Batch 2b and the stage both use it.
 */
export function allowedFamilies(
  status: Readonly<Record<CortexFamily, "shadow" | "allowed" | "suspended">>,
  killedArena: boolean,
  killedFamilies: ReadonlySet<Family>,
): Set<Family> {
  const out = new Set<Family>();
  if (killedArena) return out;
  for (const f of V1_FAMILIES) if (status[f] === "allowed" && !killedFamilies.has(f)) out.add(f);
  return out;
}

/**
 * Movers gap additions, before the night (A1, A2, A4; D-742…D-747): advances the halt watch, then reads
 * the watch, the predicted result dates and the parameters. Any fault returns undefined: the night then
 * runs with the five original gate checks (the additions are shadow-grade and never block the stage).
 */
async function prepareMovers(
  db: Client,
  o: StageOptions,
  view: AsOfView,
  t: number,
  now: string,
): Promise<MoversNight | undefined> {
  try {
    const params = await loadMoversParams(db);
    await advanceHaltWatch(db, {
      market: o.market,
      d: o.d,
      view,
      t,
      now,
      calendar: o.calendar,
      hours: await marketHoursOf(db, o.market),
    });
    return await loadMoversNight(db, { market: o.market, d: o.d, params });
  } catch {
    return undefined;
  }
}

/**
 * Movers gap writes after the night (A1, A3, A8; D-744, D-746, D-750): arms the next session's intraday
 * scan for open halts, records the live volume-creep flags (and arms those), and writes the end-of-day
 * sector composite. Each part is independent and a fault in one never reaches the stage result.
 */
async function recordMovers(
  db: Client,
  o: StageOptions,
  view: AsOfView,
  t: number,
  now: string,
): Promise<void> {
  try {
    const params = await loadMoversParams(db);
    const hours = await marketHoursOf(db, o.market);
    const next = nextTradingDay(o.d, o.calendar);
    await armHaltResumes(db, {
      market: o.market,
      sessionD: next,
      now,
      params,
      calendar: o.calendar,
      hours,
    });
    await recordCreepFlags(db, {
      market: o.market,
      d: o.d,
      view,
      t,
      now,
      params,
      calendar: o.calendar,
      hours,
    });
  } catch {
    // shadow-grade: the stage result does not depend on it
  }
  try {
    await writeSectorComposite(db, { market: o.market, d: o.d, now });
  } catch {
    // shadow-grade
  }
}

/** D-1924: the nightly announcement value store; a fault is logged and the stage result does not depend on it. */
async function recordAnnNight(
  db: Client,
  o: StageOptions,
  view: AsOfView,
  t: number,
): Promise<void> {
  try {
    await recordAnnValues(db, { market: o.market, d: o.d, view, t });
  } catch {
    try {
      // rows-ok: one warning line when the night's values could not be stored
      await db.execute({
        sql: "INSERT INTO app_log (at, level, source, message, run_id) VALUES (?, 'warn', 'research', ?, NULL)",
        args: [o.now(), `The announcement values of ${o.d} could not be stored.`],
      });
    } catch {
      // the log line is best effort
    }
  }
}

export async function cortexStage(db: Client, o: StageOptions): Promise<StageResult> {
  const nowMs = o.nowMs ?? (() => Date.now());
  const started = nowMs();
  const allBooks = await loadBookStates(db, {
    market: o.market,
    d: o.d,
    calendar: o.calendar,
    includeLeverage: o.includeLeverage,
  });
  const books = allBooks.filter((b) => b.governed);
  const contextBooks = allBooks.filter((b) => !b.governed);
  const stop = (): void => {
    if (o.abort?.aborted === true) throw new Error("cortex stage aborted (time box)");
  };
  stop();
  const rows = await loadStageRows(db, {
    market: o.market,
    d: o.d,
    params: o.params,
    calendar: o.calendar,
    liveIngestBound: o.replay !== true,
    heldCodes: [...new Set(allBooks.flatMap((b) => b.positions.map((p) => p.code)))].sort(cmp),
  });
  const view = buildAsOfView(
    worldFromRows(rows, {
      market: o.market,
      cutoffHhmm: o.params.decisionCutoff,
      calendar: o.calendar,
      params: o.params,
    }),
  );
  const t = view.sessions.length - 1;
  stop();
  const store0 = await loadStoreReads(db, {
    market: o.market,
    d: o.d,
    cutoffHhmm: o.params.decisionCutoff,
  });
  const advanced = await advanceStates(db, {
    market: o.market,
    d: o.d,
    view,
    t,
    prior: store0.states,
    priorFromD: store0.statesFromD,
  });
  const store = { ...store0, states: advanced.states };
  const moversNow = o.now();
  const movers = o.replay === true ? undefined : await prepareMovers(db, o, view, t, moversNow);
  const inputs = buildNightInputs({
    market: o.market,
    d: o.d,
    view,
    params: o.params,
    store,
    books,
    contextBooks,
    kills: {
      arena: o.killedArena === true,
      families: o.killedFamilies ?? new Set<Family>(),
      sourcesOff: store.sourcesOff,
    },
    arn011Failed: o.arn011Failed,
    angles: o.angles,
    goLiveD: o.goLiveD,
    ...(movers === undefined ? {} : { movers }),
    elapsedMinutes: (nowMs() - started) / 60_000, // threshold-ok: ms to minutes
  });
  stop();
  // reads that overran are caught by runNight itself (D-289 `quota`); the time box (D-353) guards
  // the run and the writes: a night that took longer than the budget is not persisted
  const runStart = nowMs();
  const out = runNight(inputs);
  if (o.timeBoxMs !== undefined && nowMs() - runStart > o.timeBoxMs) {
    throw new Error("cortex stage over its time box");
  }
  stop();
  const runtimeMs = Math.max(0, Math.round(nowMs() - started));
  const persisted = await persistNight(db, {
    market: o.market,
    d: o.d,
    inputs,
    out,
    runtimeMs,
    createdAt: o.now(),
  });
  if (o.replay !== true) await recordMovers(db, o, view, t, moversNow);
  // D-1924: tonight's announcement measures, stored once (the frozen check reads them later); never fails the night
  if (o.replay !== true) await recordAnnNight(db, o, view, t);
  // M23 (D-1613): the research night after the movers step; skipped on replay, fail-soft, an enabled market only
  if (o.replay !== true) await runResearchNight(db, { market: o.market, d: o.d, now: o.now() });
  const allowed = allowedFamilies(
    store.status,
    o.killedArena === true,
    o.killedFamilies ?? new Set<Family>(),
  );
  const signalRuleVersion = new Map<Family, string>();
  for (const [f, r] of inputs.rules) signalRuleVersion.set(f, cortexRuleVersion(f, r.ruleVersion));
  return {
    inputs,
    out,
    manifestId: persisted.manifestId,
    runtimeMs,
    allowed,
    signalRuleVersion,
    persisted,
    readCounts: rows.readCounts,
  };
}

// ---- batch 3: would-have scoring (CTX-023, CTX-054) ---------------------------------------------------------------------

export type ScoreResult = {
  readonly scored: number;
  readonly unscorable: number;
  readonly open: number;
};

export const SCORE_BATCH = 5000; // threshold-ok: rows per nightly scoring pass
const BAR_FETCH_CHUNK = 25; // threshold-ok: bar statements per round trip

/**
 * Scores every decision (live, shadow, blocked) whose hold has closed: the limit fill on the first
 * later bar, then the family's v1 plan walked to its exit (`wouldHaveOutcome`). A decision with no
 * limit, quantity or plan (blocked before sizing, a family whose plan is not wired) is recorded
 * `cancelled`. Insert-or-ignore: running it twice writes nothing new.
 */
export async function scoreOutcomes(
  db: Client,
  o: {
    market: string;
    d: string;
    params: AgentParams;
    now: () => string;
    limit?: number;
    calendar?: readonly CalendarRow[];
  },
): Promise<ScoreResult> {
  const scoredAt = o.now();
  // D-354: a decision that was never sized (blocked before sizing) or whose family has no exit plan
  // wired cannot be walked; one set-based insert records it `cancelled` before any bar is read
  const unsized = await db.execute({
    sql: `INSERT INTO cortex_outcome (market, d, book_id, code, arm, fill_status, scored_at)
          SELECT c.market, c.d, c.book_id, c.code, c.arm, 'cancelled', ? FROM cortex_decision c
          WHERE c.market = ? AND c.d <= ?
            AND (c.limit_micro IS NULL OR c.qty IS NULL OR c.qty <= 0
                 OR c.family NOT IN ('F1', 'F4'))
          ON CONFLICT DO NOTHING`,
    args: [scoredAt, o.market, o.d],
  });
  // the bar-walking class only (LIMIT applies here): sized decisions of families with a plan
  const pending = await unscoredDecisions(db, o.market, o.d, o.limit ?? SCORE_BATCH);
  const calendar =
    o.calendar ??
    (
      await db.execute({
        sql: "SELECT d, kind, close_time, confirmed FROM trading_calendar WHERE market = ? ORDER BY d",
        args: [o.market],
      })
    ).rows.map((r): CalendarRow => ({
      d: text(r.d),
      kind: text(r.kind) as CalendarRow["kind"],
      close_time: r.close_time === null ? null : text(r.close_time),
      confirmed: toBig(r.confirmed) === 1n ? 1 : 0,
    }));
  const barCache = new Map<string, ViewBar[]>();
  const barStatement = (code: string) => ({
    sql: `SELECT d, o, h, l, c, volume FROM price_bar WHERE market = ? AND code = ? AND d <= ?
            AND ${listingFloor("price_bar")} ORDER BY d DESC LIMIT ?`,
    args: [o.market, code, o.d, STAGE_BAR_SESSIONS + 300], // threshold-ok: history for ATR and hold
  });
  const barsFrom = (rows: readonly Record<string, unknown>[]): ViewBar[] => {
    const list: ViewBar[] = [];
    for (const r of rows) {
      list.push({
        d: text(r.d),
        open: priceMicro(r.o),
        high: priceMicro(r.h),
        low: priceMicro(r.l),
        close: priceMicro(r.c),
        volume: toBig(r.volume),
      });
    }
    list.reverse();
    return list;
  };
  // D-877: the bars of every code the pass walks, BAR_FETCH_CHUNK statements per round trip (the very
  // statement the per-code read used), instead of one round trip per code
  const wanted = [...new Set(pending.map((x) => x.code))];
  for (let i = 0; i < wanted.length; i += BAR_FETCH_CHUNK) {
    const codes = wanted.slice(i, i + BAR_FETCH_CHUNK);
    const res = await db.batch(codes.map(barStatement), "read");
    codes.forEach((code, k) => barCache.set(code, barsFrom(res[k]!.rows)));
  }
  const barsOf = async (code: string): Promise<ViewBar[]> => {
    const hit = barCache.get(code);
    if (hit !== undefined) return hit;
    const list = barsFrom((await db.execute(barStatement(code))).rows);
    barCache.set(code, list);
    return list;
  };
  const profileCache = new Map<string, ReturnType<typeof cohortCostProfile>>();
  const profileOf = async (bookId: string) => {
    const hit = profileCache.get(bookId);
    if (hit !== undefined) return hit;
    // C.4: a challenger row (`E01#learn`, `E01#fixed`) is costed as its real book
    const rs = await db.execute({
      sql: "SELECT params_json FROM cohort WHERE id = ?",
      args: [baseBookId(bookId)],
    });
    const profile =
      rs.rows.length === 0
        ? COST_PROFILES.P5
        : cohortCostProfile(parseCohortParams(text(rs.rows[0]!.params_json)));
    profileCache.set(bookId, profile);
    return profile;
  };
  // D-890: the plan a decision was made under: the rule version stored on the decision (migration
  // 0027); a row without one (written before) walks the family's v1 plan as before
  const mapRows = await latestMaps(db, o.market);
  // D-924: a learner decision walks the generation that made it (the one in force on its night);
  // the imported fixed rule versions keep the newest fit, as before
  const learnerRows = mapRows.some(isLearnerRow) ? await learnerHistory(db, o.market) : [];
  const ruleOf = (
    family: Family,
    ruleVersion: string | null | undefined,
    d: string,
  ): FamilyNightRule | undefined => {
    if (ruleVersion === null || ruleVersion === undefined) return undefined;
    const m = mapRows.find((x) => x.family === family && x.ruleVersion === ruleVersion);
    if (m === undefined) return undefined;
    if (!isLearnerRow(m)) return ruleFromMap(family, m);
    const g = mapInForce(learnerRows, family, ruleVersion, d, o.params.decisionCutoff);
    return g === undefined ? undefined : ruleFromMap(family, g);
  };
  let scored = 0;
  let unscorable = unsized.rowsAffected;
  let open = 0;
  for (const dec of pending) {
    const family = dec.family;
    const fillD = nextTradingDay(dec.d, calendar);
    const all = await barsOf(dec.code);
    const upTo = all.filter((b) => b.d <= dec.d);
    const after = all.filter((b) => b.d > dec.d);
    const atr = atr20Micro(upTo.slice(-250)); // threshold-ok: ATR_HISTORY
    const plan = isV1Family(family)
      ? familyPlan(family, o.params, atr, ruleOf(family, dec.ruleVersion, dec.d))
      : null;
    if (
      plan === null ||
      dec.limitMicro === null ||
      dec.qty === null ||
      dec.qty <= 0 ||
      !isV1Family(family)
    ) {
      await insertOutcome(db, {
        market: o.market,
        d: dec.d,
        bookId: dec.bookId,
        code: dec.code,
        arm: dec.arm,
        fillStatus: "cancelled",
        fillMicro: null,
        fillD: null,
        exitD: null,
        exitRule: null,
        grossMicro: null,
        netMicro: null,
        outcomeClass: null,
        scoredAt,
      });
      unscorable += 1;
      continue;
    }
    if (after[0]?.d !== fillD && (after.length > 0 || o.d >= fillD)) {
      // D-354: an order fills only on the next trading day; no bar there (a gap, or only a later bar)
      // means no trade, and no backlog
      await insertOutcome(db, {
        market: o.market,
        d: dec.d,
        bookId: dec.bookId,
        code: dec.code,
        arm: dec.arm,
        fillStatus: "cancelled",
        fillMicro: null,
        fillD: null,
        exitD: null,
        exitRule: "no_fill_bar",
        grossMicro: null,
        netMicro: null,
        outcomeClass: null,
        scoredAt,
      });
      unscorable += 1;
      continue;
    }
    const advBars = upTo.slice(-o.params.windows.adv);
    let value = 0n;
    for (const b of advBars) value += b.close * b.volume;
    const advMicro = advBars.length === 0 ? 0n : value / BigInt(advBars.length);
    const res = wouldHaveOutcome({
      code: dec.code,
      family,
      qty: BigInt(dec.qty),
      limitMicro: BigInt(dec.limitMicro),
      plan,
      atrMicro: atr,
      bars: after,
      profile: await profileOf(dec.bookId),
      advMicro,
    });
    if (res === null) {
      open += 1;
      continue;
    }
    await insertOutcome(db, {
      market: o.market,
      d: dec.d,
      bookId: dec.bookId,
      code: dec.code,
      arm: dec.arm,
      fillStatus: res.fillStatus,
      fillMicro: res.fillMicro === null ? null : Number(res.fillMicro),
      fillD: res.fillD,
      exitD: res.exitD,
      exitRule: res.exitRule,
      grossMicro: res.grossMicro === null ? null : Number(res.grossMicro),
      netMicro: res.netMicro === null ? null : Number(res.netMicro),
      outcomeClass: res.outcomeClass,
      scoredAt,
    });
    scored += 1;
  }
  return { scored, unscorable, open };
}

// ---- open-time list for Cortex orders (CTX-028; run at the 09:55 re-check and at the fill) -----------------

export type OpenGuardInput = {
  readonly market: string;
  /** The session the check runs for (the fill session; the 09:55 session at the re-check). */
  readonly d: string;
  /** The session whose bars measure the universe staleness (the decision night at 09:55, else d). */
  readonly barD: string;
  readonly orderId: string;
  readonly signalId: string | null;
  readonly family: Family;
  /** null at the 09:55 run; the limit fill outcome at the fill. */
  readonly fill: LimitFillOutcome | null;
  /** The stop rule of the order's plan (first initial stop), for O06 at the fill. */
  readonly stopSpec: StopSpec | null;
  /** True when a 09:55 re-check ran for this order (O07). */
  readonly rechecked: boolean;
};

export type OpenGuardResult = {
  readonly firstFail: OpenId | null;
  readonly trace: readonly OpenTraceEntry[];
};

/**
 * `openTimeChecks` (gates/openTime.ts) with its inputs read from the database: Owner switches
 * (arena_control), sources off, the sources the night read (its input manifest), the regime, the
 * universe staleness, `max_loss_pct` and the matched cell's gap95 (kept on the Cortex signal's
 * evidence). Called for orders that carry `limit_micro` only; v1 orders never reach it.
 */
export async function cortexOpenGuard(db: Client, a: OpenGuardInput): Promise<OpenGuardResult> {
  const params = await loadAgentParams(db);
  const ctrl = await db.execute("SELECT scope, scope_key, state FROM arena_control ORDER BY id");
  const states = controlStates(
    ctrl.rows.map((r) => ({
      scope: text(r.scope),
      scopeKey: text(r.scope_key),
      state: text(r.state),
    })),
  );
  const off = (key: string): boolean => {
    const v = states.get(key);
    return v === "paused" || v === "killed";
  };
  const families = new Set<Family>(V1_FAMILIES.filter((f) => off(`family|${f}`)));
  const sourcesOff = await loadSourcesOff(db);
  const man = await db.execute({
    sql: `SELECT m.sources_json FROM cortex_decision c JOIN input_manifest m ON m.manifest_id = c.manifest_id
          WHERE c.market = ? AND c.book_id IN (SELECT cohort_id FROM arena_order WHERE id = ?)
            AND c.order_id = ? LIMIT 1`,
    args: [a.market, a.orderId, a.orderId],
  });
  const needed: InputKind[] = [];
  if (man.rows.length > 0) {
    const list = JSON.parse(text(man.rows[0]!.sources_json)) as { kind: InputKind; rows: number }[];
    for (const s of list) if (s.rows > 0) needed.push(s.kind);
  }
  const reg = await db.execute({
    sql: "SELECT state FROM regime_daily WHERE market = ? AND d < ? ORDER BY d DESC LIMIT 1",
    args: [a.market, a.d],
  });
  const regime = (reg.rows.length === 0 ? "unknown" : text(reg.rows[0]!.state)) as RegimeLabel;
  const uni = await db.execute({
    sql: `SELECT COUNT(*) AS n,
                 COALESCE(SUM(EXISTS (SELECT 1 FROM price_bar b WHERE b.market = u.market
                   AND b.code = u.code AND b.d = u.d)), 0) AS have
          FROM universe_snapshot u WHERE u.market = ? AND u.d = ? AND u.status = 'active'`,
    args: [a.market, a.barD],
  });
  const n = Number(uni.rows[0]?.n ?? 0);
  const have = Number(uni.rows[0]?.have ?? 0);
  let gap95: number | undefined;
  if (a.signalId !== null) {
    const ev = await db.execute({
      sql: "SELECT evidence_json FROM signal WHERE id = ?",
      args: [a.signalId],
    });
    if (ev.rows.length > 0) {
      const g = (JSON.parse(text(ev.rows[0]!.evidence_json)) as { gap95?: unknown }).gap95;
      if (typeof g === "number" && Number.isFinite(g)) gap95 = g;
    }
  }
  const checks = openTimeChecks({
    family: a.family,
    kills: { arena: off(`market|${a.market}`), families, sourcesOff },
    sourcesNeeded: needed,
    regime,
    staleShare: n === 0 ? 0 : 1 - have / n,
    staleUniverseMaxShare: params.cortex.staleUniverseMaxShare,
    fill: a.fill,
    stopSpec: a.stopSpec ?? { atr_micro: null, k: null, cap: null, level_micro: null },
    gap95,
    maxLoss: params.cortex.maxLoss,
    rechecked: a.rechecked,
  });
  return { firstFail: checks.firstFail, trace: checks.trace };
}
