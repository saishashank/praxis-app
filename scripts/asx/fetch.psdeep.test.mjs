// D-1911: the price-sensitive back-fill (--deep-since X --deep-filter price_sensitive). Only the injectable
// fetchImpl is used: no test ever contacts an ASX host.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  PS_DEEP_GAP_MS,
  PS_DEEP_LAST_PAGE,
  PS_DEEP_MAX_REQUESTS,
  contiguityAudit,
  coveredFromOf,
  fetchAll,
  main,
} from "./fetch.mjs";

const NOW = Date.parse("2026-12-19T06:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CSV = 'x\n\nCompany name,ASX code,GICS industry group\n"ZED A LTD","ZZA","Materials"\n';
const body = (items) => JSON.stringify({ data: { items } });
/** Page p of the filtered list: two items, 2 hours apart, strictly older with p. */
const psItem = (p, i) => ({
  symbol: "ZZA",
  date: new Date(NOW - 3 * DAY - (p * 2 + i) * HOUR).toISOString(),
  documentKey: `2924-0${String(3200000 + p * 2 + i)}-X`,
  headline: `ps${p}.${i}`,
  isPriceSensitive: true,
});
const psPage = (p) => body([psItem(p, 0), psItem(p, 1)]);
const isPs = (url) => url.includes("priceSensitiveOnly=true");
const pageOf = (url) => Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? "-1");

/** reply(url, page) -> string body | { status } | undefined for the csv; records every url. */
function fake(reply) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    if (url.endsWith(".csv")) return { ok: true, status: 200, text: async () => CSV };
    const r = reply(url, pageOf(url));
    if (typeof r === "object") {
      return { ok: false, status: r.status, text: async () => "", headers: new Headers() };
    }
    return { ok: true, status: 200, text: async () => r, headers: new Headers() };
  };
  return { impl, calls };
}
// the plain 48 h feed answers one old page, so it stops at once
const plainFeed = body([{ ...psItem(500, 0), date: new Date(NOW - 100 * DAY).toISOString() }]);
const answer = (ps) => (url, p) => (isPs(url) ? ps(p) : plainFeed);

const run = (f, since, extra = {}) =>
  fetchAll({
    nowMs: NOW,
    fetchImpl: f.impl,
    sleep: async () => {},
    deepSince: since,
    deepFilter: "price_sensitive",
    ...extra,
  });

test("every deep page asks priceSensitiveOnly=true; the feed does not; files are psdeep-NNN", async () => {
  const f = fake(answer((p) => psPage(p)));
  const r = await run(f, NOW - 3 * DAY - 10 * HOUR);
  const deepCalls = f.calls.filter(isPs);
  assert.ok(deepCalls.length >= 3);
  assert.ok(
    deepCalls.every((u) =>
      /markets\/announcements\?page=\d+&itemsPerPage=100&priceSensitiveOnly=true$/.test(u),
    ),
  );
  assert.ok(f.calls.filter((u) => u.includes("/markets/announcements") && !isPs(u)).length >= 1);
  assert.equal(r.stats.deepStop, "reached");
  assert.ok("psdeep-001.json" in r.files);
  assert.ok("psdeep-meta.json" in r.files);
  assert.ok(!Object.keys(r.files).some((n) => n.startsWith("deep-")));
  const meta = JSON.parse(r.files["psdeep-meta.json"]);
  assert.equal(meta.contiguous, true);
  assert.equal(meta.filter, "price_sensitive");
});

test("stops at page 99 inclusive (cap) and never asks page 100; at most 100 deep requests", async () => {
  const f = fake(answer((p) => psPage(p)));
  const r = await run(f, NOW - 400 * DAY);
  const pages = f.calls.filter(isPs).map(pageOf);
  assert.equal(r.stats.deepStop, "cap");
  assert.equal(PS_DEEP_LAST_PAGE, 99);
  assert.equal(PS_DEEP_MAX_REQUESTS, 100);
  assert.equal(Math.max(...pages), 99);
  assert.equal(pages.length, 100);
  assert.equal(r.psMeta.stop, "cap");
  assert.equal(r.psMeta.pages, 100);
});

for (const [name, reply, stop] of [
  ["403", () => ({ status: 403 }), "403"],
  ["429", () => ({ status: 429 }), "429"],
  ["a challenge page (not JSON)", () => "<html>Access denied</html>", "non_json"],
]) {
  test(`aborts on ${name}: no request after it, not even the company list`, async () => {
    const f = fake(answer((p) => (p < 2 ? psPage(p) : reply())));
    const r = await run(f, NOW - 400 * DAY, { history: true, companyDeepSince: NOW - 400 * DAY });
    const deepCalls = f.calls.filter(isPs);
    assert.equal(deepCalls.length, 3);
    assert.equal(f.calls.at(-1), deepCalls[2]);
    assert.ok(!f.calls.some((u) => u.endsWith(".csv")));
    assert.equal(r.stats.deepStop, stop);
    assert.equal(r.psMeta.stop, stop);
    assert.equal(r.psMeta.contiguous, true); // the two good pages are kept
    assert.equal(r.psMeta.pages, 2);
  });
}

test("at least 3 s between deep requests", async () => {
  const sleeps = [];
  const f = fake(answer((p) => psPage(p)));
  await run(f, NOW - 3 * DAY - 10 * HOUR, { sleep: async (ms) => void sleeps.push(ms) });
  const deepRequests = f.calls.filter(isPs).length;
  assert.ok(PS_DEEP_GAP_MS >= 3000);
  // one wait before every request after the first; all those before a deep request are >= 3 s
  assert.equal(sleeps.filter((ms) => ms >= 3000).length, deepRequests);
});

test("a plain deep walk is unchanged without the filter", async () => {
  const f = fake((url) => (isPs(url) ? psPage(0) : plainFeed));
  const r = await fetchAll({
    nowMs: NOW,
    fetchImpl: f.impl,
    sleep: async () => {},
    deepSince: NOW - 400 * DAY,
  });
  assert.ok(!f.calls.some(isPs));
  assert.equal(r.psMeta, null);
  assert.ok(!("psdeep-meta.json" in r.files));
});

const it = (key, iso) => ({ documentKey: key, date: iso });

test("contiguity: ordered pages with a duplicate only at the boundary instant pass", () => {
  const a = [it("a", "2026-08-25T05:00:00Z"), it("b", "2026-08-25T03:00:00Z")];
  const b = [it("b", "2026-08-25T03:00:00Z"), it("c", "2026-08-24T22:00:00Z")];
  const r = contiguityAudit([a, b]);
  assert.equal(r.contiguous, true);
  assert.equal(r.firstGap, null);
  assert.equal(r.items, 4);
  assert.equal(r.oldest, "2026-08-24T22:00:00.000Z");
  assert.equal(r.newest, "2026-08-25T05:00:00.000Z");
});

test("contiguity: pages out of order, a repeat away from the boundary, an undated page fail with the first gap", () => {
  const a = [it("a", "2026-08-25T05:00:00Z"), it("b", "2026-08-25T03:00:00Z")];
  const earlier = [it("c", "2026-08-25T04:00:00Z")]; // newest of the next page is after the oldest above
  assert.deepEqual(contiguityAudit([a, earlier]).firstGap, { page: 0, reason: "order" });
  const dup = [it("b", "2026-08-25T02:00:00Z"), it("d", "2026-08-24T01:00:00Z")]; // key b repeats off the boundary
  const r = contiguityAudit([a, dup]);
  assert.equal(r.contiguous, false);
  assert.deepEqual(r.firstGap, { page: 1, reason: "duplicate" });
  assert.deepEqual(contiguityAudit([a, [{ documentKey: "z" }]]).firstGap, {
    page: 1,
    reason: "no_dates",
  });
  assert.equal(contiguityAudit([]).coveredFrom, null);
});

test("coveredFrom is the first Sydney weekday strictly after the Sydney date of the oldest item", () => {
  // 2026-08-23 (Sunday, UTC) 23:00Z is Monday 24 Aug 09:00 in Sydney: coveredFrom Tuesday 25 Aug
  assert.equal(coveredFromOf("2026-08-23T23:00:00Z"), "2026-08-25");
  // Friday 21 Aug 2026 Sydney -> the next weekday is Monday 24 Aug
  assert.equal(coveredFromOf("2026-08-21T03:00:00Z"), "2026-08-24");
  // Saturday -> Monday
  assert.equal(coveredFromOf("2026-08-22T03:00:00Z"), "2026-08-24");
  assert.equal(coveredFromOf("nonsense"), null);
  const r = contiguityAudit([[it("a", "2026-08-24T03:00:00Z")]]);
  assert.equal(r.coveredFrom, "2026-08-25");
});

test("main: --deep-filter needs --deep-since and the value price_sensitive; writes psdeep files and the log line", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "psdeep-"));
  try {
    assert.equal(await main(["--out-dir", dir, "--deep-filter", "price_sensitive"]), 2);
    assert.equal(
      await main(["--out-dir", dir, "--deep-since", "2026-12-01", "--deep-filter", "bogus"]),
      2,
    );
    const f = fake(answer((p) => (p < 2 ? psPage(p) : body([]))));
    const lines = [];
    const log = console.log;
    console.log = (s) => void lines.push(String(s));
    let code;
    try {
      code = await main(
        ["--out-dir", dir, "--deep-since", "2026-01-01", "--deep-filter", "price_sensitive"],
        {
          fetchImpl: f.impl,
          sleep: async () => {},
        },
      );
    } finally {
      console.log = log;
    }
    assert.equal(code, 0);
    assert.ok(
      lines.some((l) => /^asx-psdeep: stop=end pages=2 items=4 oldest=\S+ newest=\S+$/.test(l)),
      lines.join("\n"),
    );
    const names = readdirSync(dir);
    assert.ok(names.includes("psdeep-001.json") && names.includes("psdeep-meta.json"));
    assert.equal(
      JSON.parse(readFileSync(path.join(dir, "psdeep-001.json"), "utf8")).data.items.length,
      4,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main: --deep-since twice (deep_since and ps_backfill_since together) is refused before any request", async () => {
  const f = fake(answer(() => body([])));
  const log = console.log;
  console.log = () => {};
  try {
    const code = await main(
      [
        "--out-dir",
        "x",
        "--deep-since",
        "2026-01-01",
        "--deep-since",
        "2026-02-01",
        "--deep-filter",
        "price_sensitive",
      ],
      { fetchImpl: f.impl, sleep: async () => {} },
    );
    assert.equal(code, 2);
  } finally {
    console.log = log;
  }
  assert.equal(f.calls.length, 0);
});
