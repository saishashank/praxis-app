// D-1869: the pre-open SHADOW selector (pure). For session S and its previous session D, the candidates are the
// U1/U2 active, not halted companies of D's universe snapshot with at least one PRICE-SENSITIVE announcement
// published AFTER the decision cut-off of D and AT OR BEFORE the pre-open bound of S (09:55, the bound the
// re-check and the replay use). Halt, suspension and exchange-query items are not tradeable news and do not count.
// Rank: price-sensitive items (most first), earliest publication, code. At most 20 per session. No clock, no I/O.
import { classifyAnnouncement } from "@/lib/agents/events";

export const PREOPEN_SHADOW_VERSION = "PO.v1";
export const PREOPEN_SHADOW_REASON = "ps_after_cutoff";
export const PREOPEN_SHADOW_MAX = 20; // threshold-ok: D-1869 candidates kept per session

export type ShadowUniverseRow = { readonly code: string; readonly tier: string };
export type ShadowAnnouncement = {
  readonly id: number;
  readonly code: string;
  /** ISO-8601 UTC text, as stored. */
  readonly publishedAt: string;
  readonly priceSensitive: boolean;
  readonly type: string | null;
  readonly title: string;
};
export type ShadowCandidate = {
  readonly code: string;
  readonly tier: string;
  readonly annIds: readonly number[];
  readonly reason: typeof PREOPEN_SHADOW_REASON;
};

const NOT_NEWS = new Set(["halt_suspension", "exchange_query"]);

export function selectShadowCandidates(inp: {
  readonly universe: readonly ShadowUniverseRow[];
  readonly announcements: readonly ShadowAnnouncement[];
  /** cut-off(D), ISO UTC: an item must be published strictly after it. */
  readonly cutoff: string;
  /** 09:55 of S, ISO UTC: an item must be published at or before it. */
  readonly asOf: string;
}): ShadowCandidate[] {
  const tierOf = new Map<string, string>();
  for (const u of inp.universe) if (u.tier === "U1" || u.tier === "U2") tierOf.set(u.code, u.tier);
  const by = new Map<string, ShadowAnnouncement[]>();
  for (const a of inp.announcements) {
    if (!a.priceSensitive || !tierOf.has(a.code)) continue;
    if (!(a.publishedAt > inp.cutoff) || a.publishedAt > inp.asOf) continue;
    if (NOT_NEWS.has(classifyAnnouncement(a.type, a.title).category)) continue;
    const list = by.get(a.code) ?? [];
    list.push(a);
    by.set(a.code, list);
  }
  const rows = [...by.entries()].map(([code, list]) => ({
    code,
    n: list.length,
    first: list.reduce((m, a) => (a.publishedAt < m ? a.publishedAt : m), list[0]!.publishedAt),
    ids: list.map((a) => a.id).sort((x, y) => x - y),
  }));
  rows.sort(
    (a, b) =>
      b.n - a.n ||
      (a.first < b.first ? -1 : a.first > b.first ? 1 : 0) ||
      (a.code < b.code ? -1 : 1),
  );
  return rows.slice(0, PREOPEN_SHADOW_MAX).map((r) => ({
    code: r.code,
    tier: tierOf.get(r.code)!,
    annIds: r.ids,
    reason: PREOPEN_SHADOW_REASON,
  }));
}
