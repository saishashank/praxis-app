// D-1872: the announcement-tone feature (pure), version TONE.v1. A deterministic, transparent score from the TITLE of an
// ASX announcement. No LLM, no social data, no clock, no I/O. It is built ON TOP of the existing rule-based classifier
// (`classifyAnnouncement`, events-v2): a fixed-polarity category (guidance up, contract win, takeover target = +1;
// guidance down, capital raising, halt, exchange query = -1) counts as one vote, and a fixed lexicon adds more votes.
// Routine items (appendices, director's interest, cleansing notices, quarterly reports, substantial-holder and
// director-trade categories, record dates) score 0 whatever else the title says. Negations are NOT attempted
// ("no impairment" still counts as negative): the lexicon is a blunt, auditable instrument, never tuned on returns.
import { classifyAnnouncement } from "@/lib/agents/events";
import type { EventCategory } from "@/lib/agents/schema";

export const TONE_VERSION = "TONE.v1";
export const TONE_CLIP = 3; // threshold-ok: D-1872 a company's session tone is clipped to [-3, 3]
export const TONE_MIN_POSITIVE = 3; // threshold-ok: D-1872 a session counts in the trial with at least 3 positive-tone codes

/** Positive title patterns (case-insensitive, whole word or phrase). Each distinct entry that matches is one vote. */
export const POSITIVE_LEXICON: readonly string[] = [
  "upgrad(?:e|es|ed|ing)",
  "record (?:revenue|profit|earnings|sales|production|quarter|result|results|cash|high|highs|growth)",
  "contract awards?",
  "(?:awarded|wins?|secures?|secured) (?:a )?(?:contract|tender|order)s?",
  "increase[sd]? in guidance",
  "guidance increase[sd]?",
  "raises? guidance",
  "high[- ]grade",
  "binding (?:agreement|offer|term sheet)",
  "offtake",
  "strong (?:results?|growth|demand)",
  "exceeds? (?:guidance|expectations)",
  "significant (?:discovery|intersections?|drilling results)",
  "commences? production",
  "first (?:gold|production|revenue|sales)",
];

/** Negative title patterns. */
export const NEGATIVE_LEXICON: readonly string[] = [
  "downgrad(?:e|es|ed|ing)",
  "impairments?",
  "(?:net )?loss(?:es)?",
  "withdraw(?:s|n|al)? (?:of )?(?:earnings )?guidance",
  "guidance (?:withdrawn|withdrawal)",
  "capital raising",
  "placement",
  "entitlement offer",
  "rights issue",
  "share purchase plan",
  "suspension",
  "suspended",
  "breach(?:es)?",
  "terminat(?:ion|ed|es|ing)",
  "delay(?:s|ed)?",
  "going concern",
  "administration",
  "receivership",
  "default(?:s|ed)?",
  "profit warning",
  "write[- ]?downs?",
  "cease[sd]? operations",
  "investigation",
  "class action",
];

/** Routine titles: tone 0 whatever else the title says. */
export const ROUTINE_LEXICON: readonly string[] = [
  "appendix\\s*\\d+[a-z]?",
  "change of directors?'? interest",
  "(?:initial|final) directors?'? interest notice",
  "cleansing notice",
  "quarterly (?:activities|cash ?flow) (?:report|statement)",
  "quarterly cash ?flow report",
  "record date",
  "notification regarding unquoted securities",
  "application for quotation of securities",
  "notice of annual general meeting",
  "proxy form",
];

/** Categories of the existing classifier with a fixed polarity, one vote each. */
const CATEGORY_VOTE: Partial<Record<EventCategory, 1 | -1>> = {
  guidance_up: 1,
  contract_win: 1,
  takeover_target: 1,
  guidance_down: -1,
  capital_raising: -1,
  halt_suspension: -1,
  exchange_query: -1,
};
/** Categories that are routine flow, not news: tone 0. */
const ROUTINE_CATEGORIES: ReadonlySet<EventCategory> = new Set<EventCategory>([
  "director_trade",
  "substantial_holder",
]);

const compile = (xs: readonly string[]): RegExp[] =>
  xs.map((x) => new RegExp(`\\b(?:${x})\\b`, "i"));
const POS = compile(POSITIVE_LEXICON);
const NEG = compile(NEGATIVE_LEXICON);
const ROUTINE = compile(ROUTINE_LEXICON);

export type ToneAnnouncement = {
  readonly code: string;
  /** ISO-8601 UTC text, as stored. */
  readonly publishedAt: string;
  readonly priceSensitive: boolean;
  readonly type: string | null;
  readonly title: string;
};

/** Tone of one title in {-1, 0, +1}: the sign of (positive votes - negative votes). */
export function titleTone(title: string, type: string | null = null): -1 | 0 | 1 {
  if (ROUTINE.some((re) => re.test(title))) return 0;
  const cls = classifyAnnouncement(type, title);
  if (ROUTINE_CATEGORIES.has(cls.category)) return 0;
  let score = CATEGORY_VOTE[cls.category] ?? 0;
  for (const re of POS) if (re.test(title)) score += 1;
  for (const re of NEG) if (re.test(title)) score -= 1;
  return score > 0 ? 1 : score < 0 ? -1 : 0;
}

/**
 * Company tone for the session whose cut-off is `cutoff`: the sum of the title tones of its PRICE-SENSITIVE
 * announcements published strictly after `prevCutoff` and at or before `cutoff` (the known-at bound), clipped to
 * [-3, 3]. Only codes in `active` (when given) are returned; zero tones are omitted.
 */
export function companyTones(inp: {
  readonly announcements: readonly ToneAnnouncement[];
  readonly prevCutoff: string;
  readonly cutoff: string;
  readonly active?: ReadonlySet<string>;
}): Map<string, number> {
  const sums = new Map<string, number>();
  for (const a of inp.announcements) {
    if (!a.priceSensitive) continue;
    if (!(a.publishedAt > inp.prevCutoff) || a.publishedAt > inp.cutoff) continue;
    if (inp.active !== undefined && !inp.active.has(a.code)) continue;
    sums.set(a.code, (sums.get(a.code) ?? 0) + titleTone(a.title, a.type));
  }
  const out = new Map<string, number>();
  for (const [code, s] of sums) {
    const c = Math.max(-TONE_CLIP, Math.min(TONE_CLIP, s));
    if (c !== 0) out.set(code, c);
  }
  return out;
}
