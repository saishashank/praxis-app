// D-1890: the capital-raising flag on picks (SHADOW ONLY: nothing is vetoed). ASX share purchase plan studies find a
// deeper discount and a bigger issue give worse returns (2025 raisings averaged an 11.6 % discount). A pick whose
// company announced a capital raising in the last 5 sessions is flagged with the kind of raising. Pure; used by
// ./raiseFlagNight.ts. The classifier is the event rule list (../agents/events.ts, category capital_raising) plus
// title patterns for the kinds below.
import { classifyAnnouncement } from "@/lib/agents/events";

export const RAISE_FLAG_JOB = "raise-flag";
export const RAISE_SESSIONS = 5; // threshold-ok: D-1890 sessions back in which a raising announcement flags a pick
export const RAISE_MAX_ROWS = 600; // threshold-ok: D-1890 announcement rows the one night read may return
export const RAISE_CHUNK = 200; // threshold-ok: D-1890 company codes per IN list

export type RaiseKind =
  "placement" | "spp" | "entitlement" | "rights" | "convertible" | "capital_raising";

const KINDS: readonly { kind: RaiseKind; re: RegExp }[] = [
  { kind: "placement", re: /\bplacement\b/i },
  { kind: "spp", re: /\b(spp|share purchase plan)\b/i },
  { kind: "entitlement", re: /\bentitlement offer\b/i },
  { kind: "rights", re: /\brights issue\b/i },
  { kind: "convertible", re: /\bconvertible (note|bond)s?\b/i },
];

/** The kind of capital raising an announcement is, or null when it is none. */
export function raiseKind(type: string | null, title: string): RaiseKind | null {
  for (const k of KINDS) if (k.re.test(title)) return k.kind;
  return classifyAnnouncement(type, title).category === "capital_raising"
    ? "capital_raising"
    : null;
}

export type RaiseHit = {
  readonly code: string;
  readonly kind: RaiseKind;
  readonly publishedAt: string;
};

/** One flag per company: its most recent raising (rows newest first or any order). */
export function flagRaises(
  rows: readonly { code: string; type: string | null; title: string; publishedAt: string }[],
): RaiseHit[] {
  const best = new Map<string, RaiseHit>();
  for (const r of rows) {
    const kind = raiseKind(r.type, r.title);
    if (kind === null) continue;
    const cur = best.get(r.code);
    if (cur === undefined || r.publishedAt > cur.publishedAt) {
      best.set(r.code, { code: r.code, kind, publishedAt: r.publishedAt });
    }
  }
  return [...best.values()].sort((a, b) => a.code.localeCompare(b.code));
}
