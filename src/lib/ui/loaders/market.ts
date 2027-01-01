// Market loaders: movers / sectors / all-companies, the "i" overview and instant search (UXN-270..273,
// design decisions 21, 48, 49; D-136 draft). End-of-day data only.
// Masking (DAT-124, decision 21): a masked user sees DERIVED numbers only (day change, volume) for the
// stocks of the day's active set, as "Stock A" with an opaque slug ("stock-a"); no code, company name,
// price or link. Real codes are never accepted from a masked user (so the route cannot be used to test
// whether a code exists or is in the active set) and search is off for them.
// The unmasked per-day aggregate is memoised per database, market and latest bar date (10-minute
// ceiling, design 2.9); masking is applied AFTER the memo, per request.
import { getConfig } from "@/lib/config/store";
import { assignTiers, medianMicro, TIER_RULES } from "@/lib/data/universe/tiers.mjs";
import { safeSourceUrl } from "@/lib/http/safeLink";
import { buildSwot, type Swot } from "@/lib/view/swot";
import { displayName, formatInstant, isoWeek, MISSING } from "@/lib/view/format";
import { dateStaleness } from "@/lib/view/staleness";
import { maskText, normCode, type StockAliases } from "@/lib/view/mask";
import {
  intParam,
  isDateParam,
  maskKit,
  priceMicro,
  textParam,
  todayD,
  type Db,
  type LoaderEnv,
  type LoaderState,
  type MoneyView,
} from "./shell";
import { displayTitle } from "@/lib/view/displayText";
import {
  newerThanClose,
  quoteChangePpm,
  quoteTimeMelbourne,
  readLatestQuotes,
} from "@/lib/data/quotes/latest";
import { soft } from "./common";
import { loadScoreColumn, type ScoreStatus } from "./score";

const MEMO_MS = 600_000; // threshold-ok: design 2.9, 10-minute ceiling
const UNIVERSE_ROWS = 5000; // threshold-ok: bounded read of one day of bars
const MOVERS = 10; // threshold-ok: rows in each movers list
const SEARCH_MAX = 20; // threshold-ok: decision 49
const NEWS_ROWS = 5; // threshold-ok: UXN-272 last 5 announcements
const STALE_DAYS = 4; // threshold-ok: end-of-day bars; a long weekend is 3 days
const PPM = 1_000_000; // threshold-ok: parts per million
const SECTIONS = ["movers", "sectors", "all"] as const;
/** D-205: the three Market sections; Top movers is the only one open by default. */
export type MarketSection = (typeof SECTIONS)[number];
const SIZE_GROUP: Record<string, string> = { U1: "Large", U2: "Mid", U3: "Small" };
/** D-193, D-205: the size switch of the Market page; All (every size, each row labelled) by default. */
export const SIZES = ["all", "large", "mid", "small"] as const;
export type MarketSize = (typeof SIZES)[number];
const TIER_OF_SIZE: Record<Exclude<MarketSize, "all">, string> = {
  large: "U1",
  mid: "U2",
  small: "U3",
};
const CODE_RE = /^[A-Za-z0-9]{1,8}$/;
const SLUG_RE = /^stock-([a-z]{1,4})$/;
export const SUMMARY_PENDING = "Summary not written yet";
/** D-196: what the SWOT is and is not. */
export const SWOT_NOTICE =
  "Worked out by fixed rules from our end-of-day prices, short-selling data and announcements, not by AI. Not financial advice.";
export const NO_PROFILE =
  "A description of the business needs a company-profile source the app does not have yet.";

// ---- the memoised, unmasked day --------------------------------------------------------------------

type DayRow = {
  code: string;
  name: string;
  sector: string | null;
  close: number;
  prev: number;
  volume: number;
  /** U1/U2/U3 computed from the bars before this day (ARN-010, D-189), or null. */
  tier: string | null;
  /** False below the ARN-010 floor (penny or barely traded): never listed (D-193). */
  active: boolean;
  /** Mean volume of the sessions in the 30 calendar days before this day, or null. */
  usualVolume: number | null;
  /** A split, consolidation or bonus issue goes ex on this day: the price move is not a real one. */
  reshaped: boolean;
};
/** `sized`: false while the history is too short for the ARN-010 size groups (D-193). */
type Day = { d: string; rows: DayRow[]; builtAt: number; sized: boolean };
// D-204: the memo holds the day being built too, so sections that load at the same time share one build
const MEMO = new WeakMap<Db, Map<string, { at: number; day: Promise<Day> }>>();

async function loadDay(env: LoaderEnv): Promise<Day | null> {
  const market = env.market;
  const last = await env.main.execute({
    sql: "SELECT MAX(d) AS d FROM price_bar WHERE market = ?",
    args: [market],
  });
  const d = last.rows[0]?.d ? String(last.rows[0].d) : null;
  if (d === null) return null;
  const memo = MEMO.get(env.main) ?? new Map<string, { at: number; day: Promise<Day> }>();
  MEMO.set(env.main, memo);
  const key = `${market}|${d}`;
  const now = env.now.getTime();
  const hit = memo.get(key);
  if (hit && now - hit.at < MEMO_MS && now >= hit.at) return hit.day;
  const day = buildDay(env, market, d);
  memo.set(key, { at: now, day });
  day.catch(() => memo.delete(key)); // a failed build is not remembered
  return day;
}

async function buildDay(env: LoaderEnv, market: string, d: string): Promise<Day> {
  // D-201: the four reads do not depend on each other, so they run together
  const [r, usual, stored, ca] = await Promise.all([
    env.main.execute({
      sql: `SELECT b.code, i.name, i.sector, b.c, b.volume,
                   (SELECT p.c FROM price_bar p WHERE p.market = b.market AND p.code = b.code AND p.d < b.d
                    ORDER BY p.d DESC LIMIT 1) AS prev
            FROM price_bar b INDEXED BY idx_price_bar_market_d JOIN instrument i ON i.market = b.market AND i.code = b.code
            WHERE b.market = ? AND b.d = ? AND i.delisted_on IS NULL ORDER BY b.code LIMIT ?`,
      args: [market, d, UNIVERSE_ROWS],
    }),
    env.main.execute({
      sql: `SELECT code, AVG(volume) AS v FROM price_bar
            WHERE market = ? AND d < ? AND d >= date(?, '-30 days') GROUP BY code LIMIT ?`,
      args: [market, d, d, UNIVERSE_ROWS],
    }),
    storedTiers(env, market, d),
    env.main
      .execute({
        sql: `SELECT DISTINCT code FROM corporate_action
              WHERE market = ? AND ex_date = ? AND type IN ('split', 'consolidation', 'bonus_issue')`,
        args: [market, d],
      })
      .catch(() => ({ rows: [] as Record<string, unknown>[] })), // an unreadable table leaves the lists as they are
  ]);
  // D-204: the night's stored tiers when they cover every code of the day, else worked out here
  const tiers =
    stored !== null && r.rows.every((x) => stored.has(String(x.code)))
      ? stored
      : await tiersBefore(env, market, d);
  const usualBy = new Map(usual.rows.map((x) => [String(x.code), Number(x.v)]));
  const reshaped = new Set<string>();
  for (const x of ca.rows) reshaped.add(normCode(String(x.code)));
  const rows: DayRow[] = r.rows
    .filter((x) => x.prev !== null && Number(x.prev) > 0)
    .map((x) => ({
      code: String(x.code),
      name: String(x.name),
      sector: sectorName(x.sector),
      close: Number(x.c), // money-float-ok: stored REAL bar price
      prev: Number(x.prev), // money-float-ok: stored REAL bar price
      volume: Number(x.volume), // money-float-ok: stored volume
      tier: tiers === null ? null : (tiers.get(String(x.code))?.tier ?? null),
      active: tiers === null || tiers.get(String(x.code))?.status === "active",
      usualVolume: usualBy.get(String(x.code)) ?? null,
      reshaped: reshaped.has(normCode(String(x.code))),
    }));
  return { d, rows, builtAt: env.now.getTime(), sized: tiers !== null };
}

/**
 * D-204: the tiers the night stored for `d` (batch 1 computes them over every listed company with the
 * same ARN-010 rule, from the 60 sessions before `d`). A night with too little history stores every
 * code as U3; then there is no U1 row, and the page works the tiers out itself (tiersBefore), as it
 * does when the stored night does not cover every code of the day.
 */
async function storedTiers(env: LoaderEnv, market: string, d: string) {
  const r = await env.main.execute({
    sql: "SELECT code, tier, status FROM universe_snapshot WHERE market = ? AND d = ?",
    args: [market, d],
  });
  if (!r.rows.some((x) => String(x.tier) === "U1")) return null;
  return new Map(
    r.rows.map((x) => [String(x.code), { tier: String(x.tier), status: String(x.status) }]),
  );
}

/**
 * D-193: the ARN-010 tiers (D-189) of the day from the bars of the 60 sessions before it, the same
 * rule the night uses, so the page is right the moment new code is deployed (the stored snapshot of a
 * night cannot be rewritten). Memoised with the day.
 */
async function tiersBefore(env: LoaderEnv, market: string, d: string) {
  const days = await env.main.execute({
    sql: "SELECT DISTINCT d FROM price_bar WHERE market = ? AND d < ? ORDER BY d DESC LIMIT ?",
    args: [market, d, TIER_RULES.windowSessions],
  });
  // a young database: size groups cannot be computed yet (the page says so and lists everything)
  if (days.rows.length < TIER_RULES.windowSessions) return null;
  const from = String(days.rows[days.rows.length - 1]!.d);
  const bars = await env.main.execute({
    sql: "SELECT code, c, volume FROM price_bar WHERE market = ? AND d >= ? AND d < ? ORDER BY code, d",
    args: [market, from, d],
  });
  const traded = new Map<string, bigint[]>();
  const last = new Map<string, bigint>();
  for (const b of bars.rows) {
    const code = String(b.code);
    const price = BigInt(priceMicro(Number(b.c))); // money-float-ok: stored REAL bar price to micro
    const list = traded.get(code) ?? [];
    list.push(price * BigInt(Number(b.volume))); // money-float-ok: stored volume
    traded.set(code, list);
    last.set(code, price);
  }
  // D-201: the first bar of every candidate in ONE round trip (one query per code took seconds)
  const candidates = [...traded].filter(([, t]) => medianMicro(t) >= TIER_RULES.u2.advMicro);
  const listed = new Map<string, string | null>();
  const first = await env.main.execute({
    sql: `SELECT j.value AS code,
                 (SELECT p.d FROM price_bar p WHERE p.market = ? AND p.code = j.value
                  ORDER BY p.d LIMIT 1) AS d
            FROM json_each(?) j`,
    args: [market, JSON.stringify(candidates.map(([code]) => code))],
  });
  for (const x of first.rows) listed.set(String(x.code), String(x.d)); // every candidate has a bar
  return assignTiers(
    [...traded.keys()].map((code) => ({
      code,
      priceMicro: last.get(code) ?? 0n,
      tradedMicro: traded.get(code) ?? [],
      listedSince: listed.get(code) ?? null,
      mcapMicro: null,
    })),
    d,
  );
}

/**
 * D-200 (Owner 2026-10-28: "show real stocks"): while the history is too short for the size groups,
 * the movers lists keep to established companies, at least A$1 a share and A$1m traded on the day
 * (stricter than the U3 floor of D-199). Once sized, the Large/Mid/Small groups do this job.
 */
const INTERIM_PRICE_MICRO = 1_000_000n; // threshold-ok: A$1 a share
const INTERIM_TRADED_MICRO = 1_000_000_000_000n; // threshold-ok: A$1m traded on the day
const mainstream = (r: DayRow): boolean => {
  if (!(r.prev > 0 && r.volume > 0)) return false;
  const price = BigInt(priceMicro(r.close));
  return (
    price >= INTERIM_PRICE_MICRO && price * BigInt(Math.round(r.volume)) >= INTERIM_TRADED_MICRO // money-float-ok: stored volume
  );
};

/** ASX placeholders for "no sector yet" ("Class Pend", "Not Applic") read as one plain label. */
const SECTOR_PLACEHOLDER = /^(class pend|not applic)/i;
export const UNCLASSIFIED = "Not classified yet";
export const sectorName = (v: unknown): string | null =>
  v === null || v === undefined
    ? null
    : SECTOR_PLACEHOLDER.test(String(v))
      ? UNCLASSIFIED
      : String(v);

const changePpm = (r: DayRow): number => Math.round(((r.close - r.prev) / r.prev) * PPM); // money-float-ok: derived ratio, not a price

// ---- slugs for masked users ------------------------------------------------------------------------

export const slugOf = (stock: string): string => stock.toLowerCase().replace(/ /g, "-");

/** The code behind "stock-a" for this request's active set; null when it is not a slug of the set. */
export function codeFromSlug(slug: string, aliases: StockAliases): string | null {
  const m = SLUG_RE.exec(slug.toLowerCase());
  if (!m) return null;
  const want = `Stock ${m[1]!.toUpperCase()}`;
  return aliases.codes().find((c) => aliases.label(c) === want) ?? null;
}

// ---- stars -----------------------------------------------------------------------------------------

export async function starredCodes(env: LoaderEnv): Promise<Set<string>> {
  const market = env.market;
  try {
    if (env.user.role === "owner") {
      const r = await env.main.execute({
        sql: "SELECT code FROM watch_list_owner WHERE market = ? AND removed_at IS NULL AND expires_d >= ?",
        args: [market, todayD(env)],
      });
      return new Set(r.rows.map((x) => normCode(String(x.code))));
    }
    if (env.user.role === "editor") {
      const r = await env.auth.execute({
        sql: "SELECT code FROM user_watchlist WHERE user_id = ? AND market = ?",
        args: [env.user.id, market],
      });
      return new Set(r.rows.map((x) => normCode(String(x.code))));
    }
  } catch {
    // no stars rather than a wrong star
  }
  return new Set();
}

// ---- the market page -------------------------------------------------------------------------------

export type MarketQuery = {
  /** D-205: the sections shown open; the others are only a heading and load nothing. */
  open: MarketSection[];
  size: MarketSize;
  sector?: string;
  /** All companies page. */
  page: number;
  /** D-884: which movers list is shown (rises, falls or most traded); one at a time. */
  movers: MoversList;
  /** D-205: the page of each movers list. */
  upPage: number;
  downPage: number;
  tradedPage: number;
};

const MAX_PAGE = 1000; // threshold-ok: page numbers accepted in a link
export const MOVERS_LISTS = ["up", "down", "traded"] as const;
export type MoversList = (typeof MOVERS_LISTS)[number];

/**
 * `?open=movers,sectors&size=mid&up=2&down=1&traded=1&page=3&sector=...`, or null when a value is not
 * allowed. No `open` means Top movers only. The old `tab=` links (D-193) open that one section.
 */
export function parseMarketQuery(sp: URLSearchParams): MarketQuery | null {
  const openRaw = sp.get("open") ?? sp.get("tab") ?? "movers";
  const open = openRaw === "" ? [] : openRaw.split(",");
  if (!open.every((s) => (SECTIONS as readonly string[]).includes(s))) return null;
  const sector = textParam(sp.get("sector"), 60);
  const size = sp.get("size") ?? "all";
  const movers = sp.get("movers") ?? "up";
  if (!(MOVERS_LISTS as readonly string[]).includes(movers)) return null;
  const pages = ["page", "up", "down", "traded"].map((k) => intParam(sp.get(k), 1, MAX_PAGE));
  if (sector === null || pages.includes(null) || !(SIZES as readonly string[]).includes(size)) {
    return null;
  }
  const [page, upPage, downPage, tradedPage] = pages as number[];
  return {
    open: SECTIONS.filter((s) => open.includes(s)),
    size: size as MarketSize,
    movers: movers as MoversList,
    sector,
    page: page!,
    upPage: upPage!,
    downPage: downPage!,
    tradedPage: tradedPage!,
  };
}

/** The link of `q` with `change` applied (defaults left out), for size, section and page links. */
export function marketHref(q: MarketQuery, change: Partial<MarketQuery> = {}): string {
  const n = { ...q, ...change };
  const sp = new URLSearchParams();
  const open = n.open.join(",");
  if (open !== "movers") sp.set("open", open);
  if (n.size !== "all") sp.set("size", n.size);
  if (n.movers !== "up") sp.set("movers", n.movers);
  if (n.sector !== undefined) sp.set("sector", n.sector);
  if (n.upPage > 1) sp.set("up", String(n.upPage));
  if (n.downPage > 1) sp.set("down", String(n.downPage));
  if (n.tradedPage > 1) sp.set("traded", String(n.tradedPage));
  if (n.page > 1) sp.set("page", String(n.page));
  const s = sp.toString();
  return s === "" ? "/market" : `/market?${s}`;
}

export type MarketRow = {
  /** Code, or "Stock A" for a masked user. */
  stock: string;
  /** Path segment for the company page and the overview route. */
  slug: string;
  name: string | null;
  sector: string | null;
  close: MoneyView | null;
  changePpm: number;
  volume: number;
  /** Today's volume against the 30-day mean, in parts per million (1,000,000 = as usual); null = no history. */
  volumeVsUsualPpm: number | null;
  /** Large / Mid / Small from the universe tier; null for masked users or when unknown. */
  sizeGroup: string | null;
  starred: boolean;
  /**
   * Owner 2026-11-10 (D-916): a delayed quote already stored by the poll or the scan, from a later day
   * than the close: its price, its change against that close and its Melbourne time. null otherwise
   * (and always for a masked viewer). No request is made for it.
   */
  live: { price: MoneyView; changePpm: number; at: string } | null;
  /** D-1867: the Praxis score (0-100) of the latest scored night and whether its forward check has passed; absent = none. */
  score?: { value: number; status: ScoreStatus } | null;
};
export type SectorRow = { sector: string; count: number; avgChangePpm: number };
/** One page of a list. */
export type MarketList = {
  rows: MarketRow[];
  page: { number: number; size: number; total: number };
};
export type MarketModel = {
  state: LoaderState;
  masked: boolean;
  /** D-193: the size group shown; `sized` false while history is too short. */
  size: MarketSize;
  sized: boolean;
  d: string | null;
  staleText: string | null;
  up: MarketList;
  down: MarketList;
  /** Most traded today (by traded value). */
  traded: MarketList;
  sectors: SectorRow[];
  /** All companies (of the sector, when one is chosen). */
  all: MarketList;
  /** Shown to masked users in place of search. */
  note: string | null;
};

export const MASKED_NOTE = "Company names and prices are hidden for your access level.";
const emptyList = (number: number, size: number): MarketList => ({
  rows: [],
  page: { number, size, total: 0 },
});

/**
 * The Market model of `q`. Each section of the page calls this for its own part; the day under it is
 * built once and shared (memo, D-204), so the extra calls cost only the in-memory sorting.
 */
export async function loadMarket(env: LoaderEnv, q: MarketQuery): Promise<MarketModel> {
  const masked = env.mask.masked;
  const pageSize = Number(await getConfig(env.main, "market_list_page_size"));
  const empty: MarketModel = {
    state: "empty",
    masked,
    size: q.size,
    sized: false,
    d: null,
    staleText: null,
    up: emptyList(q.upPage, MOVERS),
    down: emptyList(q.downPage, MOVERS),
    traded: emptyList(q.tradedPage, MOVERS),
    sectors: [],
    all: emptyList(q.page, pageSize),
    note: masked ? MASKED_NOTE : null,
  };
  const day = await loadDay(env);
  if (day === null) return empty;
  // D-193/D-205: never a code below the ARN-010 floor once sized; All keeps every size, labelled.
  // A masked user sees only the day's active set, as letters and without sizes, so no size filter.
  let pool =
    day.sized && !masked
      ? day.rows.filter((r) => r.active && (q.size === "all" || r.tier === TIER_OF_SIZE[q.size]))
      : day.rows;
  let label = (c: string): string => c;
  if (masked) {
    const kit = await maskKit(env, day.d);
    const set = new Set(kit.aliases.codes());
    pool = pool.filter((r) => set.has(normCode(r.code)));
    label = (c) => kit.aliases.label(c);
  }
  const stars = masked ? new Set<string>() : await starredCodes(env);
  const toRow = (r: DayRow): MarketRow => ({
    stock: label(r.code),
    slug: masked ? slugOf(label(r.code)) : r.code,
    name: masked ? null : displayName(r.name),
    sector: masked ? null : r.sector,
    close: masked ? null : { micro: priceMicro(r.close), currency: env.currency, simulated: true },
    changePpm: changePpm(r),
    volume: r.volume,
    volumeVsUsualPpm:
      r.usualVolume !== null && r.usualVolume > 0
        ? Math.round((r.volume / r.usualVolume) * PPM) // money-float-ok: derived ratio, not a price
        : null,
    sizeGroup: masked ? null : (SIZE_GROUP[r.tier ?? ""] ?? null),
    starred: stars.has(normCode(r.code)),
    live: null,
  });
  const pageOf = (rows: DayRow[], number: number, size: number): MarketList => ({
    rows: rows.slice((number - 1) * size, number * size).map(toRow),
    page: { number, size, total: rows.length },
  });
  // D-200: a split or consolidation is not a rise or fall; while the history is too short for sizes,
  // the movers lists keep to established companies (A$1 a share, A$1m traded)
  const real = pool.filter((r) => !r.reshaped);
  const movers = day.sized || masked ? real : real.filter(mainstream);
  const sorted = [...movers].sort(
    (a, b) => changePpm(b) - changePpm(a) || (a.code < b.code ? -1 : 1),
  );
  const bySector = new Map<string, DayRow[]>();
  if (!masked) {
    for (const r of pool) {
      const k = r.sector ?? "Other";
      bySector.set(k, [...(bySector.get(k) ?? []), r]);
    }
  }
  const sectors: SectorRow[] = [...bySector.entries()]
    .map(([sector, rs]) => ({
      sector,
      count: rs.length,
      avgChangePpm: Math.round(rs.reduce((n, r) => n + changePpm(r), 0) / rs.length),
    }))
    .sort((a, b) => (a.sector < b.sector ? -1 : 1));
  const filtered =
    !masked && q.sector !== undefined
      ? pool.filter((r) => (r.sector ?? "Other") === q.sector)
      : pool;
  const stale = dateStaleness(day.d, todayD(env), STALE_DAYS);
  const lists = {
    up: pageOf(
      sorted.filter((r) => changePpm(r) > 0),
      q.upPage,
      MOVERS,
    ),
    down: pageOf(sorted.filter((r) => changePpm(r) < 0).reverse(), q.downPage, MOVERS),
    // by traded value (price x volume): a million shares at A$0.01 is not "most traded"
    traded: pageOf(
      [...movers].sort(
        (a, b) => b.volume * b.close - a.volume * a.close || (a.code < b.code ? -1 : 1), // money-float-ok: ordering only
      ),
      q.tradedPage,
      MOVERS,
    ),
    all: pageOf(filtered, q.page, pageSize),
  };
  if (!masked) await withLive(env, day.d, Object.values(lists));
  if (!masked) await withScores(env, Object.values(lists));
  return {
    ...empty,
    state: pool.length === 0 ? "empty" : stale.state === "stale" ? "stale" : "ok",
    d: day.d,
    sized: day.sized,
    staleText: stale.state === "stale" ? stale.text : null,
    ...lists,
    sectors,
  };
}

/**
 * D-916: attach the stored delayed quote of each listed code (one bounded read of quote_latest, no
 * request to any source). A quote counts only when it is from a later day than the close `closeD`.
 */
async function withLive(env: LoaderEnv, closeD: string, lists: MarketList[]): Promise<void> {
  const rows = lists.flatMap((l) => l.rows);
  const codes = [...new Set(rows.map((r) => r.slug))];
  if (codes.length === 0) return;
  const quotes = await soft(() => readLatestQuotes(env.main, env.market, codes), new Map());
  for (const r of rows) {
    const q = newerThanClose(quotes.get(r.slug), closeD);
    if (q === null || r.close === null) continue;
    const close = BigInt(r.close.micro);
    if (close <= 0n) continue;
    r.live = {
      price: { micro: q.lastMicro.toString(), currency: env.currency, simulated: true },
      changePpm: quoteChangePpm(q.lastMicro, close, q.prevCloseMicro) ?? 0,
      at: quoteTimeMelbourne(q.quoteAt),
    };
  }
}

/** D-1867: attach the latest stored Praxis score of each listed code (one bounded read, codes in chunks of 200). */
async function withScores(env: LoaderEnv, lists: MarketList[]): Promise<void> {
  const rows = lists.flatMap((l) => l.rows);
  const codes = [...new Set(rows.map((r) => r.slug))];
  if (codes.length === 0) return;
  const col = await soft(() => loadScoreColumn(env.main, { market: env.market, codes }), null);
  if (col === null) return;
  for (const r of rows) {
    const v = col.scores.get(r.slug);
    if (v !== undefined) r.score = { value: v, status: col.status };
  }
}

// ---- search ---------------------------------------------------------------------------------------

export type SearchModel = {
  state: LoaderState;
  masked: boolean;
  q: string;
  results: Array<{ code: string; name: string; sector: string | null; starred: boolean }>;
  note: string | null;
};

/** `?q=`: the trimmed term (1..40 letters, digits, space, . & ' -), or null when it is not allowed. */
export function parseSearchQuery(sp: URLSearchParams): string | null {
  const q = textParam(sp.get("q"), 40);
  if (q === undefined || q === null) return null;
  return /^[A-Za-z0-9 .&'-]+$/.test(q) ? q : null;
}

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export async function searchInstruments(env: LoaderEnv, q: string): Promise<SearchModel> {
  const masked = env.mask.masked;
  if (masked) {
    // Matching a typed code against masked rows would reveal which codes exist (DAT-124); the term is
    // not echoed either.
    return { state: "empty", masked, q: "", results: [], note: MASKED_NOTE };
  }
  const like = likeEscape(q);
  const r = await env.main.execute({
    sql: `SELECT code, name, sector FROM instrument
          WHERE market = ? AND delisted_on IS NULL
            AND (code LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')
          ORDER BY (code LIKE ? ESCAPE '\\') DESC, code LIMIT ?`,
    args: [env.market, `${like}%`, `%${like}%`, `${like}%`, SEARCH_MAX],
  });
  const stars = await starredCodes(env);
  const results = r.rows.map((x) => ({
    code: String(x.code),
    name: displayName(String(x.name)),
    sector: sectorName(x.sector),
    starred: stars.has(normCode(String(x.code))),
  }));
  return { state: results.length === 0 ? "empty" : "ok", masked, q, results, note: null };
}

// ---- the "i" overview -------------------------------------------------------------------------------

export type OverviewModel = {
  masked: boolean;
  stock: string;
  slug: string;
  name: string | null;
  sector: string | null;
  d: string | null;
  close: MoneyView | null;
  changePpm: number | null;
  /** Delayed quote newer than the close (display only, as on the company page); a masked viewer gets the change only. */
  live: { priceMicro: string | null; currency: string; changePpm: number; at: string } | null;
  volume: number | null;
  announcements: Array<{ id: number; title: string; published: string; url: string | null }>;
  /** Facts only until the summary writer is live (decision 48). */
  summary: string;
  notice: string;
  /** D-196: the rules-based SWOT, or null with too little history (under 200 sessions). */
  swot: Swot | null;
};

/** `code` is a real code (unmasked users) or an opaque slug (masked users); null = unknown to this user. */
export async function loadOverview(env: LoaderEnv, key: string): Promise<OverviewModel | null> {
  const masked = env.mask.masked;
  const market = env.market;
  let code: string | null;
  let kit: Awaited<ReturnType<typeof maskKit>> | null = null;
  if (masked) {
    kit = await maskKit(env, todayDay(env, await latestBarDay(env)));
    code = codeFromSlug(key, kit.aliases);
  } else {
    code = CODE_RE.test(key) ? key.toUpperCase() : null;
  }
  if (code === null) return null;
  const inst = await env.main.execute({
    sql: "SELECT code, name, sector FROM instrument WHERE market = ? AND code = ?",
    args: [market, code],
  });
  const i = inst.rows[0];
  if (!i) return null;
  const bars = await env.main.execute({
    sql: "SELECT d, c, volume FROM price_bar WHERE market = ? AND code = ? ORDER BY d DESC LIMIT ?",
    args: [market, code, SWOT_BARS],
  });
  const last = bars.rows[0];
  const prev = bars.rows[1];
  const chg =
    last && prev && Number(prev.c) > 0
      ? Math.round(((Number(last.c) - Number(prev.c)) / Number(prev.c)) * PPM) // money-float-ok: derived ratio
      : null;
  const ann = await env.main.execute({
    sql: `SELECT id, title, published_at, url FROM announcement WHERE market = ? AND code = ?
          ORDER BY published_at DESC LIMIT ?`,
    args: [market, code, NEWS_ROWS],
  });
  const stock = kit ? kit.aliases.label(code) : code;
  const live = last
    ? await soft(async () => {
        const q = newerThanClose(
          (await readLatestQuotes(env.main, market, [code!])).get(code!),
          String(last.d),
        );
        const close = BigInt(priceMicro(Number(last.c)));
        if (q === null || close <= 0n) return null;
        return {
          priceMicro: masked ? null : q.lastMicro.toString(),
          currency: env.currency,
          changePpm: quoteChangePpm(q.lastMicro, close, q.prevCloseMicro) ?? 0,
          at: quoteTimeMelbourne(q.quoteAt),
        };
      }, null)
    : null;
  return {
    masked,
    live,
    stock,
    slug: masked ? slugOf(stock) : code,
    name: masked ? null : displayName(String(i.name)),
    sector: masked || i.sector === null ? null : String(i.sector),
    d: last ? String(last.d) : null,
    close:
      masked || !last
        ? null
        : { micro: priceMicro(Number(last.c)), currency: env.currency, simulated: true },
    changePpm: chg,
    volume: last ? Number(last.volume) : null, // money-float-ok: stored volume
    announcements: ann.rows.map((x) => ({
      id: Number(x.id), // money-float-ok: SQL integer key
      title: displayTitle(
        kit ? maskText(String(x.title), kit.aliases, kit.lookup) : String(x.title),
      ),
      published: masked
        ? (isoWeek(String(x.published_at).slice(0, 10)) ?? MISSING)
        : formatInstant(String(x.published_at)),
      url: masked || x.url === null ? null : safeSourceUrl(x.url), // SEC-016: https + registered host, else text only
    })),
    summary: NO_PROFILE,
    notice: SWOT_NOTICE,
    swot: await swotOf(env, market, code, bars.rows),
  };
}

async function latestBarDay(env: LoaderEnv): Promise<string | null> {
  const r = await env.main.execute({
    sql: "SELECT MAX(d) AS d FROM price_bar WHERE market = ?",
    args: [env.market],
  });
  return r.rows[0]?.d ? String(r.rows[0].d) : null;
}

const todayDay = (env: LoaderEnv, bar: string | null): string | null => {
  const t = todayD(env);
  return bar !== null && isDateParam(bar) ? bar : isDateParam(t) ? t : null;
};

const SWOT_BARS = 260; // threshold-ok: about a year of sessions for the SWOT (D-196)
const PS_WINDOW_DAYS = 30; // threshold-ok: "the last 30 days" of the SWOT text

/** D-196: the SWOT inputs of one code from the stored tables (bars newest first as read). */
async function swotOf(
  env: LoaderEnv,
  market: string,
  code: string,
  barsDesc: ReadonlyArray<Record<string, unknown>>,
): Promise<Swot | null> {
  const asc = [...barsDesc].reverse();
  const short = await env.main.execute({
    sql: "SELECT short_ppm FROM short_interest WHERE market = ? AND code = ? ORDER BY as_of DESC LIMIT 2",
    args: [market, code],
  });
  const since = new Date(env.now.getTime() - PS_WINDOW_DAYS * 86_400_000).toISOString();
  const ps = await env.main.execute({
    sql: `SELECT COUNT(*) AS n FROM announcement WHERE market = ? AND code = ? AND price_sensitive = 1
          AND published_at >= ?`,
    args: [market, code, since],
  });
  const day = await loadDay(env);
  const row = day?.rows.find((r) => r.code === code);
  return buildSwot({
    closes: asc.map((b) => Number(b.c)), // money-float-ok: stored REAL bar price, display ratios only
    volumes: asc.map((b) => Number(b.volume)), // money-float-ok: stored volume
    shortPpm: short.rows[0] ? Number(short.rows[0].short_ppm) : null, // money-float-ok: ppm integer
    shortPrevPpm: short.rows[1] ? Number(short.rows[1].short_ppm) : null, // money-float-ok: ppm integer
    priceSensitive30d: Number(ps.rows[0]?.n ?? 0), // money-float-ok: a count
    sizeGroup: day?.sized && row?.active ? (SIZE_GROUP[row.tier ?? ""] ?? null) : null,
  });
}
