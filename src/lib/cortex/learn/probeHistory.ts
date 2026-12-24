// D-1902 (Owner, 17 Dec 2026): the HISTORIC PROBE CHECK. Instead of waiting about 120 sessions after a
// probe opens, every candidate measure (CAUSE_ANGLES) that a family could try is scored back over the
// last N sessions as of each evening (warmStart probe mode: point in time, the next day's and next
// four weeks' real moves), as if its probe had opened on the window's first night. The test is the
// unchanged strict promotion test (learn/base.ts: two 60-session blocks agreeing, pooled t > 3, BH over
// every probe charged, four weeks and regimes not against it).
//
// One look (the Owner's "run once"): the mover-cause trigger is NOT used to pick the candidates;
// every eligible (family, measure) pair is opened and charged, which makes the BH family larger and
// the test stricter, never looser. A dry run computes the verdicts and writes nothing. A real run
// writes the probe rows (insert-or-ignore, manifest `probehist:`), opens the probes on the window's
// first night (charged first, as openProbe always does) and then runs the weekly base step
// (baseWeekly) itself: the first call writes base version 1 where a family has none, the second
// runs the test and makes the change, so promotion is the same code path as a live weekly run. The
// learner restarts on the new base at its next weekly run (it follows the newest fixed map row).
import { nextTradingDay, sessionsBetween, type CalendarRow } from "@/lib/data/calendar";
import { ANGLES, angleById, canActivate, scoredSet } from "../angles/registry";
import type { AngleDef, AngleStatus } from "../angles/types";
import { newestPerFamily } from "../stage";
import type { BatchExec, CortexFamily } from "../store/common";
import { insertMap, latestMaps, type MapRow } from "../store/maps";
import { latestPassports } from "../store/passports";
import {
  BASE_Q,
  BLOCK_SESSIONS,
  blockEvidence,
  chooseChange,
  strictVerdicts,
  type BlockEvidence,
  type EvidenceNight,
  type Verdict,
} from "./base";
import {
  BASE_SEQ0,
  baseCellId,
  baseWeekly,
  openProbe,
  PROBE_SEQ0,
  type BaseWeeklyResult,
} from "./baseStage";
import {
  BASE_CELL_KIND,
  PROBE_CELL_KIND,
  baseEvents,
  baseVersions,
  chargeTrial,
  chargedCells,
  insertBaseVersion,
  latestBases,
  settleTrial,
  type BaseVersionRow,
} from "./baseStore";
import { familyWords } from "./learnWords";
import { CAUSE_ANGLES, measureName, probeEligible, probeStates } from "./probes";
import type { AngleDayRow } from "./scorecard";
import { insertAngleDays, logEvent } from "./store";

/** The registry angles a probe can be (every measure a recurring cause maps to), sorted. */
export const PROBE_ANGLE_IDS: readonly string[] = [
  ...new Set(Object.values(CAUSE_ANGLES).flat()),
].sort();

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * D-1913 (design section 5): the last session the masked measures may be scored on: the day before the
 * forward alarm and monitors start (PC-HARM). Set once, never moved. Null would refuse nothing.
 */
export const MASKED_MEASURES_LOCK_D: string | null = "2027-01-04";

const angleRange = (domain: number, numbers: readonly number[]): string[] =>
  numbers.map((n) => `A-D${domain}-${String(n).padStart(2, "0")}`);

/** The registry measures kept for a forward test, and the 22 announcement measures of CXA-004. */
export const MASKED_MEASURE_IDS: readonly string[] = [
  ...angleRange(1, [1, 2, 6, 10, 11]), // threshold-ok: angle ids
  ...angleRange(2, [3, 4]), // threshold-ok: angle ids
  ...angleRange(4, [5, 7, 8]), // threshold-ok: angle ids
  ...angleRange(6, [3]), // threshold-ok: angle ids
  ...angleRange(8, [3]), // threshold-ok: angle ids
  ...angleRange(3, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), // threshold-ok: angle ids
  ...angleRange(4, [4]), // threshold-ok: angle ids
  ...angleRange(5, [10]), // threshold-ok: angle ids
  ...angleRange(6, [2, 6, 7, 8]), // threshold-ok: angle ids
  ...angleRange(8, [4, 6]), // threshold-ok: angle ids
  ...angleRange(9, [2, 3]), // threshold-ok: angle ids
  ...angleRange(10, [5, 6]), // threshold-ok: angle ids
];

/** The ids of `ids` that must not be scored on a window that ends on `lastD` (empty while there is no lock). */
export function maskedAfterLock(
  ids: readonly string[],
  lastD: string,
  lock: string | null = MASKED_MEASURES_LOCK_D,
): string[] {
  if (lock === null || lastD <= lock) return [];
  return ids.filter((id) => MASKED_MEASURE_IDS.includes(id));
}

/**
 * D-1902 `--all`: the announcement-reading angle the replay can answer. The replay's announcements are
 * unclassified (no category, polarity or price sensitivity), so only an angle that asks "was there
 * any announcement" reads them truthfully; every other announcement-input angle is left out.
 */
export const PRESENCE_EVENT_ANGLES: readonly string[] = ["A-D2-07"];

/**
 * D-1902 `--all`: every registry measure a probe could be (a score angle with a compute, not
 * exclusive, computable with live readers), minus the classified-event angles (see above), sorted.
 * Which of them a family may try is still `probeEligible` (not in its base, not retired).
 */
export function allProbeAngleIds(angles: readonly AngleDef[] = ANGLES): string[] {
  return angles
    .filter(
      (a) =>
        a.kind === "score" &&
        a.exclusive !== true &&
        a.compute !== undefined &&
        canActivate(a).ok &&
        (!a.inputs.includes("announcement") || PRESENCE_EVENT_ANGLES.includes(a.id)),
    )
    .map((a) => a.id)
    .sort(byText);
}

/** D-1902: the angles whose value reads announcements (their nights need announcement coverage). */
export function readsAnnouncements(id: string, angles: readonly AngleDef[] = ANGLES): boolean {
  return angles.find((a) => a.id === id)?.inputs.includes("announcement") === true;
}

export type HistoricProbe = {
  readonly family: string;
  readonly angleId: string;
  readonly evidence: BlockEvidence;
  readonly verdict: Verdict;
};

export type HistoricCheck = {
  readonly openedD: string;
  readonly d: string;
  /** Trading sessions from the opening night to `d`, inclusive. */
  readonly sessions: number;
  /** Every eligible (family, measure) pair, family then angle order. */
  readonly probes: readonly HistoricProbe[];
  /** At most one per family: the pass with the largest t (chooseChange). */
  readonly promotions: readonly { family: string; angleId: string }[];
};

/** The scorecard rows as the test reads them: per angle, one night per d with both horizons. */
export function evidenceByAngle(rows: readonly AngleDayRow[]): Map<string, EvidenceNight[]> {
  const per = new Map<
    string,
    Map<string, { ic1: number | null; ic20: number | null; regime: string; top20: number | null }>
  >();
  for (const r of rows) {
    const m = per.get(r.angleId) ?? new Map();
    const x = m.get(r.d) ?? { ic1: null, ic20: null, regime: r.regime, top20: null };
    if (r.horizon === 1) {
      x.ic1 = r.ic;
      x.regime = r.regime;
    } else {
      x.ic20 = r.ic;
      x.top20 = r.topExcessPpm;
    }
    m.set(r.d, x);
    per.set(r.angleId, m);
  }
  const out = new Map<string, EvidenceNight[]>();
  for (const [id, m] of per) {
    out.set(
      id,
      [...m].sort((a, b) => byText(a[0], b[0])).map(([d, x]) => ({ d, ...x })),
    );
  }
  return out;
}

/** D-1902: the money side of a measure: mean excess of its top and bottom tenth over the liquid universe, in bp. */
export type ExcessSummary = {
  readonly top1Bp: number | null;
  readonly top20Bp: number | null;
  readonly bottom20Bp: number | null;
  /** Share of nights whose top tenth beat the universe over 20 sessions. */
  readonly top20Hit: number | null;
};

/** PPM (fraction x 1e6) to basis points. */
const PPM_PER_BP = 100; // threshold-ok: 1 bp = 1e-4 = 100 ppm

export function excessByAngle(rows: readonly AngleDayRow[]): Map<string, ExcessSummary> {
  const acc = new Map<string, { t1: number[]; t20: number[]; b20: number[] }>();
  for (const r of rows) {
    const a = acc.get(r.angleId) ?? { t1: [], t20: [], b20: [] };
    if (r.horizon === 1 && r.topExcessPpm !== null) a.t1.push(r.topExcessPpm);
    if (r.horizon !== 1) {
      if (r.topExcessPpm !== null) a.t20.push(r.topExcessPpm);
      if (r.bottomExcessPpm !== null) a.b20.push(r.bottomExcessPpm);
    }
    acc.set(r.angleId, a);
  }
  const avg = (v: number[]): number | null =>
    v.length === 0 ? null : v.reduce((s, x) => s + x, 0) / v.length / PPM_PER_BP;
  const out = new Map<string, ExcessSummary>();
  for (const [id, a] of acc) {
    out.set(id, {
      top1Bp: avg(a.t1),
      top20Bp: avg(a.t20),
      bottom20Bp: avg(a.b20),
      top20Hit: a.t20.length === 0 ? null : a.t20.filter((x) => x > 0).length / a.t20.length,
    });
  }
  return out;
}

/**
 * The verdicts of the historic check (pure). `bases`: family → base angle ids in force. `charged`:
 * probe cells already in the ledger (they widen the BH family exactly as in baseWeekly).
 */
export function historicVerdicts(input: {
  readonly openedD: string;
  readonly d: string;
  readonly calendar: readonly CalendarRow[];
  readonly bases: ReadonlyMap<string, readonly string[]>;
  readonly status: (id: string) => AngleStatus;
  readonly nights: ReadonlyMap<string, readonly EvidenceNight[]>;
  readonly charged?: number;
  readonly q?: number;
  readonly angles?: readonly AngleDef[];
  /** The measures tried (default PROBE_ANGLE_IDS; `--all`: allProbeAngleIds). */
  readonly ids?: readonly string[];
  /** `family|angle` pairs already open as probes: their charge is in `charged` already. */
  readonly alreadyCharged?: ReadonlySet<string>;
}): HistoricCheck {
  const defOf = (id: string): AngleDef | undefined =>
    input.angles?.find((a) => a.id === id) ?? angleById(id);
  const sessions = sessionsBetween(input.openedD, input.d, input.calendar);
  const families = [...input.bases.keys()].sort(byText);
  const pairs: { family: string; angleId: string; evidence: BlockEvidence }[] = [];
  for (const family of families) {
    const base = input.bases.get(family)!;
    for (const id of input.ids ?? PROBE_ANGLE_IDS) {
      if (!probeEligible(defOf(id), base, input.status)) continue;
      pairs.push({
        family,
        angleId: id,
        evidence: blockEvidence(sessions, input.nights.get(id) ?? [], "up"),
      });
    }
  }
  const fresh = pairs.filter(
    (p) => !(input.alreadyCharged?.has(`${p.family}|${p.angleId}`) ?? false),
  );
  const familySize = (input.charged ?? 0) + fresh.length;
  const probes: HistoricProbe[] = [];
  const promotions: { family: string; angleId: string }[] = [];
  for (const family of families) {
    const mine = pairs.filter((p) => p.family === family);
    if (mine.length === 0) continue;
    const v = strictVerdicts(
      mine.map((p) => ({ angleId: p.angleId, evidence: p.evidence, charged: true })),
      familySize,
      input.q ?? BASE_Q,
    );
    mine.forEach((p, i) => probes.push({ ...p, verdict: v[i]! }));
    const change = chooseChange(
      mine.map((p, i) => ({ verdict: v[i]!, evidence: p.evidence })),
      [],
      input.bases.get(family)!.length,
    );
    if (change !== null && change.kind === "promote") {
      promotions.push({ family, angleId: change.angleId });
    }
  }
  return { openedD: input.openedD, d: input.d, sessions: sessions.length, probes, promotions };
}

/**
 * D-1903: the strict test for measures that cannot be probed yet (`needsData`, e.g. the sector map),
 * scored over the same window as evidence only. `familySize` must already count them (each shadow is
 * one more try in the BH family, so a shadow makes every other verdict stricter, never looser).
 * Never promotes, never writes.
 */
export function shadowVerdicts(input: {
  readonly openedD: string;
  readonly d: string;
  readonly calendar: readonly CalendarRow[];
  readonly nights: ReadonlyMap<string, readonly EvidenceNight[]>;
  readonly ids: readonly string[];
  readonly familySize: number;
  readonly q?: number;
}): { angleId: string; evidence: BlockEvidence; verdict: Verdict }[] {
  if (input.ids.length === 0) return [];
  const sessions = sessionsBetween(input.openedD, input.d, input.calendar);
  const ev = input.ids.map((id) => ({
    angleId: id,
    evidence: blockEvidence(sessions, input.nights.get(id) ?? [], "up"),
  }));
  const v = strictVerdicts(
    ev.map((e) => ({ ...e, charged: true })),
    input.familySize,
    input.q ?? BASE_Q,
  );
  return ev.map((e, i) => ({ ...e, verdict: v[i]! }));
}

/**
 * The bases the check tests against: the stored base versions, else what baseWeekly would write as
 * version 1 (each fixed rule's own angle list, else the global scored set). Read only.
 */
export async function basesFor(
  db: BatchExec,
  market: string,
  d: string,
  angles: readonly AngleDef[] = ANGLES,
): Promise<{
  bases: Map<string, readonly string[]>;
  status: (id: string) => AngleStatus;
  charged: number;
  /** D-1902: `family|angle` of every probe opened by `d`, open or closed (already charged). */
  openPairs: Set<string>;
}> {
  const passports = await latestPassports(db, market);
  const statusMap = new Map(passports.map((p) => [p.angleId, p.status] as const));
  const status = (id: string): AngleStatus => statusMap.get(id) ?? "candidate";
  const stored = latestBases(await baseVersions(db, market));
  const fixed = newestPerFamily(await latestMaps(db, market, d));
  const globalIds = scoredSet(angles, status).map((a) => a.id);
  const bases = new Map<string, readonly string[]>();
  for (const [family, m] of fixed as Map<string, MapRow>) {
    const cur = stored.get(family as CortexFamily);
    if (cur !== undefined) {
      bases.set(family, cur.angles);
      continue;
    }
    const own = (m.params as unknown as { angles?: unknown }).angles;
    bases.set(
      family,
      Array.isArray(own)
        ? (own as unknown[]).filter((x): x is string => typeof x === "string")
        : globalIds,
    );
  }
  const charged = (await chargedCells(db, market, PROBE_CELL_KIND)).length;
  // every pair ever opened (open or closed) is charged already
  const st = probeStates(await baseEvents(db, market, d));
  const openPairs = new Set([...st.open, ...st.closed].map((p) => `${p.family}|${p.angleId}`));
  return { bases, status, charged, openPairs };
}

export type ApplyResult = {
  readonly rowsInserted: number;
  readonly opened: readonly { family: string; angleId: string }[];
  readonly weekly: BaseWeeklyResult | null;
};

/**
 * The real run's writes (see the header): the probe rows, the probes opened on `openedD` (charged at
 * `nowMs`), then baseWeekly twice on `d` (one second and two seconds later, so the charges count).
 */
export async function applyHistoricCheck(
  db: BatchExec,
  o: {
    readonly market: string;
    readonly calendar: readonly CalendarRow[];
    readonly check: HistoricCheck;
    readonly rows: readonly AngleDayRow[];
    readonly nowMs: number;
  },
): Promise<ApplyResult> {
  const { market, calendar, check } = o;
  const iso = (ms: number): string => new Date(ms).toISOString();
  const rowsInserted = (await insertAngleDays(db, o.rows)).inserted;
  const { open, closed } = probeStates(await baseEvents(db, market, check.d));
  const taken = new Set(
    (await baseEvents(db, market, check.openedD))
      .filter((e) => e.d === check.openedD)
      .map((e) => e.seq),
  );
  let seq = PROBE_SEQ0;
  const opened: { family: string; angleId: string }[] = [];
  for (const p of check.probes) {
    if (open.some((x) => x.family === p.family && x.angleId === p.angleId)) continue;
    if (closed.some((x) => x.family === p.family && x.angleId === p.angleId)) continue;
    while (taken.has(seq)) seq += 1;
    taken.add(seq);
    await openProbe(db, {
      market,
      family: p.family as CortexFamily,
      angleId: p.angleId,
      d: check.openedD,
      now: iso(o.nowMs),
      seq,
      cause: null,
      words: `Started trying a candidate measure, scored back over the last ${check.sessions} sessions as of each evening (historic check, D-1902). It joins the base only if it passes the same strict test as a live probe.`,
      evidence: { historic: true, sessions: check.sessions, d: check.d },
    });
    opened.push({ family: p.family, angleId: p.angleId });
  }
  await baseWeekly(db, { market, d: check.d, calendar, now: iso(o.nowMs + 1_000) }); // threshold-ok: one second after the charges
  const weekly = await baseWeekly(db, { market, d: check.d, calendar, now: iso(o.nowMs + 2_000) }); // threshold-ok: one second later
  return { rowsInserted, opened, weekly };
}

// ---- D-1902 correction: a historic promotion that fails the stricter test ------------------------

export type Correction = {
  readonly family: string;
  readonly angleId: string;
  readonly verdict: Verdict;
  readonly evidence: BlockEvidence;
};

/**
 * The base measures a historic check promoted (the family's newest base version added them) that
 * fail the strict test, money check included, on the same historic nights (pure).
 */
export function historicCorrections(input: {
  readonly openedD: string;
  readonly d: string;
  readonly calendar: readonly CalendarRow[];
  /** family -> the newest base version's added measures (what a promotion put in). */
  readonly promoted: ReadonlyMap<string, readonly string[]>;
  readonly nights: ReadonlyMap<string, readonly EvidenceNight[]>;
  readonly familySize: number;
  readonly q?: number;
}): Correction[] {
  const sessions = sessionsBetween(input.openedD, input.d, input.calendar);
  const out: Correction[] = [];
  for (const [family, added] of [...input.promoted].sort((a, b) => byText(a[0], b[0]))) {
    const items = added.map((angleId) => ({
      angleId,
      evidence: blockEvidence(sessions, input.nights.get(angleId) ?? [], "up"),
      charged: true,
    }));
    const v = strictVerdicts(items, input.familySize, input.q ?? BASE_Q);
    items.forEach((x, i) => {
      if (!v[i]!.pass)
        out.push({ family, angleId: x.angleId, verdict: v[i]!, evidence: x.evidence });
    });
  }
  return out;
}

/** family -> the measures its newest base version added by a promotion (read only). */
export async function promotedMeasures(
  db: BatchExec,
  market: string,
): Promise<Map<string, readonly string[]>> {
  const out = new Map<string, readonly string[]>();
  for (const [family, v] of latestBases(await baseVersions(db, market))) {
    if (v.reason === "promote" && v.added.length > 0) out.set(family, v.added);
  }
  return out;
}

/** Seq offsets inside the base range (BASE_SEQ0 + 0..49): corrections use the upper half. */
const SEQ_CORRECTION = 25; // threshold-ok: upper half of the reserved base range
const SEQ_RANGE = 50; // threshold-ok: width of the reserved base range (baseStage SEQ_SPAN)

/**
 * Writes each correction (real run only): the base goes back to the version before the promotion,
 * the previous version's measures scored by the previous version's map row re-inserted as the newest
 * row (append-only table: same rule version, a new fitted_at), so the family scores exactly as it did
 * before. A new base version (reason "retire"), the trial cells charged and settled, and one
 * base_change event that says why. The learner follows the newest map row at its next weekly run.
 */
export async function applyCorrections(
  db: BatchExec,
  o: {
    readonly market: string;
    readonly d: string;
    readonly calendar: readonly CalendarRow[];
    readonly now: string;
    readonly corrections: readonly Correction[];
  },
): Promise<{ family: string; angleId: string; version: number }[]> {
  const done: { family: string; angleId: string; version: number }[] = [];
  const versions = await baseVersions(db, o.market);
  const latest = latestBases(versions);
  const events = await baseEvents(db, o.market, o.d);
  let seq = BASE_SEQ0 + SEQ_CORRECTION;
  for (const e of events) {
    if (e.d === o.d && e.seq >= seq && e.seq < BASE_SEQ0 + SEQ_RANGE) seq = e.seq + 1;
  }
  for (const c of o.corrections) {
    const family = c.family as CortexFamily;
    const cur = latest.get(family);
    if (cur === undefined || cur.reason !== "promote" || !cur.added.includes(c.angleId)) continue;
    const prev = versions.find((v) => v.family === family && v.version === cur.version - 1);
    if (prev === undefined) continue;
    const prevMap = (
      await db.execute({
        sql: `SELECT * FROM cortex_map WHERE market = ? AND family = ? AND rule_version = ?
              ORDER BY fitted_at DESC LIMIT 1`,
        args: [o.market, family, prev.ruleVersion],
      })
    ).rows[0] as Record<string, unknown> | undefined;
    if (prevMap === undefined) continue;
    const version = cur.version + 1;
    const sinceD = nextTradingDay(o.d, o.calendar);
    const evidence = {
      test: "historic_correction",
      restores: prev.version,
      failed: c.verdict.failed,
      adjustedP: c.verdict.adjustedP,
      t: c.evidence.t,
      top20Mean: c.evidence.top20Mean,
      top20Hit: c.evidence.top20Hit,
    };
    const v: BaseVersionRow = {
      market: o.market,
      family,
      version,
      sinceD,
      reason: "retire",
      ruleVersion: prev.ruleVersion,
      angles: [...prev.angles],
      added: [],
      removed: [c.angleId],
      evidence,
      createdAt: o.now,
    };
    await insertBaseVersion(db, v);
    await insertMap(db, {
      market: String(prevMap.market),
      family: String(prevMap.family) as MapRow["family"],
      ruleVersion: String(prevMap.rule_version),
      fittedAt: o.now,
      params: JSON.parse(String(prevMap.params_json)) as MapRow["params"],
      activeSetHash: String(prevMap.active_set_hash),
      nEff: Number(prevMap.n_eff),
      pool: String(prevMap.pool),
      fitSplit: "base_correction",
    });
    await chargeTrial(db, {
      market: o.market,
      family,
      angleId: null,
      kind: BASE_CELL_KIND,
      cellId: baseCellId(o.market, family, version),
      spec: { test: "base_retirement", version, blocks: BLOCK_SESSIONS, q: BASE_Q },
      at: o.now,
      d: o.d,
      ruleVersion: `cortex:${family}.base`,
      variant: `base:v${version}`,
    });
    await settleTrial(db, baseCellId(o.market, family, cur.version), o.now, {
      next: version,
      change: "retire",
      angleId: c.angleId,
      correction: true,
    });
    const n = prev.angles.length;
    const words = `Measure taken back out of the base of ${familyWords(family)}: ${measureName(c.angleId)}. A stricter check found that its top-ranked shares did worse than the average share over four weeks, so it ranks without paying; the base is back to what it was before (${n} ${n === 1 ? "measure" : "measures"}) from ${sinceD}.`;
    await logEvent(db, {
      market: o.market,
      d: o.d,
      seq: seq++,
      kind: "base_change",
      family,
      angleId: c.angleId,
      generation: version,
      evidence: { reason: "retire", correction: true, version, from: cur.version, ...evidence },
      words,
      createdAt: o.now,
    });
    done.push({ family, angleId: c.angleId, version });
  }
  return done;
}
