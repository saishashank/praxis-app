// D-1910: the archive probe (Wayback CDX + Common Crawl). Only the injectable fetchImpl is used: no test
// contacts any host, ASX or archive.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import {
  ARCHIVE_MAX_REQUESTS,
  CC_COLLINFO,
  WAYBACK_CDX,
  main,
  pickCcHits,
  pickCollections,
  pickWaybackCaptures,
  runArchiveProbe,
  warcJsonBody,
} from "./archive-probe.mjs";

const ORIG =
  "https://asx.api.markitdigital.com/asx-research/1.0/markets/announcements?page=0&itemsPerPage=100";
const listBody = (iso) =>
  JSON.stringify({ data: { items: [{ documentKey: `k-${iso}`, date: iso, headline: "h" }] } });
const ts = (mm, dd = "10") => `2026${mm}${dd}120000`;
const cdxRows = (months, status = "200") => [
  ["timestamp", "original", "statuscode", "mimetype"],
  ...months.map((mm) => [ts(mm), ORIG, status, "application/json"]),
];
const res = (data, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  text: async () => (typeof data === "string" ? data : data.toString("utf8")),
  arrayBuffer: async () => {
    const b = typeof data === "string" ? Buffer.from(data) : data;
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  },
});
/** A gzip WARC response member holding an HTTP response with a JSON body. */
const warcMember = (json) =>
  gzipSync(
    Buffer.from(
      "WARC/1.0\r\nWARC-Type: response\r\n\r\nHTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n" +
        json,
    ),
  );

/** route(url, init) -> Response-like | undefined; records every call. */
function fake(route) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const r = route(url, init);
    if (r === undefined) return res("", 404);
    return r;
  };
  return { impl, calls };
}
const run = (f, extra = {}, sleeps = []) =>
  runArchiveProbe({
    fetchImpl: f.impl,
    sleep: async (ms) => void sleeps.push(ms),
    ...extra,
  });

test("CDX parse picks the newest status-200 capture per month, Jan - Nov only", () => {
  const rows = [
    ["timestamp", "original", "statuscode", "mimetype"],
    ["20260305000000", ORIG, "200", "application/json"],
    ["20260320000000", ORIG, "200", "application/json"],
    ["20260322000000", ORIG, "404", "application/json"],
    ["20260401000000", ORIG, "301", "text/html"],
    ["20261201000000", ORIG, "200", "application/json"],
    ["20251231000000", ORIG, "200", "application/json"],
    "junk",
  ];
  const m = pickWaybackCaptures(JSON.stringify(rows));
  assert.deepEqual([...m.keys()], ["2026-03"]);
  assert.equal(m.get("2026-03").timestamp, "20260320000000");
  assert.equal(pickWaybackCaptures("not json").size, 0);
});

test("Wayback id_ fetch: the raw capture is parsed and its dates are read from item.date", async () => {
  const f = fake((u) => {
    if (u === WAYBACK_CDX) return res(JSON.stringify(cdxRows(["03"])));
    if (u === `https://web.archive.org/web/${ts("03")}id_/${ORIG}`)
      return res(listBody("2026-03-12T01:00:00Z"));
    return undefined;
  });
  const { archive } = await run(f);
  const m = archive.results.find((r) => r.month === "2026-03");
  assert.equal(m.source, "wayback");
  assert.equal(m.items, 1);
  assert.equal(m.oldest, "2026-03-12T01:00:00.000Z");
  assert.ok(f.calls.some((c) => c.url.includes("id_/")));
});

test("a capture whose items are outside the month does not count", async () => {
  const f = fake((u) =>
    u === WAYBACK_CDX
      ? res(JSON.stringify(cdxRows(["03"])))
      : u.includes("id_/")
        ? res(listBody("2026-06-12T01:00:00Z"))
        : undefined,
  );
  const { archive } = await run(f);
  assert.equal(archive.months, 0);
});

test("a Common Crawl range fetch with a gzip WARC member", async () => {
  const member = warcMember(listBody("2026-02-10T02:00:00Z"));
  assert.equal(warcJsonBody(member), listBody("2026-02-10T02:00:00Z"));
  const f = fake((u, init) => {
    if (u === WAYBACK_CDX) return res("[]");
    if (u === CC_COLLINFO)
      return res(
        JSON.stringify([
          {
            id: "CC-MAIN-2026-08",
            "cdx-api": "https://index.commoncrawl.org/CC-MAIN-2026-08-index",
            from: "2026-02-01T00:00:00",
            to: "2026-02-15T00:00:00",
          },
          {
            id: "CC-MAIN-2025-50",
            "cdx-api": "https://index.commoncrawl.org/CC-MAIN-2025-50-index",
          },
        ]),
      );
    if (
      u.startsWith(
        "https://index.commoncrawl.org/CC-MAIN-2026-08-index?url=asx.api.markitdigital.com/asx-research/1.0/*",
      )
    ) {
      assert.ok(u.endsWith("&output=json&limit=50"));
      return res(
        JSON.stringify({
          url: ORIG,
          timestamp: ts("02"),
          status: "200",
          filename: "crawl-data/x.warc.gz",
          offset: "1000",
          length: String(member.length),
        }) + "\n",
      );
    }
    if (u === "https://data.commoncrawl.org/crawl-data/x.warc.gz") {
      assert.equal(init.headers.range, `bytes=1000-${999 + member.length}`);
      return res(member, 206);
    }
    return undefined;
  });
  const { archive } = await run(f);
  const m = archive.results.find((r) => r.month === "2026-02");
  assert.equal(m.source, "cc");
  assert.equal(m.newest, "2026-02-10T02:00:00.000Z");
  assert.ok(!f.calls.some((c) => c.url.includes("CC-MAIN-2025")));
  assert.deepEqual(
    pickCollections(JSON.stringify([{ id: "CC-MAIN-2026-08", "cdx-api": "x" }])).length,
    1,
  );
  assert.equal(pickCcHits("garbage\n").size, 0);
});

/** An archive world that has 6 or 5 Wayback months. */
const world = (months) =>
  fake((u) => {
    if (u === WAYBACK_CDX) return res(JSON.stringify(cdxRows(months)));
    const m = /web\/2026(\d{2})\d{2}120000id_/.exec(u);
    if (m) return res(listBody(`2026-${m[1]}-12T01:00:00Z`));
    if (u === CC_COLLINFO) return res("[]");
    return undefined;
  });

test("PASS at 6 of 11 months", async () => {
  const { archive, lines } = await run(world(["01", "02", "03", "04", "05", "06"]));
  assert.equal(archive.verdict, "PASS");
  assert.match(lines[0], /^asx-archive: verdict=PASS months=6\/11 requests=\d+$/);
  assert.match(lines[1], /^asx-archive: 2026-01 source=wayback items=1 oldest=2026-01-12/);
  assert.match(lines[11], /^asx-archive: 2026-11 source=none items=0 oldest=none newest=none$/);
});

test("FAIL at 5 of 11 months", async () => {
  const { archive } = await run(world(["01", "02", "03", "04", "05"]));
  assert.equal(archive.verdict, "FAIL");
  assert.equal(archive.months, 5);
});

test("the request cap stops the run", async () => {
  assert.equal(ARCHIVE_MAX_REQUESTS, 200);
  const f = world(["01", "02", "03", "04", "05", "06", "07", "08"]);
  const { archive } = await run(f, { maxRequests: 4 });
  assert.equal(archive.requests, 4);
  assert.equal(f.calls.length, 4);
});

test("three failures in a row stop that archive", async () => {
  const f = fake((u) => {
    if (u === WAYBACK_CDX)
      return res(JSON.stringify(cdxRows(["01", "02", "03", "04", "05", "06"])));
    if (u.includes("id_/")) return res("", 503);
    if (u === CC_COLLINFO) return res("[]");
    return undefined;
  });
  const { archive } = await run(f);
  assert.equal(f.calls.filter((c) => c.url.includes("id_/")).length, 3);
  assert.equal(archive.verdict, "FAIL");
  // the other archive is still tried
  assert.ok(f.calls.some((c) => c.url === CC_COLLINFO));
});

test("a 429 waits for Retry-After and counts as a failure", async () => {
  const sleeps = [];
  const f = fake((u) => (u === WAYBACK_CDX ? res("", 429, { "retry-after": "7" }) : res("[]")));
  await run(f, {}, sleeps);
  assert.ok(sleeps.includes(7000));
});

test("at least 1 s between requests", async () => {
  const sleeps = [];
  const f = world(["01", "02"]);
  await run(f, {}, sleeps);
  assert.equal(sleeps.filter((ms) => ms >= 1000).length, f.calls.length - 1);
});

test("malformed JSON is skipped", async () => {
  const f = fake((u) => {
    if (u === WAYBACK_CDX) return res(JSON.stringify(cdxRows(["01", "02"])));
    if (u.includes("20260110120000id_/")) return res("<html>not json</html>");
    if (u.includes("20260210120000id_/")) return res(listBody("2026-02-12T01:00:00Z"));
    if (u === CC_COLLINFO) return res("{broken");
    return undefined;
  });
  const { archive } = await run(f);
  assert.equal(archive.months, 1);
  assert.equal(archive.results[0].source, "none");
  assert.equal(archive.results[1].source, "wayback");
  assert.equal(pickWaybackCaptures("{bad").size, 0);
});

test("writes only archive.json and never contacts an ASX host", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "archive-"));
  const f = world(["01", "02", "03", "04", "05", "06"]);
  const orig = console.log;
  console.log = () => {};
  try {
    const code = await main(["--out-dir", path.join(dir, "asx")], {
      fetchImpl: f.impl,
      sleep: async () => {},
    });
    assert.equal(code, 0);
  } finally {
    console.log = orig;
  }
  try {
    assert.deepEqual(readdirSync(path.join(dir, "asx")), ["archive.json"]);
    const hosts = new Set(f.calls.map((c) => new URL(c.url).hostname));
    assert.ok([...hosts].every((h) => !/asx.com.au$|markitdigital.com$/.test(h)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
