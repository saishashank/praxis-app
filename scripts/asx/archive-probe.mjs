// D-1910: the archive probe. Contacts NO ASX host: it asks the Wayback Machine's CDX index and Common
// Crawl whether either holds captures of the Markit announcement list for Jan - Nov 2026, from a GitHub
// run of at most 200 requests, and stores nothing (it writes archive.json into --out-dir only).
//   node scripts/asx/archive-probe.mjs --out-dir <dir>
// Wayback: the CDX index for asx.api.markitdigital.com/asx-research/1.0/markets/announcements*, then for
// at most one status-200 capture per month (the newest of that month) the raw body (`<ts>id_/<url>`).
// Common Crawl: collinfo.json, then for each 2026 collection with a crawl in Jan - Nov (at most 12) the
// CDX index of asx.api.markitdigital.com/asx-research/1.0/*, then for at most one hit per month (only
// the months the Wayback left open) the WARC record by byte range, gunzipped, WARC and HTTP headers
// stripped. A month counts when a parseable list body (`data.items`) holds an item whose publish time
// (`item.date`) is inside that month. PASS: at least 6 of the 11 months. Hard cap of 200 requests,
// at least 1 s apart, 20 s timeout each; 429 honours Retry-After; an archive is dropped after 3
// failed requests in a row. Pure node (fetch, zlib), no dependency.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export const ARCHIVE_MAX_REQUESTS = 200; // threshold-ok: D-1910, hard cap of one run
export const ARCHIVE_GAP_MS = 1000; // threshold-ok: D-1910, at least 1 s between requests
export const ARCHIVE_TIMEOUT_MS = 20_000; // threshold-ok: D-1910, 20 s per request
export const ARCHIVE_PASS_MONTHS = 6; // threshold-ok: D-1910, 6 of the 11 months
export const MAX_FAIL_RUN = 3; // threshold-ok: D-1910, three failures in a row stop an archive
export const MAX_CC_COLLECTIONS = 12; // threshold-ok: D-1910
const MAX_RETRY_AFTER_MS = 60_000; // threshold-ok: Retry-After capped at 60 s, as asx-fetch
const MONTHS = Array.from({ length: 11 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`);
const UA = "praxis-research/1.0 (personal, non-commercial; archive probe)";

export const WAYBACK_CDX =
  "https://web.archive.org/cdx/search/cdx?url=asx.api.markitdigital.com/asx-research/1.0/markets/announcements*&from=20260101&to=20261124&output=json&limit=500&fl=timestamp,original,statuscode,mimetype";
export const CC_COLLINFO = "https://index.commoncrawl.org/collinfo.json";
const CC_DATA = "https://data.commoncrawl.org/";
const CC_QUERY = "url=asx.api.markitdigital.com/asx-research/1.0/*&output=json&limit=50";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** "2026-03" for a 14-digit CDX timestamp (YYYYMMDDhhmmss), else null. */
export const monthOfTs = (ts) => {
  const m = /^(\d{4})(\d{2})\d{2}/.exec(String(ts ?? ""));
  return m === null ? null : `${m[1]}-${m[2]}`;
};

/**
 * Wayback CDX rows (`output=json`: an array of arrays whose first row is the header) to one capture per
 * month: status 200 only, the newest in that month, months Jan - Nov 2026 only. Never throws.
 * @returns {Map<string, { timestamp: string, original: string }>}
 */
export function pickWaybackCaptures(text) {
  const out = new Map();
  let rows;
  try {
    rows = JSON.parse(text);
  } catch {
    return out;
  }
  if (!Array.isArray(rows)) return out;
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 3) continue;
    const [timestamp, original, statuscode] = r;
    const month = monthOfTs(timestamp);
    if (month === null || !MONTHS.includes(month)) continue;
    if (String(statuscode) !== "200" || typeof original !== "string") continue;
    const have = out.get(month);
    if (have === undefined || String(timestamp) > have.timestamp) {
      out.set(month, { timestamp: String(timestamp), original });
    }
  }
  return out;
}

/** Common Crawl CDX lines (one JSON object per line) to one status-200 hit per month, newest first. */
export function pickCcHits(text, into = new Map()) {
  for (const line of String(text).split(/\r?\n/)) {
    if (line.trim() === "") continue;
    let h;
    try {
      h = JSON.parse(line);
    } catch {
      continue;
    }
    const month = monthOfTs(h?.timestamp);
    if (month === null || !MONTHS.includes(month)) continue;
    if (String(h.status) !== "200" || typeof h.filename !== "string") continue;
    if (typeof h.url !== "string" || !h.url.includes("announcements")) continue;
    const offset = Number(h.offset);
    const length = Number(h.length);
    if (!Number.isInteger(offset) || !Number.isInteger(length) || length <= 0) continue;
    const have = into.get(month);
    if (have === undefined || String(h.timestamp) > have.timestamp) {
      into.set(month, { timestamp: String(h.timestamp), filename: h.filename, offset, length });
    }
  }
  return into;
}

/** The 2026 collections with a crawl in Jan - Nov 2026, at most MAX_CC_COLLECTIONS, oldest first. */
export function pickCollections(text) {
  let list;
  try {
    list = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const lo = Date.parse("2026-01-01T00:00:00Z");
  const hi = Date.parse("2026-12-01T00:00:00Z");
  return list
    .filter(
      (c) => typeof c?.id === "string" && /-2026-/.test(c.id) && typeof c["cdx-api"] === "string",
    )
    .filter((c) => {
      const from = Date.parse(c.from ?? "");
      const to = Date.parse(c.to ?? "");
      if (!Number.isFinite(from) && !Number.isFinite(to)) return true;
      return (Number.isFinite(to) ? to : from) >= lo && (Number.isFinite(from) ? from : to) < hi;
    })
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, MAX_CC_COLLECTIONS);
}

/** The JSON body of one gzip WARC member: WARC headers, HTTP headers and any content-encoding gzip stripped. */
export function warcJsonBody(buf) {
  const raw = gunzipSync(buf).toString("latin1");
  const w = raw.indexOf("\r\n\r\n");
  if (w < 0) throw new Error("warc");
  const rest = raw.slice(w + 4);
  const h = rest.indexOf("\r\n\r\n");
  if (h < 0) throw new Error("http");
  const head = rest.slice(0, h).toLowerCase();
  let body = Buffer.from(rest.slice(h + 4), "latin1");
  if (/content-encoding:\s*gzip/.test(head)) body = gunzipSync(body);
  return body.toString("utf8");
}

/** Items of a list body (`data.items`) with their publish times; null when it is not such a body. */
export function listOf(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const items = j?.data?.items;
  if (!Array.isArray(items)) return null;
  const times = items.map((x) => Date.parse(x?.date ?? "")).filter((t) => Number.isFinite(t));
  return { n: items.length, times };
}

/**
 * @param {{ fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>, maxRequests?: number }} o
 * @returns {Promise<{ archive: object, lines: string[] }>}
 */
export async function runArchiveProbe(o = {}) {
  const f = o.fetchImpl ?? fetch;
  const wait = o.sleep ?? sleep;
  const cap = o.maxRequests ?? ARCHIVE_MAX_REQUESTS;
  let requests = 0;
  const fails = { wayback: 0, cc: 0 };
  const month = Object.fromEntries(
    MONTHS.map((m) => [m, { month: m, source: "none", items: 0, oldest: null, newest: null }]),
  );
  const open = (m) => month[m].source === "none";

  /** One polite request for `who`; null when the cap is spent, the archive is dropped, or it failed. */
  const req = async (who, url, { headers = {}, binary = false } = {}) => {
    if (requests >= cap || fails[who] >= MAX_FAIL_RUN) return null;
    if (requests > 0) await wait(ARCHIVE_GAP_MS);
    requests += 1;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ARCHIVE_TIMEOUT_MS);
    try {
      const res = await f(url, { headers: { "user-agent": UA, ...headers }, signal: ctl.signal });
      const status = res.status ?? (res.ok ? 200 : 0);
      if (status === 404) return { status, data: binary ? Buffer.alloc(0) : "" };
      if (status < 200 || status >= 300) {
        fails[who] += 1;
        if (status === 429) {
          const ra = /^\d{1,6}$/.test(String(res.headers?.get?.("retry-after") ?? "").trim())
            ? Math.min(Number(res.headers.get("retry-after")) * 1000, MAX_RETRY_AFTER_MS)
            : ARCHIVE_GAP_MS * 2;
          await wait(ra);
        }
        return null;
      }
      const data = binary ? Buffer.from(await res.arrayBuffer()) : await res.text();
      fails[who] = 0;
      return { status, data };
    } catch {
      fails[who] += 1;
      return null;
    } finally {
      clearTimeout(t);
    }
  };

  /** Records the month when the body is a parseable list with an item published inside it. */
  const credit = (m, source, text) => {
    const l = listOf(text);
    if (l === null) return false;
    const inMonth = l.times.filter((t) => new Date(t).toISOString().slice(0, 7) === m);
    if (inMonth.length === 0) return false;
    month[m] = {
      month: m,
      source,
      items: l.n,
      oldest: new Date(Math.min(...l.times)).toISOString(),
      newest: new Date(Math.max(...l.times)).toISOString(),
    };
    return true;
  };

  // Wayback
  const cdx = await req("wayback", WAYBACK_CDX);
  if (cdx !== null) {
    const caps = pickWaybackCaptures(cdx.data);
    for (const m of MONTHS) {
      const c = caps.get(m);
      if (c === undefined) continue;
      const r = await req("wayback", `https://web.archive.org/web/${c.timestamp}id_/${c.original}`);
      if (r !== null) credit(m, "wayback", r.data);
    }
  }

  // Common Crawl, for the months the Wayback left open
  if (MONTHS.some(open)) {
    const info = await req("cc", CC_COLLINFO);
    if (info !== null) {
      const hits = new Map();
      for (const c of pickCollections(info.data)) {
        const r = await req("cc", `${c["cdx-api"]}?${CC_QUERY}`);
        if (r !== null) pickCcHits(r.data, hits);
      }
      for (const m of MONTHS) {
        const h = hits.get(m);
        if (h === undefined || !open(m)) continue;
        const r = await req("cc", `${CC_DATA}${h.filename}`, {
          headers: { range: `bytes=${h.offset}-${h.offset + h.length - 1}` },
          binary: true,
        });
        if (r === null) continue;
        let text;
        try {
          text = warcJsonBody(r.data);
        } catch {
          continue;
        }
        credit(m, "cc", text);
      }
    }
  }

  const k = MONTHS.filter((m) => !open(m)).length;
  const verdict = k >= ARCHIVE_PASS_MONTHS ? "PASS" : "FAIL";
  const archive = {
    verdict,
    months: k,
    of: MONTHS.length,
    requests,
    results: MONTHS.map((m) => month[m]),
  };
  const lines = [
    `asx-archive: verdict=${verdict} months=${k}/${MONTHS.length} requests=${requests}`,
    ...MONTHS.map((m) => {
      const x = month[m];
      return `asx-archive: ${m} source=${x.source} items=${x.items} oldest=${x.oldest ?? "none"} newest=${x.newest ?? "none"}`;
    }),
  ];
  return { archive, lines };
}

/** The command line. `deps` (fetchImpl, sleep) exist for the tests, which never touch the network. */
export async function main(argv, deps = {}) {
  const i = argv.indexOf("--out-dir");
  const dir = i >= 0 ? argv[i + 1] : null;
  if (!dir) {
    console.log("asx-archive: failed (usage: --out-dir <dir>)");
    return 2;
  }
  const { archive, lines } = await runArchiveProbe({
    fetchImpl: deps.fetchImpl,
    sleep: deps.sleep,
    maxRequests: deps.maxRequests,
  });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "archive.json"), JSON.stringify(archive, null, 2));
  for (const l of lines) console.log(l);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
