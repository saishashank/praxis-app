// ASX fetch step (D-194), run on a GitHub runner WITHOUT any secret: asx.com.au answers GitHub's
// runners but blocks the Cloudflare Worker (asx_block_trip, 403/challenge). Writes into --out-dir:
//   feed.json      the market-wide announcements of the last ~48 h (paged, newest first)
//   companies.csv  the ASX listed-companies file (the universe import reads it once a day)
//   history-NNN.json with --history: each listed company's latest announcements (a one-off
//                  fill), in chunks of HISTORY_CHUNK items
//   deep-NNN.json  with --deep-since YYYY-MM-DD (D-1904): the market-wide list paged back past the
//                  48 h window until its oldest item is before that date (a one-off back-fill of the
//                  announcement history; metadata only, the original publish time kept)
//   psdeep-NNN.json with --deep-since AND --deep-filter price_sensitive (D-1911): the same walk with
//                  `&priceSensitiveOnly=true` on every page (the 100-page cap is per query, so the filtered
//                  list reaches further back); replaces the plain deep walk; stops at page 99 (cap) and on
//                  the first 403, 429 or non-JSON body; writes psdeep-meta.json (contiguity audit, coveredFrom)
//   cdeep-NNN.json with --company-deep-since YYYY-MM-DD (D-1909): each company's OWN announcement
//                  list paged back to that date (the market list ends after ~3.5 weeks), resumable
//                  across runs through state.companyDeepDone; the walk aborts early when the endpoint
//                  turns out not to page (the first real run is the probe)
//   probe.json     with --ann-probe (D-1910): ONLY this file; a fixed, bounded set of URL variants on the
//                  Markit API tests whether any route reaches announcements before 25 Nov 2026
//                  (no feed, company list, history or deep walk; nothing is stored)
//   fetch-status.json  per-request causes for the store step (DAT-251 a, D-1789): counts and codes only
//   companies-wikidata.csv  only when the listed-companies file failed 3 runs in a row AND the
//                  `wikidata_asx` register row is enabled (DAT-252, D-1791); one request
// Politeness (DAT-122): one request at a time, MIN_GAP_MS between requests, an identifying
// User-Agent (vars.ASX_USER_AGENT), metadata only (no PDF is fetched). A failed request is counted,
// never retried in a loop; the commit step stores what arrived.
//
// DAT-251 a (D-1789): every request gets a cause: ok | not_found (404) | rate_limited (429) |
// server_error (5xx and every other refusal, 401/403 included: a block must never look like a
// delisting) | network (no answer) | parse (the body is not the JSON we expect). A 429 widens the gap
// (Retry-After, capped at MAX_RETRY_AFTER_MS, else doubled) and the history loop stops when the run
// budget (ASX_FETCH_BUDGET_MS, default 8 minutes) is spent; the codes left over wait for the next run.
// A parse failure records the SHA-256 of the body, never the body.
//   node scripts/asx/fetch.mjs --out-dir <dir> [--history] [--deep-since YYYY-MM-DD [--deep-filter price_sensitive]]
//     [--company-deep-since YYYY-MM-DD] [--state <state.json>]
//   node scripts/asx/fetch.mjs --ann-probe --out-dir <dir>
// state.json (written by the store step's `--write-state`, read-only): { delisted: string[],
// consecutiveFailures: number, wikidataEnabled: boolean, companyDeepDone?: string[] }. Absent = no skip list, no fallback.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MARKIT_BASE,
  companyFeedPageUrl,
  companyFeedUrl,
  marketFeedPsUrl,
  marketFeedUrl,
} from "../../src/lib/data/sources/asxMarkit.mjs";
import { convert } from "../data/universe-from-wikidata.mjs";

export const COMPANIES_URL = "https://www.asx.com.au/asx/research/ASXListedCompanies.csv";
// DAT-252 (D-1791): one fixed SPARQL query against Wikidata's public endpoint. Q732670 is the
// Australian Securities Exchange (Wikidata search, 2026-11-11); the P414 statement with a P249
// (ticker symbol) qualifier is the standard shape. [VERIFY] the result shape on the first enabled run.
export const WIKIDATA_QUERY =
  "SELECT ?code ?companyLabel ?industryLabel WHERE { ?company p:P414 ?s . ?s ps:P414 wd:Q732670 ; pq:P249 ?code . " +
  'OPTIONAL { ?company wdt:P452 ?industry . } SERVICE wikibase:label { bd:serviceParam wikibase:language "en" . } }';
export const WIKIDATA_URL = `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(WIKIDATA_QUERY)}`;
export const FALLBACK_AFTER_RUNS = 3; // threshold-ok: DAT-252 "three failed runs"
const MIN_GAP_MS = 700;
const MAX_GAP_MS = 60_000; // threshold-ok: a doubled gap never exceeds a minute
export const MAX_RETRY_AFTER_MS = 60_000; // threshold-ok: DAT-251 a, Retry-After capped at 60 s
export const DEFAULT_BUDGET_MS = 8 * 60_000; // threshold-ok: 8 of the 30 minutes between runs
/** D-1904: a deep back-fill run may use most of the job's 60-minute timeout (one run, Owner-started). */
export const DEEP_BUDGET_MS = 50 * 60_000; // threshold-ok: 50 of the job's 60 minutes
/** D-1909: the company walk's own cap, from the fetch start: the job's 60 minutes minus about 5 for setup and the approved-commit wait, the market deep walk and the store step. */
export const COMPANY_DEEP_BUDGET_MS = 42 * 60_000; // threshold-ok: see above
const PER_PAGE = 100;
const MAX_PAGES = 20;
// D-1909: the per-company walk. A cap per code, and the probe thresholds that abort the whole walk.
const COMPANY_MAX_PAGES = 60; // threshold-ok: 6,000 announcements of one company is far beyond any real list
const PROBE_PAGED_CODES = 3; // threshold-ok: D-1909, three codes that needed page 1 decide no_paging
const PROBE_ANSWERED_CODES = 10; // threshold-ok: D-1909, ten answering codes learn the page size
const PROBE_MIN_ITEMS = 20; // threshold-ok: D-1909, page 0 never above 20 items = itemsPerPage ignored, the page size is learned
const MAX_ERROR_RUN = 5; // threshold-ok: D-1909, five codes in a row failing = blocked, stop the walk
export const HISTORY_CHUNK = 2000;
const WINDOW_MS = 48 * 3_600_000;
const TIMEOUT_MS = 20_000;
const DEFAULT_UA = "praxis-research/1.0 (personal, non-commercial; end-of-day research)";

export const CAUSES = ["ok", "not_found", "rate_limited", "server_error", "network", "parse"];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** The cause of a finished request (before any parsing). */
export function causeOf(status) {
  if (status === 0) return "network";
  if (status >= 200 && status < 300) return "ok";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "server_error";
}

/** Retry-After in whole seconds as milliseconds, capped; anything else is null. */
export function retryAfterMs(v) {
  if (typeof v !== "string" || !/^\d{1,6}$/.test(v.trim())) return null;
  return Math.min(Number(v.trim()) * 1000, MAX_RETRY_AFTER_MS);
}

/** One polite GET: status, cause, the body as text when ok, and the Retry-After wait. */
async function get(url, ua, fetchImpl = fetch, accept) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const headers = { "user-agent": ua };
    if (accept) headers.accept = accept;
    const res = await fetchImpl(url, { headers, signal: ctl.signal });
    const status = res.status ?? (res.ok ? 200 : 0);
    const cause = causeOf(status);
    return {
      status,
      cause,
      body: cause === "ok" ? await res.text() : null,
      retryAfter: retryAfterMs(res.headers?.get?.("retry-after") ?? undefined),
    };
  } catch {
    return { status: 0, cause: "network", body: null, retryAfter: null };
  } finally {
    clearTimeout(t);
  }
}

// D-1910: the announcement probe. A pre-registered, bounded test: does any URL variant on the Markit API
// reach announcements dated before the market list's cut (25 Nov 2026)? Fixed now, before the run.
export const PROBE_GAP_MS = 3000; // threshold-ok: D-1910, at least 3 s between probe requests
export const PROBE_MAX_REQUESTS = 16; // threshold-ok: D-1910, 2 baselines + at most 14 variants
export const PROBE_CUT = "2026-11-25T00:00:00Z";
/** An announcement type the codebase already knows (the takeover family): rare, so a filtered list is short. */
export const PROBE_RARE_TYPE = "Scheme of Arrangement";
const PROBE_BASE_COMPANY = "companies/BHP/announcements";
const PROBE_BASE_MARKET = "markets/announcements?page=99&itemsPerPage=100";

/** The fixed, ordered variants (paths relative to MARKIT_BASE); `kind` picks the baseline they are judged against. */
export function probeVariants() {
  const c = (id, q) => ({ id, kind: "company", path: `${PROBE_BASE_COMPANY}${q}` });
  const rare = encodeURIComponent(PROBE_RARE_TYPE);
  const m = (id, q) => ({ id, kind: "market", path: `markets/announcements?${q}` });
  return [
    c("c01_count", "?count=500"),
    c("c02_size", "?size=500"),
    c("c03_limit", "?limit=500"),
    c("c04_itemsPerPage", "?itemsPerPage=500"),
    c("c05_startEnd", "?startDate=2026-01-01&endDate=2026-03-31"),
    c("c06_fromTo", "?fromDate=2026-01-01&toDate=2026-03-31"),
    c("c07_periodY", "?period=Y"),
    c("c08_year", "?year=2026"),
    c("c09_offset", "?offset=5"),
    c("c10_before", "?before=2026-11-01"),
    m("m01_p99_priceSensitive", "page=99&itemsPerPage=100&priceSensitiveOnly=true"),
    m("m02_p99_rare", `page=99&itemsPerPage=100&announcementTypes=${rare}`),
    m("m03_p0_rare", `page=0&itemsPerPage=100&announcementTypes=${rare}`),
    m("m04_p99_symbol", "page=99&itemsPerPage=100&symbol=BHP"),
  ];
}

/**
 * Runs the probe; returns `{ probe, lines }` and touches no file. Requests are at least PROBE_GAP_MS apart;
 * the run aborts on the first 403 or 429 or on a body that is not JSON (a challenge page); at most
 * PROBE_MAX_REQUESTS requests. Dates are the ASX publish time (`item.date`), never the fetch time.
 * Verdict: PASS if any variant has items before the cut and keys absent from its baseline; else FAIL;
 * ABORTED on an abort.
 * @param {{ fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>, ua?: string }} o
 */
export async function runAnnProbe(o = {}) {
  const wait = o.sleep ?? sleep;
  const ua = o.ua || DEFAULT_UA;
  const cut = Date.parse(PROBE_CUT);
  let requests = 0;
  let abort = null;
  const results = [];
  const baseKeys = { company: null, market: null };

  const fetchOne = async (id, kind, rel, isBase) => {
    if (abort !== null || requests >= PROBE_MAX_REQUESTS) return;
    if (requests > 0) await wait(PROBE_GAP_MS);
    requests += 1;
    const r = await get(`${MARKIT_BASE}/${rel}`, ua, o.fetchImpl);
    const at = {
      id,
      path: `/${rel}`,
      status: r.status,
      cause: r.cause,
      n: 0,
      oldest: null,
      newest: null,
      keysSha256: null,
      newKeys: 0,
      beforeCut: 0,
      kind,
      isBase,
    };
    results.push(at);
    if (r.status === 403 || r.status === 429) {
      abort = String(r.status);
      return;
    }
    if (r.body === null) return;
    let json;
    try {
      json = JSON.parse(r.body);
    } catch {
      abort = "non_json";
      at.cause = "parse";
      return;
    }
    const list = Array.isArray(json?.data?.items) ? json.data.items : [];
    const keys = list.map((x) => x?.documentKey).filter((k) => typeof k === "string");
    const times = list.map((x) => Date.parse(x?.date ?? "")).filter((t) => Number.isFinite(t));
    at.n = list.length;
    if (times.length > 0) {
      at.oldest = new Date(Math.min(...times)).toISOString();
      at.newest = new Date(Math.max(...times)).toISOString();
    }
    at.beforeCut = times.filter((t) => t < cut).length;
    at.keysSha256 = sha256([...new Set(keys)].sort().join("\n"));
    if (isBase) baseKeys[kind] = new Set(keys);
    else if (baseKeys[kind] !== null)
      at.newKeys = keys.filter((k) => !baseKeys[kind].has(k)).length;
  };

  await fetchOne("base_company", "company", PROBE_BASE_COMPANY, true);
  await fetchOne("base_market", "market", PROBE_BASE_MARKET, true);
  for (const v of probeVariants()) await fetchOne(v.id, v.kind, v.path, false);

  const variants = results.filter((x) => !x.isBase);
  const pass = variants.some((x) => x.beforeCut > 0 && x.newKeys > 0);
  // A baseline that did not answer leaves its variants unjudgeable: that is not a FAIL.
  const baseMissing = baseKeys.company === null || baseKeys.market === null;
  const verdict =
    abort !== null ? "ABORTED" : pass ? "PASS" : baseMissing ? "INCONCLUSIVE" : "FAIL";
  const probe = {
    verdict,
    abort: abort ?? "none",
    requests,
    cut: PROBE_CUT,
    rareType: PROBE_RARE_TYPE,
    results: results.map(({ kind: _k, isBase: _b, ...rest }) => rest),
  };
  const lines = [
    `asx-probe: verdict=${verdict} variants=${variants.length} requests=${requests} abort=${abort ?? "none"}`,
    ...results.map(
      (x) =>
        `asx-probe: ${x.id} status=${x.status} n=${x.n} oldest=${x.oldest ?? "none"} newest=${x.newest ?? "none"} new=${x.newKeys} before_cut=${x.beforeCut}`,
    ),
  ];
  return { probe, lines };
}

// D-1911: the price-sensitive back-fill. The market list stops after page 99 (a 100-page cap per query); the
// priceSensitiveOnly query is a different query, so its own 100 pages reach further back.
/** At least 3 s between deep requests of the price-sensitive walk (the probe's gap). */
export const PS_DEEP_GAP_MS = PROBE_GAP_MS; // threshold-ok: D-1911, same politeness as the probe
/** The last page asked: the per-query cap. */
export const PS_DEEP_LAST_PAGE = 99; // threshold-ok: D-1910 probe, the cap is page 99
/** At most this many deep requests in one run. */
export const PS_DEEP_MAX_REQUESTS = 100; // threshold-ok: D-1911, pages 0..99
const SYDNEY_TZ = "Australia/Sydney";
const sydneyDateFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: SYDNEY_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The Sydney calendar date (YYYY-MM-DD) of an instant; null when it is not a date. */
export function sydneyDateOf(ms) {
  return Number.isFinite(ms) ? sydneyDateFmt.format(new Date(ms)) : null;
}

/**
 * D-1911: the first Sydney trading date strictly after the Sydney date of the oldest walked item (the oldest
 * day is partial and is dropped). The fetch step has no calendar, so a trading date is a weekday; a public
 * holiday has no session, which leaves the date harmlessly early. Null when there is no oldest item.
 */
export function coveredFromOf(oldestIso) {
  const ms = Date.parse(oldestIso ?? "");
  const d = sydneyDateOf(ms);
  if (d === null) return null;
  const day = new Date(`${d}T00:00:00Z`);
  do day.setUTCDate(day.getUTCDate() + 1);
  while (day.getUTCDay() === 0 || day.getUTCDay() === 6);
  return day.toISOString().slice(0, 10);
}

/**
 * D-1911 contiguity audit of the walked pages (newest page first), pure. Over the pages: each page's oldest
 * item is at or after the next page's newest (non-increasing date across page boundaries), and no documentKey
 * repeats across pages except at a boundary instant (the oldest instant of one page equal to the newest of
 * the next). `firstGap` names the first failure; `coveredFrom` is null when nothing was walked.
 * @param {{ date?: string, documentKey?: string }[][]} pages
 * @returns {{ contiguous: boolean, firstGap: null | { page: number, reason: string }, pages: number,
 *   items: number, oldest: string | null, newest: string | null, coveredFrom: string | null }}
 */
export function contiguityAudit(pages) {
  const spans = [];
  let items = 0;
  let oldest = Number.POSITIVE_INFINITY;
  let newest = Number.NEGATIVE_INFINITY;
  for (const list of pages) {
    const times = list.map((x) => Date.parse(x?.date ?? "")).filter((t) => Number.isFinite(t));
    items += list.length;
    if (times.length === 0) {
      spans.push(null);
      continue;
    }
    const lo = Math.min(...times);
    const hi = Math.max(...times);
    spans.push({ lo, hi });
    oldest = Math.min(oldest, lo);
    newest = Math.max(newest, hi);
  }
  let firstGap = null;
  const gap = (page, reason) => {
    if (firstGap === null) firstGap = { page, reason };
  };
  const firstSeen = new Map(); // documentKey -> page index of its first sighting
  pages.forEach((list, i) => {
    if (spans[i] === null) {
      gap(i, "no_dates");
      return;
    }
    const next = spans[i + 1];
    if (next !== undefined && next !== null && spans[i].lo < next.hi) gap(i, "order");
    for (const x of list) {
      const key = x?.documentKey;
      if (typeof key !== "string") continue;
      const at = firstSeen.get(key);
      if (at === undefined) {
        firstSeen.set(key, i);
        continue;
      }
      if (at === i) continue; // a repeat inside one page is not a paging fault
      const t = Date.parse(x?.date ?? "");
      const boundary =
        at === i - 1 && spans[at] !== null && t === spans[at].lo && t === spans[i].hi;
      if (!boundary) gap(i, "duplicate");
    }
  });
  const have = Number.isFinite(oldest);
  return {
    contiguous: firstGap === null,
    firstGap,
    pages: pages.length,
    items,
    oldest: have ? new Date(oldest).toISOString() : null,
    newest: have ? new Date(newest).toISOString() : null,
    coveredFrom: have ? coveredFromOf(new Date(oldest).toISOString()) : null,
  };
}

/** Codes of the listed-companies CSV (header rows skipped). */
export function codesOf(csv) {
  const out = [];
  for (const line of csv.split(/\r?\n/)) {
    const m = /^"[^"]*","([A-Z0-9]{1,6})",/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

export async function fetchAll(o) {
  const ua = o.ua || DEFAULT_UA;
  const wait = o.sleep ?? sleep;
  const clock = o.clock ?? Date.now;
  const startedAt = clock();
  const budgetMs = o.budgetMs ?? DEFAULT_BUDGET_MS;
  const state = o.state ?? { delisted: [], consecutiveFailures: 0, wikidataEnabled: false };
  const skip = new Set(state.delisted ?? []);
  const stats = {
    requests: 0,
    failed: 0,
    feedItems: 0,
    companies: 0,
    historyItems: 0,
    causes: Object.fromEntries(CAUSES.map((c) => [c, 0])),
    parseFailures: [],
    notFound: [],
    attempted: [],
    skippedDelisted: 0,
    historyAttempted: 0,
    historyLeft: 0,
    budgetStop: false,
    companiesCause: null,
    fallback: "off",
    deepItems: 0,
    deepPages: 0,
    deepOldest: null,
    deepStop: "off",
    deepNewest: null,
    blocked: false,
    cdeepItems: 0,
    cdeepWalked: 0,
    cdeepDone: [],
    cdeepLeft: 0,
    cdeepOldest: null,
    cdeepStop: "off",
    cdeepPageSize: PER_PAGE,
    cdeepStops: { reached: 0, end: 0, no_paging: 0, error: 0, cap: 0 },
  };
  let gap = MIN_GAP_MS;
  const note = (cause) => {
    stats.causes[cause] += 1;
    if (cause !== "ok") stats.failed += 1;
  };
  const call = async (url, accept, minGap = 0) => {
    if (stats.requests > 0) await wait(Math.max(gap, minGap));
    stats.requests += 1;
    const r = await get(url, ua, o.fetchImpl, accept);
    if (r.cause === "rate_limited") gap = r.retryAfter ?? Math.min(gap * 2, MAX_GAP_MS);
    return r;
  };
  /** A JSON body that must hold `data.items`: a parse failure is recorded by hash only. */
  const json = (r, label, pick) => {
    try {
      return pick(JSON.parse(r.body));
    } catch {
      note("parse");
      stats.parseFailures.push({ code: label, sha256: sha256(r.body) });
      return undefined;
    }
  };

  // market-wide feed: pages until the window is covered
  const items = [];
  const since = o.nowMs - WINDOW_MS;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const r = await call(marketFeedUrl(page, PER_PAGE));
    if (r.body === null) {
      note(r.cause);
      break;
    }
    const list = json(r, "feed", (j) => {
      const l = j?.data?.items;
      if (!Array.isArray(l)) throw new Error("shape");
      return l;
    });
    if (list === undefined) break;
    note("ok");
    if (list.length === 0) break;
    items.push(...list);
    const oldest = Date.parse(list[list.length - 1]?.date ?? "");
    if (!(oldest > since)) break;
  }
  stats.feedItems = items.length;
  const files = { "feed.json": JSON.stringify({ data: { items } }) };
  // documentKeys the feed and the deep files already hold (the company walk leaves these out)
  const known = new Set(items.map((x) => x?.documentKey));

  // D-1904: the deep back-fill pages on past the 48 h window. It stops at the first of: an item older
  // than deepSince (reached), an empty page (end of the list), a page with nothing new (the source does
  // not page that far), a failed request, or the run budget.
  let psMeta = null;
  if (
    typeof o.deepSince === "number" &&
    Number.isFinite(o.deepSince) &&
    o.deepFilter === "price_sensitive"
  ) {
    // D-1911: the price-sensitive walk REPLACES the plain deep walk. Same stop rules as D-1904 (reached, end,
    // no_paging, a failed request, the budget) plus: page 99 inclusive is the cap, the first 403, 429 or a body
    // that is not the expected JSON (a challenge page) aborts the walk and the run (no request after it), at
    // least PS_DEEP_GAP_MS between requests, at most PS_DEEP_MAX_REQUESTS requests.
    const pages = [];
    const seen = new Set();
    const all = [];
    const deepBudget = o.budgetMs ?? DEEP_BUDGET_MS;
    stats.deepStop = "cap";
    for (
      let page = 0;
      page <= PS_DEEP_LAST_PAGE && stats.deepPages < PS_DEEP_MAX_REQUESTS;
      page += 1
    ) {
      if (clock() - startedAt >= deepBudget) {
        stats.deepStop = "budget";
        break;
      }
      const r = await call(marketFeedPsUrl(page, PER_PAGE), undefined, PS_DEEP_GAP_MS);
      stats.deepPages += 1;
      if (r.status === 403 || r.status === 429) {
        note(r.cause);
        stats.deepStop = String(r.status);
        stats.blocked = true;
        break;
      }
      if (r.body === null) {
        note(r.cause);
        stats.deepStop = r.cause;
        break;
      }
      const list = json(r, "psdeep", (j) => {
        const l = j?.data?.items;
        if (!Array.isArray(l)) throw new Error("shape");
        return l;
      });
      if (list === undefined) {
        stats.deepStop = "non_json";
        stats.blocked = true;
        break;
      }
      note("ok");
      if (list.length === 0) {
        stats.deepStop = "end";
        break;
      }
      const fresh = list.filter(
        (x) => typeof x?.documentKey === "string" && !seen.has(x.documentKey),
      );
      pages.push(list);
      for (const x of fresh) seen.add(x.documentKey);
      all.push(...fresh);
      if (page > 0 && fresh.length === 0) {
        stats.deepStop = "no_paging";
        break;
      }
      const oldest = Date.parse(list[list.length - 1]?.date ?? "");
      if (!(oldest >= o.deepSince)) {
        stats.deepStop = "reached";
        break;
      }
    }
    const audit = contiguityAudit(pages);
    stats.deepItems = all.length;
    stats.deepOldest = audit.oldest;
    stats.deepNewest = audit.newest;
    psMeta = {
      filter: "price_sensitive",
      stop: stats.deepStop,
      pages: audit.pages,
      items: all.length,
      oldest: audit.oldest,
      newest: audit.newest,
      contiguous: audit.contiguous,
      firstGap: audit.firstGap,
      coveredFrom: audit.coveredFrom,
    };
    files["psdeep-meta.json"] = JSON.stringify(psMeta);
    for (let i = 0; i * HISTORY_CHUNK < all.length; i++) {
      files[`psdeep-${String(i + 1).padStart(3, "0")}.json`] = JSON.stringify({
        data: { items: all.slice(i * HISTORY_CHUNK, (i + 1) * HISTORY_CHUNK) },
      });
    }
  } else if (typeof o.deepSince === "number" && Number.isFinite(o.deepSince)) {
    const deep = [];
    // progress is judged against the deep walk's own pages (it re-reads the feed's first pages);
    // items the 48 h feed already holds are left out of the deep files
    const inFeed = new Set(items.map((x) => x?.documentKey));
    const seen = new Set();
    const deepBudget = o.budgetMs ?? DEEP_BUDGET_MS;
    stats.deepStop = "end";
    for (let page = 0; ; page += 1) {
      if (clock() - startedAt >= deepBudget) {
        stats.deepStop = "budget";
        break;
      }
      const r = await call(marketFeedUrl(page, PER_PAGE));
      stats.deepPages += 1;
      if (r.body === null) {
        note(r.cause);
        stats.deepStop = r.cause;
        break;
      }
      const list = json(r, "deep", (j) => {
        const l = j?.data?.items;
        if (!Array.isArray(l)) throw new Error("shape");
        return l;
      });
      if (list === undefined) {
        stats.deepStop = "parse";
        break;
      }
      note("ok");
      if (list.length === 0) break;
      const fresh = list.filter(
        (x) => typeof x?.documentKey === "string" && !seen.has(x.documentKey),
      );
      for (const x of fresh) seen.add(x.documentKey);
      const novel = fresh.filter((x) => !inFeed.has(x.documentKey));
      for (const x of novel) known.add(x.documentKey);
      deep.push(...novel);
      const oldest = Date.parse(list[list.length - 1]?.date ?? "");
      if (Number.isFinite(oldest)) {
        const iso = new Date(oldest).toISOString();
        if (stats.deepOldest === null || iso < stats.deepOldest) stats.deepOldest = iso;
      }
      if (page > 0 && fresh.length === 0) {
        stats.deepStop = "no_paging";
        break;
      }
      if (!(oldest >= o.deepSince)) {
        stats.deepStop = "reached";
        break;
      }
    }
    stats.deepItems = deep.length;
    for (let i = 0; i * HISTORY_CHUNK < deep.length; i++) {
      files[`deep-${String(i + 1).padStart(3, "0")}.json`] = JSON.stringify({
        data: { items: deep.slice(i * HISTORY_CHUNK, (i + 1) * HISTORY_CHUNK) },
      });
    }
  }

  // D-1911: after a block signal (403, 429, a challenge body) in the price-sensitive walk nothing more is asked.
  const c = stats.blocked ? { cause: null, body: null } : await call(COMPANIES_URL);
  stats.companiesCause = c.cause;
  if (c.cause !== null) note(c.cause);
  const csv = c.body;
  if (csv !== null) {
    files["companies.csv"] = csv;
    stats.companies = codesOf(csv).length;
  }

  // DAT-252 (D-1791): the third failed run in a row, and only when the Owner enabled the register row.
  if (
    !stats.blocked &&
    csv === null &&
    (state.consecutiveFailures ?? 0) + 1 >= FALLBACK_AFTER_RUNS
  ) {
    if (state.wikidataEnabled === true) {
      const w = await call(WIKIDATA_URL, "application/sparql-results+json");
      stats.fallback = "requested";
      if (w.body === null) {
        note(w.cause);
        stats.fallback = "failed";
      } else {
        const conv = json(w, "wikidata", (j) => {
          const r = convert(j);
          if (!r.ok) throw new Error("shape");
          return r;
        });
        if (conv !== undefined) {
          note("ok");
          files["companies-wikidata.csv"] = conv.csv;
          stats.companies = conv.stats.written;
          stats.fallback = "ok";
        } else stats.fallback = "failed";
      }
    } else stats.fallback = "disabled";
  }

  if (o.history && csv !== null && !stats.blocked) {
    const hist = [];
    const all = codesOf(csv);
    const codes = all.filter((x) => !skip.has(x));
    stats.skippedDelisted = all.length - codes.length;
    for (let i = 0; i < codes.length; i += 1) {
      if (clock() - startedAt >= budgetMs) {
        stats.budgetStop = true;
        stats.historyLeft = codes.length - i;
        break;
      }
      const code = codes[i];
      const r = await call(companyFeedUrl(code));
      stats.historyAttempted += 1;
      stats.attempted.push(code);
      if (r.body === null) {
        note(r.cause);
        if (r.cause === "not_found") stats.notFound.push(code);
        continue;
      }
      const list = json(r, code, (j) => {
        const l = j?.data?.items;
        if (!Array.isArray(l)) throw new Error("shape");
        return l;
      });
      if (list === undefined) continue;
      note("ok");
      for (const it of list) hist.push({ ...it, symbol: code });
    }
    stats.historyItems = hist.length;
    // Chunks: the feed parser takes at most MAX_FEED_ITEMS (5000) per file (D-197).
    for (let i = 0; i * HISTORY_CHUNK < hist.length; i++) {
      const chunk = hist.slice(i * HISTORY_CHUNK, (i + 1) * HISTORY_CHUNK);
      files[`history-${String(i + 1).padStart(3, "0")}.json`] = JSON.stringify({
        data: { items: chunk },
      });
    }
  }

  // D-1909: each company's own list, paged back to a date (the market list ends after ~3.5 weeks).
  // Per code the walk stops at the first of: reached (oldest item before the date), end (an empty or
  // short page), no_paging (page > 0 brings nothing new), error (a null body or a parse failure: the
  // code is NOT done, a later run retries it) or cap. One probe rule aborts the whole walk, because
  // the first real run finds out whether the endpoint pages at all (no 50 minutes burnt on a no):
  // no_paging (the first 3 codes that asked page 1 all got nothing new there); an aborted probe marks
  // nothing done. The page size is learned: it starts at PER_PAGE, and while it is unlearned page 1 is
  // always asked after a non-empty page 0. If the first 10 answering codes never had more than 20 items
  // on page 0, the endpoint ignores itemsPerPage: the size becomes the largest page 0 seen and a page
  // shorter than that ends a code. Five failing codes in a row stop the walk too (a block). Items carry
  // `symbol: code`, as history does.
  if (
    typeof o.companyDeepSince === "number" &&
    Number.isFinite(o.companyDeepSince) &&
    !stats.blocked
  ) {
    const doneBefore = new Set(state.companyDeepDone ?? []);
    const codes =
      csv === null ? [] : codesOf(csv).filter((x) => !skip.has(x) && !doneBefore.has(x));
    const cdeep = [];
    const deepBudget = o.budgetMs ?? COMPANY_DEEP_BUDGET_MS;
    stats.cdeepStop = csv === null ? "no_list" : "done";
    let answered = 0;
    let maxPage0 = 0;
    let pageSize = PER_PAGE;
    let learned = false;
    const paged = []; // the stop reason of each code that needed page 1 (the paging probe)
    let errorRun = 0;
    walk: for (const code of codes) {
      if (clock() - startedAt >= deepBudget) {
        stats.cdeepStop = "budget";
        break;
      }
      stats.cdeepWalked += 1;
      const mine = [];
      const mineSeen = new Set();
      let stop = "cap";
      let page0 = -1;
      let askedPage1 = false;
      for (let page = 0; page < COMPANY_MAX_PAGES; page += 1) {
        if (clock() - startedAt >= deepBudget) {
          stats.cdeepStop = "budget";
          cdeep.push(...mine);
          break walk;
        }
        if (page === 1) askedPage1 = true;
        const r = await call(companyFeedPageUrl(code, page, PER_PAGE));
        if (r.body === null) {
          note(r.cause);
          stop = "error";
          break;
        }
        const list = json(r, code, (j) => {
          const l = j?.data?.items;
          if (!Array.isArray(l)) throw new Error("shape");
          return l;
        });
        if (list === undefined) {
          stop = "error";
          break;
        }
        note("ok");
        if (page === 0) page0 = list.length;
        if (list.length === 0) {
          stop = "end";
          break;
        }
        const fresh = list.filter(
          (x) => typeof x?.documentKey === "string" && !mineSeen.has(x.documentKey),
        );
        if (page > 0 && fresh.length === 0) {
          stop = "no_paging";
          break;
        }
        for (const x of fresh) mineSeen.add(x.documentKey);
        mine.push(
          ...fresh.filter((x) => !known.has(x.documentKey)).map((x) => ({ ...x, symbol: code })),
        );
        const oldest = Date.parse(list[list.length - 1]?.date ?? "");
        if (Number.isFinite(oldest)) {
          const iso = new Date(oldest).toISOString();
          if (stats.cdeepOldest === null || iso < stats.cdeepOldest) stats.cdeepOldest = iso;
        }
        if (!(oldest >= o.companyDeepSince)) {
          stop = "reached";
          break;
        }
        // Before the size is learned, a later page is short only against this code's own page 0
        // (an endpoint that serves 5 a page must not end every probe code at page 1).
        const short = learned
          ? list.length < pageSize
          : page > 0 && list.length < Math.min(pageSize, page0);
        if (short) {
          stop = "end";
          break;
        }
      }
      cdeep.push(...mine);
      stats.cdeepStops[stop] += 1;
      if (stop === "error") {
        errorRun += 1;
        if (errorRun >= MAX_ERROR_RUN) {
          stats.cdeepStop = "errors";
          break;
        }
        continue;
      }
      errorRun = 0;
      stats.cdeepDone.push(code);
      answered += 1;
      maxPage0 = Math.max(maxPage0, page0);
      if (askedPage1) paged.push(stop);
      if (paged.length === PROBE_PAGED_CODES && paged.every((x) => x === "no_paging")) {
        stats.cdeepStop = "no_paging";
        break;
      }
      if (answered === PROBE_ANSWERED_CODES) {
        learned = true;
        if (maxPage0 <= PROBE_MIN_ITEMS && maxPage0 > 0) pageSize = maxPage0;
        stats.cdeepPageSize = pageSize;
      }
    }
    // The probe's own codes were judged by an endpoint that does not page: they stay undone.
    if (stats.cdeepStop === "no_paging") {
      stats.cdeepDone = [];
    }
    stats.cdeepLeft = codes.length - stats.cdeepDone.length;
    stats.cdeepItems = cdeep.length;
    for (let i = 0; i * HISTORY_CHUNK < cdeep.length; i++) {
      files[`cdeep-${String(i + 1).padStart(3, "0")}.json`] = JSON.stringify({
        data: { items: cdeep.slice(i * HISTORY_CHUNK, (i + 1) * HISTORY_CHUNK) },
      });
    }
  }
  // Counts and codes only: what the store step needs for code_history and source_fetch_status.
  files["fetch-status.json"] = JSON.stringify({
    companiesCause: stats.companiesCause,
    causes: stats.causes,
    notFound: stats.notFound,
    attempted: stats.attempted,
    historyAttempted: stats.historyAttempted,
    historyRan: o.history === true && csv !== null,
    fallback: stats.fallback,
    deep: {
      items: stats.deepItems,
      pages: stats.deepPages,
      oldest: stats.deepOldest,
      stop: stats.deepStop,
    },
    ...(typeof o.companyDeepSince === "number" && Number.isFinite(o.companyDeepSince)
      ? {
          companyDeep: {
            since: new Date(o.companyDeepSince).toISOString().slice(0, 10),
            codesWalked: stats.cdeepWalked,
            codesDone: stats.cdeepDone,
            codesLeft: stats.cdeepLeft,
            items: stats.cdeepItems,
            oldest: stats.cdeepOldest,
            stop: stats.cdeepStop,
            perCodeStops: stats.cdeepStops,
          },
        }
      : {}),
  });
  return { files, stats, psMeta };
}

function readState(file) {
  if (!file || !existsSync(file)) return undefined;
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    return {
      delisted: Array.isArray(j.delisted) ? j.delisted.filter((x) => typeof x === "string") : [],
      consecutiveFailures: Number.isInteger(j.consecutiveFailures) ? j.consecutiveFailures : 0,
      wikidataEnabled: j.wikidataEnabled === true,
      companyDeepDone: Array.isArray(j.companyDeepDone)
        ? j.companyDeepDone.filter((x) => typeof x === "string")
        : [],
    };
  } catch {
    return undefined;
  }
}

/** The command line. `deps` (fetchImpl, sleep) exist for the tests, which never touch the network. */
export async function main(argv, deps = {}) {
  const i = argv.indexOf("--out-dir");
  const dir = i >= 0 ? argv[i + 1] : null;
  if (argv.includes("--ann-probe")) {
    if (!dir) {
      console.log("asx-probe: failed (usage: --ann-probe --out-dir <dir>)");
      return 2;
    }
    const { probe, lines } = await runAnnProbe({
      fetchImpl: deps.fetchImpl,
      sleep: deps.sleep,
      ua: process.env.ASX_USER_AGENT,
    });
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "probe.json"), JSON.stringify(probe, null, 2));
    for (const l of lines) console.log(l);
    return 0;
  }
  if (!dir) {
    console.log(
      "asx-fetch: failed (usage: --out-dir <dir> [--history] [--deep-since YYYY-MM-DD] [--company-deep-since YYYY-MM-DD] [--state <file>])",
    );
    return 2;
  }
  if (argv.filter((x) => x === "--deep-since").length > 1) {
    // D-1911: deep_since and ps_backfill_since together name two walks; the run asks for one
    console.log(
      "asx-fetch: failed (--deep-since given twice: use deep_since or ps_backfill_since)",
    );
    return 2;
  }
  const ds = argv.indexOf("--deep-since");
  const deepText = ds >= 0 ? (argv[ds + 1] ?? "") : null;
  const deepSince = deepText === null ? undefined : Date.parse(`${deepText}T00:00:00Z`);
  if (deepText !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(deepText) || !Number.isFinite(deepSince))) {
    console.log("asx-fetch: failed (bad --deep-since)");
    return 2;
  }
  // D-1911: the only filter is price_sensitive, and only with --deep-since
  const df = argv.indexOf("--deep-filter");
  const deepFilter = df >= 0 ? (argv[df + 1] ?? "") : undefined;
  if (deepFilter !== undefined && (deepFilter !== "price_sensitive" || deepText === null)) {
    console.log("asx-fetch: failed (--deep-filter price_sensitive needs --deep-since)");
    return 2;
  }
  const cs = argv.indexOf("--company-deep-since");
  const cdeepText = cs >= 0 ? (argv[cs + 1] ?? "") : null;
  const companyDeepSince = cdeepText === null ? undefined : Date.parse(`${cdeepText}T00:00:00Z`);
  if (
    cdeepText !== null &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(cdeepText) || !Number.isFinite(companyDeepSince))
  ) {
    console.log("asx-fetch: failed (bad --company-deep-since)");
    return 2;
  }
  const s = argv.indexOf("--state");
  const budget = Number(process.env.ASX_FETCH_BUDGET_MS);
  const { files, stats, psMeta } = await fetchAll({
    nowMs: Date.now(),
    history: argv.includes("--history"),
    ua: process.env.ASX_USER_AGENT,
    state: readState(s >= 0 ? argv[s + 1] : undefined),
    budgetMs: Number.isFinite(budget) && budget > 0 ? budget : undefined,
    deepSince,
    deepFilter,
    companyDeepSince,
    fetchImpl: deps.fetchImpl,
    sleep: deps.sleep,
  });
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  const c = stats.causes;
  console.log(
    `asx-fetch: requests=${stats.requests} failed=${stats.failed} feed_items=${stats.feedItems}` +
      ` companies=${stats.companies} history_items=${stats.historyItems}` +
      ` causes=ok:${c.ok},not_found:${c.not_found},rate_limited:${c.rate_limited},` +
      `server_error:${c.server_error},network:${c.network},parse:${c.parse}` +
      ` skipped_delisted=${stats.skippedDelisted} budget_stop=${stats.budgetStop}` +
      ` history_left=${stats.historyLeft} fallback=${stats.fallback}` +
      (deepSince === undefined
        ? ""
        : ` deep_items=${stats.deepItems} deep_pages=${stats.deepPages} deep_oldest=${stats.deepOldest ?? "none"} deep_stop=${stats.deepStop}`) +
      (companyDeepSince === undefined
        ? ""
        : ` cdeep_items=${stats.cdeepItems} cdeep_codes=${stats.cdeepWalked} cdeep_left=${stats.cdeepLeft} cdeep_oldest=${stats.cdeepOldest ?? "none"} cdeep_stop=${stats.cdeepStop} cdeep_page_size=${stats.cdeepPageSize}`),
  );
  if (psMeta !== null) {
    console.log(
      `asx-psdeep: stop=${psMeta.stop} pages=${psMeta.pages} items=${psMeta.items} oldest=${psMeta.oldest ?? "none"} newest=${psMeta.newest ?? "none"}`,
    );
    console.log(
      `asx-psdeep: contiguous=${psMeta.contiguous} covered_from=${psMeta.coveredFrom ?? "none"} first_gap=${psMeta.firstGap === null ? "none" : `page${psMeta.firstGap.page}:${psMeta.firstGap.reason}`}`,
    );
  }
  if (stats.cdeepStop === "no_paging") {
    console.log(
      `asx-fetch: PROBE RESULT the company endpoint does not page (no_paging); company deep walk aborted`,
    );
  }
  if (stats.parseFailures.length > 0) {
    console.log(`asx-fetch: parse_failures=${JSON.stringify(stats.parseFailures)}`);
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
