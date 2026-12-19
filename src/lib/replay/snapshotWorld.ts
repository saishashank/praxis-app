// Snapshot-backed replay source (M4 T16, D-095 draft): a `CohortReplaySource` (and so a
// `LedgerSource`) over one loaded replay snapshot (DAT-140). Bars are the snapshot's RAW bars;
// indicator facts are built per (code, session) from the last `barsNeeded` raw bars adjusted by the
// confirmed splits with ex-date <= that session (DAT-126), exactly as the live batch builds them
// (`LiveWorld`), and only from data up to the session. The benchmark regime is the A3 series over the
// snapshot's index bars. The snapshot carries no event rows, short-interest or insider history, so
// the world reports no event coverage and both sources off: F4 runs as its "no event filter"
// variant, and the event/short-interest families output BLOCKED-DATA until those inputs exist
// (ARN-082 labels this). No clock, no randomness.
import { outcomeBars } from "@/lib/cortex/learn/outcomeBars";
import { dpsOf } from "@/lib/cortex/angles/d4";
import { rebasesByCode } from "@/lib/data/adjustBars";
import {
  AU_TIME_ZONE,
  decisionCutoffUtc,
  type IndexViewBar,
  type ViewBar,
} from "@/lib/agents/decisionView";
import { addDays, marketDate, type CalendarRow } from "@/lib/data/calendar";
import { HOME_MARKET } from "@/lib/market/profileCore.mjs";
import { benchmarkIndexOf } from "@/lib/market/staticProfile.mjs";
import type {
  EventRow,
  HaltRow,
  IndexChangeRow as PitIndexChangeRow,
  IndustryRow as PitIndustryRow,
  MacroRow,
  ShortPoint,
  TierRow,
} from "@/lib/cortex/pit/types";
import { announcementIngestBound } from "@/lib/sentinel/cutoffPoll";
import {
  adjustBars,
  barsNeeded,
  splitActionsByCode,
  splitsKnownOn,
  withReferenceData,
} from "@/lib/agents/candidates";
import {
  buildCodeFacts,
  type CodeFacts,
  type FamilyInputs,
  type IndexChangeFact,
  type Tier,
} from "@/lib/agents/families";
import { logReturns, microToFloat, stdevFloat, volumeRatio } from "@/lib/agents/indicators";
import type { AgentParams } from "@/lib/agents/params";
import { regimeSeries, type RegimeLabel } from "@/lib/agents/regime";
import type { CorpActionRecord } from "@/lib/arena/corpActions";
import { assignTiers, TIER_RULES } from "@/lib/data/universe/tiers.mjs";
import { toMicroFromVendor } from "@/lib/money/micro";
import { floorRat } from "@/lib/money/round";
import type { PoolCode } from "./controlLibrary";
import type { CohortReplaySource } from "./cohortReplay";
import type { PositionFacts } from "./returns";
import { loadSnapshot, type SnapshotAnnouncement } from "./snapshot";
import type { FundamentalFact } from "@/lib/data/sources/us/companyFacts";

type LoadedSnapshot = ReturnType<typeof loadSnapshot>;

/** D-1902: sessions of the recent typical day count (one quarter). */
export const COVERAGE_RECENT_SESSIONS = 60; // threshold-ok: one quarter of sessions
/** D-1902: a session is covered when it has at least this share of the recent median day count. */
export const COVERAGE_MIN_SHARE = 0.25; // threshold-ok: a quarter of a typical day

/**
 * D-1902: the first session from which announcement ingestion is FULL: every session from it to the
 * last one before the newest (the newest may be partial) has at least COVERAGE_MIN_SHARE of the median
 * day count of the last COVERAGE_RECENT_SESSIONS sessions. Before it, a code with no announcement may
 * simply not have been collected, so "no news" is not a fact. Null without any announcement.
 */
export function fullCoverageFrom(
  sessions: readonly string[],
  perDay: ReadonlyMap<string, number>,
): string | null {
  const last = [...perDay.keys()].sort().pop();
  if (last === undefined) return null;
  const upTo = sessions.filter((s) => s < last); // the newest day may still be filling
  if (upTo.length === 0) return null;
  const recent = upTo.slice(-COVERAGE_RECENT_SESSIONS).map((s) => perDay.get(s) ?? 0);
  const sorted = [...recent].sort((a, b) => a - b);
  const median = sorted[sorted.length >> 1]!;
  if (median <= 0) return null;
  const floor = median * COVERAGE_MIN_SHARE;
  let from: string | null = null;
  for (let i = upTo.length - 1; i >= 0; i -= 1) {
    if ((perDay.get(upTo[i]!) ?? 0) < floor) break;
    from = upTo[i]!;
  }
  return from;
}

const MAX_SPLIT_DENOM = 20; // threshold-ok: search bound for a small-integer split ratio
const RATIO_EPS = 1e-9; // threshold-ok: numeric-stability epsilon
/** D-1905: outcome re-bases are every recorded one up to the window's end (known-by does not apply). */
const OUTCOME_KNOWN_BY = "9999-12-31T00:00:00.000Z";
const RATIO_LOOKBACK = 4; // threshold-ok: last five sessions of volume ratios, as in agents/forwardLedger

type UniverseRow = { d: string; code: string; tier: Tier; halted: number };
type IndexRow = { index_code: string; d: string; c_micro: number };
type IndustryRow = {
  code: string;
  industry: string;
  source: string;
  as_of: string;
  loaded_at?: string | null;
};
type IndexChangeRow = {
  code: string;
  index_name: string;
  kind: "add" | "delete";
  announced: string | null;
  effective: string;
  loaded_at?: string | null;
};

/** D-285: a reference row is known by a cut-off when it carries no load time or was loaded by then. */
const loadedBy = (loadedAt: string | null | undefined, cutMs: number): boolean => {
  if (loadedAt === null || loadedAt === undefined) return true;
  const t = Date.parse(loadedAt);
  return Number.isFinite(t) && t <= cutMs;
};

/** price factor (<1 for a split) -> shares-per-share ratio as a small integer pair, or null. */
export function ratioPayload(type: string, factor: number): { new: number; old: number } | null {
  if (!(factor > 0)) return null;
  const inv = 1 / factor; // shares after per share before
  for (let old = 1; old <= MAX_SPLIT_DENOM; old += 1) {
    const nw = Math.round(inv * old);
    if (nw >= 1 && Math.abs(nw / old - inv) < RATIO_EPS) {
      if (type === "bonus_issue") return nw > old ? { new: nw - old, old } : null;
      return { new: nw, old };
    }
  }
  return null;
}

/** Confirmed quantity-changing actions of the snapshot as arena records (others are not replayed). */
export function corpRecordsOf(snap: LoadedSnapshot): CorpActionRecord[] {
  const out: CorpActionRecord[] = [];
  for (const a of snap.corporateActions) {
    if (a.type !== "split" && a.type !== "consolidation" && a.type !== "bonus_issue") continue;
    const p = ratioPayload(a.type, a.factor);
    if (p === null) continue;
    out.push({
      id: `snap:${a.code}:${a.ex_date}:${a.action_id}`,
      code: a.code,
      type: a.type,
      exDate: a.ex_date,
      payload: p,
      knownAt: a.known_at ?? null,
    });
  }
  return out;
}

/**
 * GL-05: is the announcement usable by the decision it belongs to? That is the session whose cut-off
 * follows its publication (the same day before the cut-off, else the next day). A row without
 * first_ingested_at is legacy and always visible. The bound is the live rule: the day's stored marker
 * when it lies in [cut-off, cut-off + 4 min], else cut-off + 4 min.
 */
export function snapshotAnnouncementVisible(
  a: SnapshotAnnouncement,
  markers: ReadonlyMap<string, string>,
  decisionCutoffHhmm: string,
): boolean {
  if (a.first_ingested_at === null || a.first_ingested_at === undefined) return true;
  let day = marketDate(new Date(a.published_at), AU_TIME_ZONE);
  if (a.published_at >= decisionCutoffUtc(day, decisionCutoffHhmm)) day = addDays(day, 1);
  const bound = announcementIngestBound(
    markers.get(day) ?? null,
    decisionCutoffUtc(day, decisionCutoffHhmm),
  );
  return a.first_ingested_at <= bound;
}

/** TST-109 (M20 A5, D-1111): a company fact was read at a decision instant that precedes its filing. */
export class FactAheadOfFiling extends Error {
  constructor(
    readonly fact: Pick<FundamentalFact, "concept" | "periodEnd" | "accession" | "filedAt">,
    decisionAt: string,
  ) {
    super(
      `TST-109 fact read ahead of its filing: ${fact.concept} ${fact.periodEnd} accession ${fact.accession} filed ${fact.filedAt}, decision ${decisionAt}`,
    );
    this.name = "FactAheadOfFiling";
  }
}

/** True when the fact had been filed by the decision instant (`filed_at <= decisionAt`): the only facts a decision may read. */
export function factVisible(
  fact: Pick<FundamentalFact, "filedAt">,
  decisionAt: string | Date,
): boolean {
  const at = decisionAt instanceof Date ? decisionAt.getTime() : Date.parse(decisionAt);
  if (Number.isNaN(at)) throw new RangeError(`unreadable decision instant: ${String(decisionAt)}`);
  return Date.parse(fact.filedAt) <= at;
}

/** Throws `FactAheadOfFiling` for the first fact filed after the decision instant (the TST-109 fact check). */
export function assertFactsKnown(
  facts: readonly Pick<FundamentalFact, "concept" | "periodEnd" | "accession" | "filedAt">[],
  decisionAt: string | Date,
): void {
  const iso = decisionAt instanceof Date ? decisionAt.toISOString() : decisionAt;
  for (const f of facts) if (!factVisible(f, decisionAt)) throw new FactAheadOfFiling(f, iso);
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * D-185: facts memoised per session, keeping only the most recent sessions. Every pass (ledger,
 * cohorts, controls) walks forward day by day, so recent days hold almost every hit. An unbounded
 * memo held about 2,000 codes x 1,800 sessions of facts and ran the heap out on the 2020-2026
 * history. A miss only recomputes the same pure facts; results never change.
 */
const MEMO_SESSIONS = 8; // threshold-ok: memo window in sessions (memory bound, not a rule)

class DayMemo<T> {
  private readonly days = new Map<string, Map<string, T>>();
  get(d: string, code: string): T | undefined {
    return this.days.get(d)?.get(code);
  }
  set(d: string, code: string, value: T): void {
    let day = this.days.get(d);
    if (day === undefined) {
      if (this.days.size >= MEMO_SESSIONS) {
        const oldest = this.days.keys().next().value as string;
        this.days.delete(oldest);
      }
      day = new Map();
      this.days.set(d, day);
    }
    day.set(code, value);
  }
}

export type SnapshotWorldOptions = {
  readonly params: AgentParams;
  readonly market?: string;
  /** Benchmark index code of the regime classifier (default: the first index in the snapshot). */
  readonly indexCode?: string;
  /**
   * D-189: "bars" computes the ARN-010 tiers of every session from the bars before it (the replay
   * runner); "snapshot" (default) reads them from the universe rows (test worlds set them directly).
   */
  readonly tierSource?: "bars" | "snapshot";
  /**
   * D-1904: the measure check only (never a decision replay): an announcement counts from its ASX
   * publish time, so the one-off back-fill of the archive is usable. A decision replay keeps GL-05
   * (first stored by the bound), because the live run could not see a row stored later.
   */
  readonly announcementsAtPublish?: boolean;
};

export class SnapshotWorld implements CohortReplaySource {
  readonly sessions: readonly string[];
  readonly market: string;
  readonly sha: string;
  readonly firstBarD: string | null;
  private readonly index = new Map<string, number>();
  private readonly bars = new Map<string, ViewBar[]>();
  private readonly barIdx = new Map<string, Map<string, number>>();
  private readonly tiers = new Map<string, UniverseRow[]>();
  private readonly splits: ReturnType<typeof splitActionsByCode>["byCode"];
  private readonly actions: CorpActionRecord[];
  private readonly regime = new Map<string, RegimeLabel>();
  private readonly memo = new DayMemo<CodeFacts>();
  private readonly pfMemo = new DayMemo<PositionFacts | null>();
  private readonly tierDays = new Map<
    string,
    ReadonlyMap<string, { tier: Tier; active: boolean }>
  >();
  private readonly need: number;
  /** FAM-006: industry rows by code (finer manual class and the ASX group), oldest as_of first. */
  private readonly industries = new Map<string, IndustryRow[]>();
  /** DAT-234: index changes by code, oldest effective date first. */
  private readonly indexChanges = new Map<
    string,
    { fact: IndexChangeFact; loaded: string | null }[]
  >();
  readonly codes: readonly string[];
  /** Announcement days of the snapshot (DAT-125 list input). */
  readonly announcements: readonly { readonly code: string; readonly d: string }[];
  /** D-1902: the visible announcement rows themselves (GL-05 bound applied). */
  private readonly annVisible: readonly SnapshotAnnouncement[];
  /** Delisting dates by code, from the confirmed corporate actions of type `delisting`. */
  readonly delistings: ReadonlyMap<string, string>;
  /** M15 P3: the snapshot's raw tables the Cortex replay world is built from (read-only views). */
  private readonly calendarAll: CalendarRow[];
  private readonly indexBarsBy = new Map<string, IndexViewBar[]>();
  private readonly shortsBy = new Map<string, ShortPoint[]>();
  private readonly macroBy = new Map<string, MacroRow[]>();
  private readonly cortexActions = new Map<string, CorpActionRecord[]>();
  private readonly hasIndexChanges: boolean;

  constructor(
    snap: LoadedSnapshot,
    private readonly o: SnapshotWorldOptions,
  ) {
    this.market = o.market ?? HOME_MARKET;
    this.sha = snap.sha;
    this.sessions = (snap.tables.calendar as unknown as { d: string; kind: string }[])
      .filter((r) => r.kind === "session" || r.kind === "early_close")
      .map((r) => r.d)
      .sort(cmp);
    this.sessions.forEach((d, i) => this.index.set(d, i));
    for (const b of snap.bars) {
      let list = this.bars.get(b.code);
      if (list === undefined) this.bars.set(b.code, (list = []));
      list.push({
        d: b.d,
        open: toMicroFromVendor(b.o),
        high: toMicroFromVendor(b.h),
        low: toMicroFromVendor(b.l),
        close: toMicroFromVendor(b.c),
        volume: BigInt(b.volume),
      });
    }
    let first: string | null = null;
    for (const [code, list] of this.bars) {
      list.sort((a, b) => cmp(a.d, b.d));
      this.barIdx.set(code, new Map(list.map((b, i) => [b.d, i])));
      if (first === null || list[0]!.d < first) first = list[0]!.d;
    }
    this.firstBarD = first;
    this.codes = [...this.bars.keys()].sort(cmp);
    for (const r of snap.tables.universe as unknown as UniverseRow[]) {
      let list = this.tiers.get(r.code);
      if (list === undefined) this.tiers.set(r.code, (list = []));
      list.push(r);
    }
    for (const l of this.tiers.values()) l.sort((a, b) => cmp(a.d, b.d));
    // GL-05: an announcement first stored after the bound live had for its deciding session is not
    // used (the stored marker of that day, else cut-off + 4 min); rows without first_ingested_at stay.
    const markers = new Map(
      ((snap.tables.cutoff_polls ?? []) as unknown as { d: string; at: string }[]).map((m) => [
        m.d,
        m.at,
      ]),
    );
    this.annVisible = (snap.tables.announcements as unknown as SnapshotAnnouncement[]).filter(
      (a) =>
        o.announcementsAtPublish === true ||
        snapshotAnnouncementVisible(a, markers, o.params.decisionCutoff),
    );
    this.announcements = this.annVisible.map((a) => ({
      code: a.code,
      d: a.published_at.slice(0, 10), // threshold-ok: ISO date prefix length
    }));
    const dl = new Map<string, string>();
    for (const a of snap.corporateActions) {
      if (a.type === "delisting" && (dl.get(a.code) ?? "9999") > a.ex_date)
        dl.set(a.code, a.ex_date);
    }
    this.delistings = dl;
    this.actions = corpRecordsOf(snap);
    this.splits = splitActionsByCode(this.actions).byCode;
    this.need = barsNeeded(o.params);
    // reference data (older snapshots have neither table: they read as empty, v1 behaviour)
    for (const r of (snap.tables.industry ?? []) as unknown as IndustryRow[]) {
      const list = this.industries.get(r.code);
      if (list === undefined) this.industries.set(r.code, [r]);
      else list.push(r);
    }
    for (const list of this.industries.values()) list.sort((a, b) => cmp(a.as_of, b.as_of));
    for (const r of (snap.tables.index_changes ?? []) as unknown as IndexChangeRow[]) {
      const fact: IndexChangeFact = {
        indexName: r.index_name,
        kind: r.kind,
        announced: r.announced,
        effective: r.effective,
      };
      const entry = { fact, loaded: r.loaded_at ?? null };
      const list = this.indexChanges.get(r.code);
      if (list === undefined) this.indexChanges.set(r.code, [entry]);
      else list.push(entry);
    }
    for (const list of this.indexChanges.values()) {
      list.sort(
        (a, b) =>
          cmp(a.fact.effective, b.fact.effective) || cmp(a.fact.indexName, b.fact.indexName),
      );
    }
    this.buildRegime(snap.tables.index_bars as unknown as IndexRow[]);
    // M15 P3: tables for the Cortex as-of world (all additive; an older snapshot reads as empty)
    this.calendarAll = (
      snap.tables.calendar as unknown as {
        d: string;
        kind: CalendarRow["kind"];
        close_time: string | null;
        confirmed: 0 | 1;
      }[]
    )
      .map((r) => ({ d: r.d, kind: r.kind, close_time: r.close_time, confirmed: r.confirmed }))
      .sort((a, b) => cmp(a.d, b.d));
    for (const r of snap.indexBars) {
      const list = this.indexBarsBy.get(r.index_code);
      const bar = { d: r.d, close: BigInt(r.c_micro) };
      if (list === undefined) this.indexBarsBy.set(r.index_code, [bar]);
      else list.push(bar);
    }
    for (const list of this.indexBarsBy.values()) list.sort((a, b) => cmp(a.d, b.d));
    for (const r of snap.shortInterest) {
      const list = this.shortsBy.get(r.code);
      const pt = { asOf: r.as_of, ppm: r.ppm };
      if (list === undefined) this.shortsBy.set(r.code, [pt]);
      else list.push(pt);
    }
    for (const list of this.shortsBy.values()) list.sort((a, b) => cmp(a.asOf, b.asOf));
    for (const r of snap.macroSeries) {
      const list = this.macroBy.get(r.series);
      const row: MacroRow =
        r.published_at === null || r.published_at === undefined
          ? { obsD: r.obs_d, value: r.value }
          : { obsD: r.obs_d, value: r.value, publishedAt: r.published_at };
      if (list === undefined) this.macroBy.set(r.series, [row]);
      else list.push(row);
    }
    for (const list of this.macroBy.values()) list.sort((a, b) => cmp(a.obsD, b.obsD));
    // D-321: provenance from the snapshot's corporate-action evidence. A row without the columns is a
    // legacy vendor row (confirmed, vendor-only): it adjusts prices (CTX-050) but is never a candidate
    // and never re-bases a Cortex stop. Rows are in file order (code, ex_date, action_id).
    const provenanceBy = new Map<string, { sources: string[]; status: string }>();
    for (const a of snap.corporateActions) {
      provenanceBy.set(`snap:${a.code}:${a.ex_date}:${a.action_id}`, {
        sources:
          a.sources === null || a.sources === undefined || a.sources === ""
            ? ["vendor"]
            : a.sources.split(","),
        status: a.status ?? "confirmed",
      });
    }
    for (const rec of this.actions) {
      const prov = provenanceBy.get(rec.id)!;
      const list = this.cortexActions.get(rec.code);
      const withProv = { ...rec, ...prov } as CorpActionRecord;
      if (list === undefined) this.cortexActions.set(rec.code, [withProv]);
      else list.push(withProv);
    }
    this.hasIndexChanges = this.indexChanges.size > 0;
  }

  // ---- M15 P3: the Cortex as-of world's inputs (cortexReplay.ts assembles them) -----------------------------

  /** Calendar rows of the snapshot (sessions, holidays, early closes), oldest first. */
  calendarRows(): readonly CalendarRow[] {
    return this.calendarAll;
  }

  /** Raw bars of the code, oldest first (empty when unknown). */
  barsOf(code: string): readonly ViewBar[] {
    return this.bars.get(code) ?? [];
  }

  /** Tier rows of the code (universe snapshots), oldest first. */
  tierRowsOf(code: string): readonly TierRow[] {
    return (this.tiers.get(code) ?? []).map((r) => ({ d: r.d, tier: r.tier }));
  }

  /** Halted flags of the code per universe row. */
  haltRowsOf(code: string): readonly HaltRow[] {
    return (this.tiers.get(code) ?? []).map((r) => ({ d: r.d, halted: r.halted === 1 }));
  }

  /**
   * D-1084: the universe of night `d` for the warm start, point in time: the bar-derived tier (from the
   * bars before `d`) of every code that is active and not halted on `d`.
   */
  warmTiersOn(d: string): ReadonlyMap<string, string> {
    const out = new Map<string, string>();
    for (const [code, t] of this.tiersAt(d)) {
      if (!t.active) continue;
      if (this.tiers.get(code)?.some((r) => r.d === d && r.halted === 1) === true) continue;
      out.set(code, t.tier);
    }
    return out;
  }

  /** D-1084: the closes (as plain numbers) of every code with a bar on `d`. */
  warmClosesOn(d: string): ReadonlyMap<string, number> {
    const out = new Map<string, number>();
    for (const [code, list] of this.bars) {
      const i = this.barIdx.get(code)?.get(d);
      if (i !== undefined) out.set(code, microToFloat(list[i]!.close));
    }
    return out;
  }

  /** D-1084: usable closes (open and close above zero, as the database read keeps them) from `from` to `to`. */
  warmBars(
    codes: readonly string[],
    from: string,
    to: string,
  ): Map<string, { d: string; c: number }[]> {
    const out = new Map<string, { d: string; c: number }[]>();
    for (const code of codes) {
      const list = (this.bars.get(code) ?? [])
        .filter((b) => b.d >= from && b.d <= to && b.close > 0n && b.open > 0n)
        .map((b) => ({ d: b.d, c: microToFloat(b.close) }));
      if (list.length > 0) out.set(code, list);
    }
    return out;
  }

  /**
   * D-1905: the OUTCOME series of the codes from `from` to `to` for the measure test: a total-return
   * index on the snapshot's recorded re-bases (every one with ex-date <= to: an outcome, not a decision
   * input) and cash dividends (the snapshot's plus `extraDividends`), segmented at unexplained breaks.
   */
  outcomeBarsOf(
    codes: readonly string[],
    from: string,
    to: string,
    extraDividends?: ReadonlyMap<string, readonly CorpActionRecord[]>,
  ): Map<string, { d: string; c: number; seg?: number }[]> {
    const rebases = rebasesByCode(this.actions, to, OUTCOME_KNOWN_BY);
    const out = new Map<string, { d: string; c: number; seg?: number }[]>();
    for (const code of codes) {
      const raw = (this.bars.get(code) ?? [])
        .filter((b) => b.d <= to && b.close > 0n && b.open > 0n)
        .map((b) => ({ d: b.d, c: microToFloat(b.close), v: Number(b.volume) }));
      if (raw.length === 0) continue;
      const divs = [...this.corpActions(code), ...(extraDividends?.get(code) ?? [])]
        .filter((a) => a.type === "cash_dividend" || a.type === "special_dividend")
        .map((a) => ({ exDate: a.exDate, dps: dpsOf(a.payload) ?? 0 }));
      const seen = new Set<string>();
      const dividends = divs.filter((x) =>
        seen.has(x.exDate) ? false : (seen.add(x.exDate), true),
      );
      const list = outcomeBars(raw, rebases.get(code) ?? [], dividends).filter((b) => b.d >= from);
      if (list.length > 0) out.set(code, list);
    }
    return out;
  }

  /** True when the ARN-010 tiers come from the bars (the replay runner) and not the universe rows. */
  get barsTiered(): boolean {
    return this.o.tierSource === "bars";
  }

  /**
   * The tier and halt series the Cortex replay reads, as change points, for the sessions from `fromD`
   * on, from the bar-derived tiers (`tiersAt`, D-189), the same series `familyInputs` uses. The raw
   * universe rows cover only the last live sessions, so they cannot serve a night older than that
   * (D-1082). A code below the floor on a session gets a null tier, as the live stage leaves a
   * non-active universe row out. Bounded: only the sessions from `fromD`, not the whole history.
   */
  cortexTierRows(fromD: string): {
    readonly tiers: ReadonlyMap<string, readonly TierRow[]>;
    readonly halts: ReadonlyMap<string, readonly HaltRow[]>;
  } {
    const tiers = new Map<string, TierRow[]>();
    const halts = new Map<string, HaltRow[]>();
    const lastTier = new Map<string, Tier | null>();
    const lastHalt = new Map<string, boolean>();
    const haltedOn = new Map<string, Set<string>>();
    for (const [code, rows] of this.tiers) {
      haltedOn.set(code, new Set(rows.filter((r) => r.halted === 1).map((r) => r.d)));
    }
    for (const d of this.sessions) {
      if (d < fromD) continue;
      const day = this.tiersAt(d);
      for (const code of this.codes) {
        const t = day.get(code);
        const tier = t !== undefined && t.active ? t.tier : null;
        const halted = haltedOn.get(code)?.has(d) ?? false;
        if (!lastTier.has(code) || lastTier.get(code) !== tier) {
          const list = tiers.get(code) ?? [];
          list.push({ d, tier });
          tiers.set(code, list);
          lastTier.set(code, tier);
        }
        if (!lastHalt.has(code) || lastHalt.get(code) !== halted) {
          const list = halts.get(code) ?? [];
          list.push({ d, halted });
          halts.set(code, list);
          lastHalt.set(code, halted);
        }
      }
    }
    return { tiers, halts };
  }

  /** Index closes of one index (AXJO, GSPC, VIX), oldest first; empty when absent. */
  indexBarsOf(indexCode: string): readonly IndexViewBar[] {
    return this.indexBarsBy.get(indexCode) ?? [];
  }

  /** ASIC short-interest points by code, oldest first (empty map: the table is absent). */
  shortInterest(): ReadonlyMap<string, readonly ShortPoint[]> {
    return this.shortsBy;
  }

  /** Macro observations by series, oldest first (empty map: the table is absent). */
  macroSeries(): ReadonlyMap<string, readonly MacroRow[]> {
    return this.macroBy;
  }

  /**
   * D-1902: the visible announcements as UNCLASSIFIED Cortex event rows (category "other", not price
   * sensitive, no polarity, no day-0 facts), by code, oldest publication first. Day 0 is the market
   * date of publication, moved to the next session when that date is not one. Only an angle that
   * asks "was there any announcement" (A-D2-07) may read these; a classified-event angle would not
   * see its categories. Empty when the snapshot has no announcements.
   */
  announcementEvents(): ReadonlyMap<string, readonly EventRow[]> {
    const out = new Map<string, EventRow[]>();
    const sessions = this.sessions;
    const nextSession = (d: string): string | null => {
      let lo = 0;
      let hi = sessions.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (sessions[m]! < d) lo = m + 1;
        else hi = m;
      }
      return lo < sessions.length ? sessions[lo]! : null;
    };
    for (const a of this.annVisible) {
      const day0 = nextSession(marketDate(new Date(a.published_at), AU_TIME_ZONE));
      if (day0 === null) continue;
      const row: EventRow = {
        id: `snapshot|${a.ann_id}`,
        code: a.code,
        day0,
        groupKey: `${a.code}|${day0}`,
        category: "other",
        priceSensitive: false,
        polarity: 0,
        ar: null,
        volRatio: null,
        timed: true,
        day0LowMicro: null,
        publishedAt: a.published_at,
      };
      const list = out.get(a.code);
      if (list === undefined) out.set(a.code, [row]);
      else list.push(row);
    }
    for (const list of out.values()) {
      list.sort((x, y) => cmp(x.publishedAt, y.publishedAt) || cmp(x.id, y.id));
    }
    return out;
  }

  private benchRegime: Map<string, RegimeLabel> | null = null;

  /**
   * D-1902: the regime the Cortex would have read for night `d`: the benchmark (the market's own
   * index, as regime_daily) state of the last session before `d`, from the snapshot's index closes.
   * Null when the snapshot has no such close.
   */
  warmRegimeBefore(d: string): string | null {
    if (this.benchRegime === null) {
      const rows = this.indexBarsOf(benchmarkIndexOf(this.market));
      const res = regimeSeries(
        rows.map((b) => b.close),
        this.o.params,
      );
      this.benchRegime = new Map(rows.map((b, i) => [b.d, res[i]!.state] as const));
    }
    let best: string | null = null;
    for (const s of this.benchRegime.keys()) if (s < d && (best === null || s > best)) best = s;
    return best === null ? null : this.benchRegime.get(best)!;
  }

  /** D-1902: the first and last announcement day of the snapshot and the count per month. */
  announcementCoverage(): {
    first: string | null;
    last: string | null;
    perMonth: Map<string, number>;
    /** The first session of FULL coverage (fullCoverageFrom), null when there is none. */
    fullFrom: string | null;
  } {
    const perDay = new Map<string, number>();
    for (const a of this.announcements) perDay.set(a.d, (perDay.get(a.d) ?? 0) + 1);
    const base = this.coverageOf();
    return { ...base, fullFrom: fullCoverageFrom(this.sessions, perDay) };
  }

  private coverageOf(): {
    first: string | null;
    last: string | null;
    perMonth: Map<string, number>;
  } {
    let first: string | null = null;
    let last: string | null = null;
    const perMonth = new Map<string, number>();
    for (const a of this.announcements) {
      if (first === null || a.d < first) first = a.d;
      if (last === null || a.d > last) last = a.d;
      const m = a.d.slice(0, 7); // threshold-ok: YYYY-MM prefix length
      perMonth.set(m, (perMonth.get(m) ?? 0) + 1);
    }
    return { first, last, perMonth };
  }

  /** Quantity-changing actions by code with their provenance (D-321), for the Cortex corporate-action state. */
  cortexCorpActions(): ReadonlyMap<string, readonly CorpActionRecord[]> {
    return this.cortexActions;
  }

  /** Industry rows of the code as the Cortex view reads them (the newest manual class, else the group). */
  industryRowsOf(code: string): readonly PitIndustryRow[] {
    return (this.industries.get(code) ?? []).map((r) => ({
      asOf: r.as_of,
      industry: r.industry,
    }));
  }

  /** The DAT-234 list per code with its load stamp; null when the snapshot carries none (G08 fails closed). */
  indexChangeRowsOf(): ReadonlyMap<string, readonly PitIndexChangeRow[]> | null {
    if (!this.hasIndexChanges) return null;
    const out = new Map<string, PitIndexChangeRow[]>();
    for (const [code, list] of this.indexChanges) {
      out.set(
        code,
        list.map((e) => ({ ...e.fact, knownAt: e.loaded })),
      );
    }
    return out;
  }

  private buildRegime(rows: IndexRow[]): void {
    if (rows.length === 0) return;
    const code = this.o.indexCode ?? rows[0]!.index_code;
    const mine = rows.filter((r) => r.index_code === code).sort((a, b) => cmp(a.d, b.d));
    const res = regimeSeries(
      mine.map((r) => BigInt(r.c_micro)),
      this.o.params,
    );
    mine.forEach((r, i) => this.regime.set(r.d, res[i]!.state));
  }

  /** D-189: the ARN-010 tiers of session `d` from the bars of the 60 sessions before it. */
  private tiersAt(d: string): ReadonlyMap<string, { tier: Tier; active: boolean }> {
    const hit = this.tierDays.get(d);
    if (hit !== undefined) return hit;
    const idx = this.index.get(d);
    const from =
      idx === undefined ? d : this.sessions[Math.max(0, idx - TIER_RULES.windowSessions)]!;
    const rows = this.codes.map((code) => {
      const list = this.bars.get(code)!;
      // bars strictly before d, from the window start
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid]!.d < d) lo = mid + 1;
        else hi = mid;
      }
      const traded: bigint[] = [];
      for (let j = lo - 1; j >= 0 && list[j]!.d >= from; j -= 1) {
        traded.push(list[j]!.close * list[j]!.volume);
      }
      return {
        code,
        priceMicro: lo > 0 ? list[lo - 1]!.close : 0n,
        tradedMicro: traded,
        listedSince: list.length > 0 ? list[0]!.d : null,
        mcapMicro: null,
      };
    });
    const out = new Map<string, { tier: Tier; active: boolean }>();
    for (const [code, t] of assignTiers(rows, d)) {
      out.set(code, { tier: t.tier as Tier, active: t.status === "active" });
    }
    if (this.tierDays.size >= MEMO_SESSIONS) {
      this.tierDays.delete(this.tierDays.keys().next().value as string);
    }
    this.tierDays.set(d, out);
    return out;
  }

  /** False for a code below the U3 floor on `d` (bars tier source only): no family sees it. */
  private activeOn(code: string, d: string): boolean {
    return this.o.tierSource !== "bars" || (this.tiersAt(d).get(code)?.active ?? false);
  }

  private tierOn(code: string, d: string): { tier: Tier; halted: boolean } {
    if (this.o.tierSource === "bars") {
      const row = this.tiers.get(code)?.find((x) => x.d === d);
      return { tier: this.tiersAt(d).get(code)?.tier ?? "U3", halted: row?.halted === 1 };
    }
    const list = this.tiers.get(code);
    if (list === undefined) return { tier: "U1", halted: false };
    let lo = 0;
    let hi = list.length - 1;
    let hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid]!.d <= d) {
        hit = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const r = hit >= 0 ? list[hit]! : list[0]!;
    return { tier: r.tier, halted: list[hit >= 0 ? hit : 0]!.d === d && r.halted === 1 };
  }

  /** GL-02: the decision cut-off (UTC) of session `d`, as batch 2b and the cohort replay derive it. */
  decisionCutoffOf(d: string): string {
    return decisionCutoffUtc(d, this.o.params.decisionCutoff);
  }

  corpActions(code: string): readonly CorpActionRecord[] {
    return this.actions.filter((a) => a.code === code);
  }

  bar(code: string, d: string): ViewBar | null {
    const i = this.barIdx.get(code)?.get(d);
    return i === undefined ? null : this.bars.get(code)![i]!;
  }

  /** The code's industry as of `d`: the newest manual class, else the ASX industry group. */
  private industryOn(code: string, d: string): string | null {
    const list = this.industries.get(code);
    if (list === undefined) return null;
    const cutMs = Date.parse(this.decisionCutoffOf(d));
    let cls: string | null = null;
    let grp: string | null = null;
    for (const r of list) {
      if (r.source === "class" && r.as_of <= d && loadedBy(r.loaded_at, cutMs)) cls = r.industry;
      if (r.source === "instrument") grp = r.industry;
    }
    return cls ?? grp;
  }

  /** DAT-234 index changes of the code that were loaded by the decision cut-off of `d` (D-285). */
  private indexChangesOn(code: string, d: string): IndexChangeFact[] | undefined {
    const list = this.indexChanges.get(code);
    if (list === undefined) return undefined;
    const cutMs = Date.parse(this.decisionCutoffOf(d));
    return list.filter((e) => loadedBy(e.loaded, cutMs)).map((e) => e.fact);
  }

  private factsAt(code: string, i: number): CodeFacts {
    const d = this.bars.get(code)![i]!.d;
    let f = this.memo.get(d, code);
    if (f === undefined) {
      const raw = this.bars.get(code)!.slice(Math.max(0, i + 1 - this.need), i + 1);
      const known = splitsKnownOn(this.splits.get(code) ?? [], d, this.o.params.decisionCutoff);
      const { tier, halted } = this.tierOn(code, d);
      f = withReferenceData(
        buildCodeFacts(
          { code, tier, adjusted: adjustBars(raw, known), raw, halted },
          this.o.params,
        ),
        this.industryOn(code, d),
        this.indexChangesOn(code, d),
      );
      this.memo.set(d, code, f);
    }
    return f;
  }

  /** Codes with a bar on `d`, in code order, with their bar position. */
  private tradedOn(d: string): { code: string; i: number }[] {
    const out: { code: string; i: number }[] = [];
    for (const code of this.codes) {
      const i = this.barIdx.get(code)?.get(d);
      if (i !== undefined) out.push({ code, i });
    }
    return out;
  }

  positionFacts(code: string, d: string): PositionFacts | null {
    const hit = this.pfMemo.get(d, code);
    if (hit !== undefined) return hit;
    const i = this.barIdx.get(code)?.get(d);
    if (i === undefined) return null;
    const f = this.factsAt(code, i);
    const raw = this.bars.get(code)!.slice(Math.max(0, i + 1 - this.need), i + 1);
    const known = splitsKnownOn(this.splits.get(code) ?? [], d, this.o.params.decisionCutoff);
    const volumes = adjustBars(raw, known).map((b) => b.volume);
    const ratios = [];
    for (let j = RATIO_LOOKBACK; j >= 0; j -= 1) {
      ratios.push(
        volumeRatio(volumes.slice(0, volumes.length - j), this.o.params.windows.volumeRatio),
      );
    }
    const facts: PositionFacts = {
      atrMicro: f.ind.atrWarm ? f.ind.atrMicro : null,
      closeAboveExitSma: f.ind.closeAboveSmaShort,
      volumeRatios: ratios,
      events: [],
    };
    this.pfMemo.set(d, code, facts);
    return facts;
  }

  familyInputs(d: string): FamilyInputs {
    const idx = this.index.get(d);
    if (idx === undefined) throw new RangeError(`unknown session ${d}`);
    return {
      market: this.market,
      d,
      regime: this.regime.get(d) ?? "unknown",
      sessions: this.sessions.slice(0, idx + 1),
      sources: { asx: "off", asic: "off" },
      eventCoverage: false,
      codes: this.tradedOn(d)
        .filter(({ code }) => this.activeOn(code, d))
        .map(({ code, i }) => this.factsAt(code, i)),
      events: [],
    };
  }

  halted(code: string, d: string): boolean | null {
    const list = this.tiers.get(code);
    const r = list?.find((x) => x.d === d);
    return r === undefined ? null : r.halted === 1;
  }

  controlUniverse(d: string): readonly PoolCode[] {
    const traded = this.tradedOn(d).filter(({ code }) => this.activeOn(code, d));
    return traded.map(({ code, i }): PoolCode => {
      const f = this.factsAt(code, i);
      const closes = this.bars
        .get(code)!
        .slice(Math.max(0, i - 40), i + 1) // threshold-ok: pre-roll closes feeding the vol window (test-world fixture)
        .map((b) => microToFloat(b.close));
      return {
        code,
        tier: f.tier,
        vol20: stdevFloat(logReturns(closes), this.o.params.windows.vol, 1),
        atrMicro: f.ind.atrMicro,
        advMicro: f.ind.adv === null ? 0n : floorRat(f.ind.adv),
        eligible: f.tier === "U1" && f.ind.atrWarm && !f.halted,
      };
    });
  }
}
