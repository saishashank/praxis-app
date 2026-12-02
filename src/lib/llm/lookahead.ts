// LLM look-ahead guard (D-1870). A model that scores PAST news or past market situations may simply remember what
// happened (training-data leakage); masking names and dates does not fix that. Only evidence dated AFTER the model's
// training cut-off counts. Evidence dated on or before the LAST DAY of the cut-off month does not count, and a model with no
// recorded cut-off cannot be cleared, so its evidence does not count either. The cut-off is the roster's cut-off of the
// model id that made the call (roster.ts, LLM-075), read now: a roster refresh that moves a cut-off later takes old evidence
// out again. Pure: no clock, no I/O, no model call. Live calls on tonight's news are after every cut-off; the guard is for the
// scorecards that judge those calls later and for every replay, back-test and trial window.
import { cutoffLastDay, ROSTER } from "./roster";

export type EvidenceReason = "after_cutoff" | "on_or_before_cutoff" | "no_cutoff" | "not_in_roster";

export type EvidenceCount = {
  counts: boolean;
  reason: EvidenceReason;
  /** The roster cut-off, YYYY-MM; null when none is recorded or the model is not in the roster. */
  cutoff: string | null;
};

const DAY_RE = new RegExp("^\\d{4}-\\d{2}-\\d{2}$");

/**
 * The roster cut-off of a model. `provider` null (a stored row that names only the model id) matches every roster entry of
 * that id (any status: the calls of a retired model are still judged); when they disagree the LATEST cut-off stands and a
 * missing one on any entry means no cut-off (the conservative reading).
 */
export function rosterCutoff(
  provider: string | null,
  modelId: string,
): { found: boolean; cutoff: string | null } {
  const hits = ROSTER.filter(
    (e) => e.modelId === modelId && (provider === null || e.provider === provider),
  );
  if (hits.length === 0) return { found: false, cutoff: null };
  if (hits.some((h) => h.knowledgeCutoff === null)) return { found: true, cutoff: null };
  const latest = hits.reduce((m, h) => (h.knowledgeCutoff! > m ? h.knowledgeCutoff! : m), "");
  return { found: true, cutoff: latest };
}

/** Does evidence dated `evidenceD` count for this model? (D-1870) */
export function evidenceCounts(o: {
  provider?: string | null;
  modelId: string;
  evidenceD: string;
}): EvidenceCount {
  if (!DAY_RE.test(o.evidenceD))
    throw new Error(`evidence date must be YYYY-MM-DD: ${o.evidenceD}`);
  const c = rosterCutoff(o.provider ?? null, o.modelId);
  if (!c.found) return { counts: false, reason: "not_in_roster", cutoff: null };
  if (c.cutoff === null) return { counts: false, reason: "no_cutoff", cutoff: null };
  return o.evidenceD > cutoffLastDay(c.cutoff)
    ? { counts: true, reason: "after_cutoff", cutoff: c.cutoff }
    : { counts: false, reason: "on_or_before_cutoff", cutoff: c.cutoff };
}

export type EvidenceKey = {
  provider?: string | null;
  /** The model that made the call; null (none recorded) cannot be cleared. */
  modelId: string | null;
  /** The date of the evidence the model saw. */
  evidenceD: string;
};

/** What was kept and dropped for one model: the figures a result records next to its verdict. */
export type CountedModel = {
  modelId: string;
  cutoff: string | null;
  reason: EvidenceReason;
  kept: number;
  dropped: number;
};

export type Filtered<T> = { kept: T[]; dropped: T[]; models: CountedModel[] };

/** Splits rows into those that count and those that do not, and summarises per model (name order). */
export function filterCountedEvidence<T>(
  rows: readonly T[],
  get: (row: T) => EvidenceKey,
): Filtered<T> {
  const kept: T[] = [];
  const dropped: T[] = [];
  const by = new Map<string, CountedModel>();
  for (const row of rows) {
    const k = get(row);
    const name = k.modelId ?? "none";
    const r: EvidenceCount =
      k.modelId === null
        ? { counts: false, reason: "not_in_roster", cutoff: null }
        : evidenceCounts({
            provider: k.provider ?? null,
            modelId: k.modelId,
            evidenceD: k.evidenceD,
          });
    let m = by.get(name);
    if (m === undefined) {
      m = { modelId: name, cutoff: r.cutoff, reason: r.reason, kept: 0, dropped: 0 };
      by.set(name, m);
    }
    if (r.counts) {
      kept.push(row);
      m.kept += 1;
      m.reason = "after_cutoff";
    } else {
      dropped.push(row);
      m.dropped += 1;
      if (m.kept === 0) m.reason = r.reason;
    }
  }
  const models = [...by.values()].sort((a, b) =>
    a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0,
  );
  return { kept, dropped, models };
}

/** The compact form stored in a result's JSON (model id and cut-off with the counts). */
export function modelsForStore(
  models: readonly CountedModel[],
  max = 8, // threshold-ok: bound of the stored model list
): Record<string, unknown>[] {
  return models.slice(0, max).map((m) => ({
    model: m.modelId.slice(0, 64), // threshold-ok: model name cut
    cutoff: m.cutoff,
    kept: m.kept,
    dropped: m.dropped,
  }));
}
