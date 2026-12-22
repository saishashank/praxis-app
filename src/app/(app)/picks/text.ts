// Plain-words helpers of the Picks pages (UXN-040..045, ARN-095). Pure: no database, no clock.
// Every figure comes from a stored, published value; nothing here computes a price or a probability.
import { PROFIT_NOT_PROVEN } from "@/lib/proof/evidence";
import type { PickRowView, Scoreboard, TrackRow } from "@/lib/ui/loaders/picks";
import { formatDay, formatPpm } from "@/lib/view/format";

export const HONESTY_BASE = "Personal use only · Not financial advice";
export const HONESTY_NOT_PROVEN = "Model not proven yet";
export const STOP_GAP_HOVER =
  "Prices can gap past a stop-loss (open far below it), so the loss can be bigger than shown.";
export const SELECTION_LINE = "Picks are chosen by strength of evidence, then signal score.";
export const PRICE_ONLY_LABEL = "Price only — dividends not included.";
export const NOT_REAL_ORDERS = "Simulated tracking only. Nothing here places an order.";

/**
 * UXN-045: the last part is shown only until the live record beats the luck check. D-1914 (`ledgerWording`): the
 * loader then passes `beatsLuck` as "the profit ledger holds a Proven entry", and the line is "Profit: not proven."
 */
export const honestyLine = (beatsLuck: boolean, ledgerWording = false): string =>
  beatsLuck
    ? HONESTY_BASE
    : `${HONESTY_BASE} · ${ledgerWording ? PROFIT_NOT_PROVEN : HONESTY_NOT_PROVEN}`;

export const profileLabel = (name: string): string =>
  name.length === 0 ? name : name.charAt(0).toUpperCase() + name.slice(1).replace(/_/g, " ");

/**
 * D-1002: each risk profile has its own accent, from the existing palette tokens (so contrast holds
 * in every theme): Aggressive = hot pink, Balanced = amber, Conservative = green. Other names use grey.
 */
export const PROFILE_HUES: Readonly<Record<string, string>> = {
  aggressive: "tier-p0",
  balanced: "tier-p1",
  conservative: "status-allowed",
};
export const profileHue = (name: string): string => PROFILE_HUES[name] ?? "outcome-flat";

type ProfileRules = { tiers: string[]; maxPct: number; riskPct: number };

/** pick_profiles (config) -> one validated entry, or null when the shape is not as expected. */
export function profileRules(cfg: unknown, name: string): ProfileRules | null {
  if (typeof cfg !== "object" || cfg === null) return null;
  const p = (cfg as Record<string, unknown>)[name];
  if (typeof p !== "object" || p === null) return null;
  const o = p as Record<string, unknown>;
  const tiers = Array.isArray(o.tiers)
    ? o.tiers.filter((t): t is string => typeof t === "string")
    : [];
  if (typeof o.max_pct_per_pick !== "number" || typeof o.risk_pct_per_pick !== "number")
    return null;
  return { tiers, maxPct: o.max_pct_per_pick, riskPct: o.risk_pct_per_pick };
}

const TIER_WORDS: Record<string, string> = { U1: "large", U2: "mid-size", U3: "small" };

/** D-1000: what each risk band holds, in plain words (a stock sits in one band only). */
const BAND_WORDS: Record<string, string> = {
  aggressive:
    "The most volatile and the smaller companies, chosen for the biggest possible gain, and the most risk. No stock here is in the other two lists.",
  balanced:
    "Middle-of-the-road companies, chosen for the best typical return for the risk taken. No stock here is in the other two lists.",
  conservative:
    "The calmest large companies, chosen where similar past trades lost the least, for the lowest risk. No stock here is in the other two lists.",
};

/** The one-sentence rule of a profile (UXN-040 hover), from the stored caps. */
export function profileSentence(rules: ProfileRules | null, name?: string): string {
  if (rules === null) return "Rules for this profile are not available.";
  const band = name === undefined ? undefined : BAND_WORDS[name];
  if (band !== undefined) {
    return `${band} No more than ${rules.maxPct}% of the portfolio goes into one company, and you would lose at most about ${rules.riskPct}% of the portfolio if a pick hits its stop-loss.`;
  }
  // D-200: "large and mid-size companies", not "largest, mid-size companies"
  const words = rules.tiers.map((t) => TIER_WORDS[t] ?? t);
  const sizes =
    words.length > 1
      ? `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`
      : words.join("");
  return `Picks from ${sizes} companies. No more than ${rules.maxPct}% of the portfolio goes into one company, and you would lose at most about ${rules.riskPct}% of the portfolio if a pick hits its stop-loss.`;
}

/** At most `max` picks per family, in the loader's order (rank). */
export function capPerFamily<T extends { family: string }>(picks: readonly T[], max: number): T[] {
  const seen = new Map<string, number>();
  const out: T[] = [];
  for (const p of picks) {
    const n = seen.get(p.family) ?? 0;
    if (n >= max) continue;
    seen.set(p.family, n + 1);
    out.push(p);
  }
  return out;
}

export const SESSIONS_PER_WEEK = 5; // threshold-ok: trading days in a week

/** "about 3 weeks" from a count of sessions. */
export function timeFrameText(sessions: number | null): string | null {
  if (sessions === null) return null;
  if (sessions < SESSIONS_PER_WEEK)
    return sessions === 1 ? "about 1 day" : `about ${sessions} days`;
  const weeks = Math.round(sessions / SESSIONS_PER_WEEK);
  return weeks === 1 ? "about 1 week" : `about ${weeks} weeks`;
}

export const pct = (ppm: number | null, sign: "always" | "minus" = "always"): string =>
  formatPpm(ppm, { digits: 0, sign });

const EXIT_WORDS: Record<string, string> = {
  stop: "stop-loss hit",
  gap: "price gapped past the stop-loss",
  aim: "aim reached",
  time_frame: "time frame ended",
};
export const exitWords = (r: string | null): string | null =>
  r === null ? null : (EXIT_WORDS[r] ?? r);

export const POSITION_WORDS = {
  inside: "inside the expected range",
  below: "below the expected range",
  above: "above the expected range",
} as const;

/** D-187: why a nightly check withdrew a waiting pick, in plain words. */
export const WITHDRAWN_WORDS: Record<string, string> = {
  data: "a data problem or a trading halt",
  below_stop: "the price fell to the stop-loss",
  aim_reached: "the price reached the aim before it could be bought",
  negative_news: "negative company news",
  regime: "the market turned against this strategy",
  evidence: "the strategy's track record failed",
  edge_eroded: "the price moved up and too little gain was left for the risk",
  horizon: "it waited longer than similar trades usually last",
};

export function stateText(
  o: PickRowView["outcome"] | { state: string; withdrawnReason?: string | null } | null,
): string {
  switch (o?.state) {
    case "waiting":
      return "Waiting to buy";
    case "bought":
      return "Bought";
    case "missed": {
      const r = o && "withdrawnReason" in o ? (o.withdrawnReason ?? null) : null;
      return r === null ? "Withdrawn" : `Withdrawn — ${WITHDRAWN_WORDS[r] ?? r}`;
    }
    case "closed":
      return "Closed";
    default:
      return "Not tracked yet";
  }
}

export const trackStateText = (r: TrackRow): string => stateText(r);

/** D-1896: a waiting pick of a stock My portfolio already holds ("Already held since Thu 3 Dec"). */
export const heldText = (since: string | null): string =>
  since === null ? "Already held" : `Already held since ${formatDay(since)}`;

/** UXN-311: the one badge table lives in src/lib/ui/familyBadge.ts (D-393). */
export { FAMILY_BADGE as FAMILY_BADGES } from "@/lib/ui/familyBadge";

/** UXR-007: one sentence on what will appear and when. */
export const EMPTY_PICKS_SENTENCE =
  "Picks for this profile appear here after the evening run at about 18:10 on trading days, once it finds enough evidence.";
export const EMPTY_TRACK_SENTENCE =
  "Picks appear here after they are published and followed on paper.";

// ---- M17 WP8 wording (UXN-301..311, NFR-041). Plain words; never "real-time"; every intraday figure is delayed. ----

export const TONIGHT_TITLE = "Tonight's picks";
export const INTRADAY_TITLE = "Intraday watch";
export const INTRADAY_EXPLAINER =
  "Stocks with good news today that are up but still early in their rise. Found during the day from delayed prices, not rated, not checked against past results.";
export const AVOID_TITLE = "Avoid / watch";
export const AVOID_EXPLAINER =
  "Bad news and a falling price. These are not buy ideas and are not counted as results: they are listed so you can see what not to chase.";
export const INTRADAY_UNRATED = "Unrated - no history yet";
export const INTRADAY_UNVALIDATED =
  "Unvalidated: this stream has not been tested against past results.";
export const INTRADAY_NO_LEVELS =
  "Not rated or tested, so no buy limit or stop-loss is suggested for this stock.";
export const HISTORY_PURPOSE = "History: every pick and what happened to the trade.";
export const TRACK_PURPOSE =
  "Track record: how good the picks are overall, against their ranges and the market.";
export const NO_HISTORY = "Not enough history yet";

/** NFR-041: the delay statement in help text. */
export const delayStatement = (delayMin: number): string =>
  `Prices here are delayed: up to about ${delayMin} minutes after the trade, plus the time between refreshes. Each one shows the time of its quote.`;
export const ALERT_DELAY_HELP =
  "Alert prices come from a delayed feed: up to about 20 minutes after the trade, plus the time between refreshes. A hit means the delayed price reached your buy limit; the time shown is the quote time.";

export const ALERT_SETTING_WORDS = {
  pickAlerts: "Buy-price alerts",
  cleared: "E-mail when a pick's alert is cleared",
  candidates: "E-mail for new intraday candidates",
  stopHit: "E-mail me when a pick I was alerted on trades under its stop (delayed)",
  preopen: "Pre-open e-mail on trading days (about 08:00 Melbourne)",
  cap: "Most alert e-mails a day",
  quiet:
    "Alerts that arrive in this window are held and sent as one digest afterwards. Urgent alerts are never held; those always arrive.",
} as const;

export const CLEAR_WORDS: Record<string, string> = {
  left_list: "Left the list",
  below_stop: "Price fell below the stop-loss",
  above_chase_cap: "Price moved too far above the buy limit",
  halted: "Trading halted",
  expired: "Expired",
  muted: "Muted by you",
  filled: "Bought in the practice portfolio",
};

export const MAIL_WORDS: Record<string, string> = {
  sent: "E-mail sent",
  batched: "Sent with others",
  suppressed: "E-mail held back (daily limit)",
  held: "Held until quiet hours end",
  off: "E-mail off",
  none: "No e-mail",
};

export const SORT_WORDS = {
  chance: "Sorted by chance of a net gain",
  expected_gain: "Sorted by typical past result",
  toChance: "Sort by chance",
  toGain: "Sort by expected gain",
} as const;

// ARN-103/104, UXN-288, D-490/D-491: picks against the market.
/** Percentage points with one decimal and a sign, from ppm (1 pp = 10 000 ppm). */
export function ppText(ppm: number | null): string {
  if (ppm === null) return "not measured";
  const tenths = Math.round((Math.abs(ppm) / 10_000) * 10) / 10; // threshold-ok: ppm to pp
  return `${ppm < 0 ? "-" : "+"}${tenths.toFixed(1)} pp`;
}
export const VS_MARKET_CAPTION = "Past paper picks, not a forecast.";
export const VS_MARKET_INSUFFICIENT = "insufficient history";
export const VS_MARKET_HELP =
  "Market = S&P/ASX 200. The index has closes only, so each window runs from the close before the pick was bought to the close of the day it was sold. Vs market = the pick's result after costs minus the market's.";
// D-1873: the scoreboard of the track record, in plain words.
export const UNPROVEN_TAG = "Unproven";
export const UNPROVEN_TAG_HELP = "Unproven: no past similar trades yet";
export const SCOREBOARD_TITLE = "Scoreboard";
export function scoreboardIntro(s: Scoreboard, since: string | null, masked: boolean): string {
  const start = since === null ? "the first one" : masked ? since : formatDay(since);
  const bench =
    s.basis === "total_return"
      ? "compared with the ASX 200 with dividends"
      : "compared with the ASX 200 (price only: dividends not included)";
  return s.comparedN === 0
    ? `Every pick since ${start}, losses included.`
    : `Every pick since ${start}, losses included, ${bench}.`;
}
export function scoreboardCounts(s: Scoreboard): string {
  const parts = [
    `${s.won} won`,
    `${s.lost} lost`,
    ...(s.even > 0 ? [`${s.even} even`] : []),
    `${s.open} still open`,
    ...(s.withdrawn > 0 ? [`${s.withdrawn} withdrawn before buying (not a win or a loss)`] : []),
  ];
  return `${s.total} ${s.total === 1 ? "pick" : "picks"}: ${parts.join(", ")}.`;
}
export function scoreboardVsLine(s: Scoreboard): string {
  if (s.comparedN === 0 || s.avgPickPpm === null || s.avgMarketPpm === null) {
    return "No closed pick has a market comparison yet.";
  }
  return `Closed picks: average ${nowPct(s.avgPickPpm)} after costs against ${nowPct(s.avgMarketPpm)} for the market over the same days (${ppText(s.avgVsPpm)}); ${s.beatMarket} of ${s.comparedN} ended ahead of the market.`;
}
export const SCOREBOARD_CAPPED = "Only the latest picks are counted here.";

export const MISSED_NOT_BOUGHT = "missed, not bought";
export const vsMarketRowText = (v: NonNullable<TrackRow["vsMarket"]>): string =>
  v.missed
    ? `market ${ppText(v.marketRetPpm)} over the window; ${MISSED_NOT_BOUGHT}`
    : `vs market ${ppText(v.vsPpm)} (market ${ppText(v.marketRetPpm)})`;
export function vsMarketSummaryLine(s: {
  n: number;
  medianPpm: number | null;
  beatingPct: number | null;
  insufficient: boolean;
}): string {
  if (s.insufficient) return `Vs market: ${VS_MARKET_INSUFFICIENT} (n = ${s.n}).`;
  return `Median vs market ${ppText(s.medianPpm)}; ${s.beatingPct}% of picks beat the market; n = ${s.n}.`;
}

// ---- Entry and current price on the pick cards (Owner 2026-11-16) -------------------------------------

/** Percent with one decimal and a real minus sign: "+5.7%", "−2.1%". */
export const nowPct = (ppm: number | null): string => formatPpm(ppm, { digits: 1, sign: "always" });

/** Words before the entry price: the buy price once bought, else the pick-night close. */
export const entryLabel = (bought: boolean): string => (bought ? "Bought at" : "Entry about");

/** Words after the entry price: which close it is (not shown once the pick was actually bought). */
export const entryNote = (bought: boolean, d: string | null): string =>
  bought || d === null ? "" : ` (last close ${formatDay(d)})`;

/** Words after the current price: the change from entry and how fresh the price is. */
export const nowNote = (ppm: number | null, label: string | null): string =>
  `${ppm === null ? "" : ` (${nowPct(ppm)})`}${label ? `, ${label}` : ""}`;

/** Masked viewers see the change only, never a price or a date. */
export const nowMaskedText = (ppm: number): string => `Now ${nowPct(ppm)} from entry`;

// ---- Replay check (D-1069, Owner O-84): the pick scorecard on the Track record page ------------------
// Counts and percentages only: no stock code, no name, no price, no internal run time or code.
export const REPLAY_CAVEAT =
  "Replayed with today's rules on past data. A check, not proof; intraday ideas and news after 2 Nov are not replayed.";
export const REPLAY_EMPTY = "No replay check has been run yet.";
export const REPLAY_EMPTY_TITLE = "Replay check: not run yet";
export const replayTitle = (sessions: number): string => `Replay check: last ${sessions} sessions`;

const pct1 = (ppm: number): string => formatPpm(ppm, { digits: 1, sign: "always" });
const oneDecimal = (x: number): string => (Math.round(x * 10) / 10).toFixed(1);

/** "about 1 day in 4" from the expected number of hits a day (a random list as long as ours). */
export function replayChanceWords(expectedPerDay: number): string {
  if (!(expectedPerDay > 0)) return "none expected";
  if (expectedPerDay >= 1) return "about every day";
  return `about 1 day in ${Math.round(1 / expectedPerDay)}`;
}

export type ReplayProfileLike = {
  n: number;
  nextN: number;
  nextSumPpm: number;
  nextUp: number;
  fiveN: number;
  fiveSumPpm: number;
  fiveUp: number;
  aim: number;
  stop: number;
  neither: number;
  unknown: number;
};

export type ReplaySummaryLike = {
  days: number;
  strategyNights?: number;
  picksN: number;
  gainers: { total: number; hits: number; daysWithHit: number };
  chanceHits: number;
  losers: { total: number; hits: number; daysWithHit: number };
  profiles: Record<string, ReplayProfileLike>;
  misses: Record<string, number>;
  cortex: {
    days: number;
    gainers: number;
    gainersInTop: number;
    chanceGainers: number;
    losers: number;
    losersInBottom: number;
    gapDays: number;
    gapSumPpm: number;
    gapUpDays: number;
    liveNights?: number;
    goLiveNights?: number;
  };
};

const MISS_LABEL: Record<string, string> = {
  news_before_open: "news before the open",
  sector_move: "sector move",
  market_move: "market move",
  news_during_day: "news during the day",
  no_measure: "no measure",
};

/** The lines of the section, first line first. Pure; every figure is a stored aggregate. */
export function replayLines(s: ReplaySummaryLike): {
  gainers: string;
  losers: string;
  profiles: string[];
  cortex: string[];
  strategy: string | null;
  misses: string | null;
} {
  const perDay = s.days === 0 ? 0 : s.chanceHits / s.days;
  const gainers = `Top-5 gainers in our picks: ${s.gainers.daysWithHit} of ${s.days} days (chance: ${replayChanceWords(perDay)}). ${s.gainers.hits} of ${s.gainers.total} top gainers were in our picks; chance would give about ${oneDecimal(s.chanceHits)}.`;
  const losers = `Top-5 losers in our picks: ${s.losers.hits} of ${s.losers.total} (${s.losers.daysWithHit} of ${s.days} days had at least one).`;
  const profiles = Object.entries(s.profiles).map(([name, p]) => {
    if (p.n === 0) return `${profileLabel(name)}: no picks in this window.`;
    const next = p.nextN === 0 ? "n/a" : pct1(Math.round(p.nextSumPpm / p.nextN));
    const five = p.fiveN === 0 ? "not yet known" : pct1(Math.round(p.fiveSumPpm / p.fiveN));
    const wins = p.nextN === 0 ? "n/a" : `${Math.round((100 * p.nextUp) / p.nextN)}%`;
    return `${profileLabel(name)}: ${p.n} picks; average next day ${next}, 5 sessions ${five}; ${wins} up next day; aim reached ${p.aim}, stop hit ${p.stop}${p.unknown > 0 ? `, ${p.unknown} not yet known` : ""}.`;
  });
  const c = s.cortex;
  const cortex: string[] = [];
  if (c.days > 0) {
    cortex.push(
      `Cortex: ${c.liveNights ?? c.days} nights live, ${c.goLiveNights ?? 0} nights replayed with its go-live measures.`,
    );
    cortex.push(
      `Cortex's top tenth held ${c.gainersInTop} of the ${c.gainers} top gainers (chance: about ${oneDecimal(c.chanceGainers)}).`,
    );
    cortex.push(
      `Its bottom tenth held ${c.losersInBottom} of the ${c.losers} top losers (chance: about ${oneDecimal(c.losers / 10)}).${c.gapDays > 0 ? ` Next day, its top tenth beat its bottom tenth by ${pct1(Math.round(c.gapSumPpm / c.gapDays))} a day on average (${c.gapUpDays} of ${c.gapDays} days).` : ""}`,
    );
  }
  const missed = Object.entries(s.misses)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([k, n]) => `${MISS_LABEL[k] ?? "no measure"} ${n}`);
  return {
    gainers,
    losers,
    profiles,
    cortex,
    strategy:
      s.strategyNights === undefined
        ? null
        : `Strategy picks: ${s.strategyNights} of ${s.days} nights (others had only shortlist picks).`,
    misses: missed.length === 0 ? null : `Gainers we missed, by reason: ${missed.join(", ")}.`,
  };
}

/** D-1915: what stands where the size was when the latest night is not verified. */
export const NO_PARCEL = "not shown: the latest night is not verified";
