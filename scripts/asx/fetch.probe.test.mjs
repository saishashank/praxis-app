// D-1910: the announcement probe (--ann-probe). Only the injectable fetchImpl is used: no test ever
// contacts an ASX host.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PROBE_GAP_MS, PROBE_MAX_REQUESTS, main, probeVariants, runAnnProbe } from "./fetch.mjs";

const DAY = 86_400_000;
const NEW = Date.parse("2026-12-10T00:00:00Z"); // after the cut
const OLD = Date.parse("2026-03-10T00:00:00Z"); // before the cut
const item = (key, t) => ({ documentKey: key, date: new Date(t).toISOString(), headline: key });
const body = (list) => JSON.stringify({ data: { items: list } });
const plain = [item("k1", NEW), item("k2", NEW - DAY)];

/** reply(url) -> items | { status } | string (raw body); records every url. */
function fake(reply) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const r = reply(url);
    if (r !== null && typeof r === "object" && !Array.isArray(r)) {
      return { ok: false, status: r.status, text: async () => "", headers: new Headers() };
    }
    return {
      ok: true,
      status: 200,
      text: async () => (typeof r === "string" ? r : body(r)),
      headers: new Headers(),
    };
  };
  return { impl, calls };
}
const run = (f, sleeps = []) =>
  runAnnProbe({ fetchImpl: f.impl, sleep: async (ms) => void sleeps.push(ms) });

test("PASS on a company variant that returns older, new keys", async () => {
  const f = fake((u) => (u.includes("?year=2026") ? [item("old1", OLD), ...plain] : plain));
  const { probe, lines } = await run(f);
  assert.equal(probe.verdict, "PASS");
  const y = probe.results.find((r) => r.id === "c08_year");
  assert.equal(y.newKeys, 1);
  assert.equal(y.beforeCut, 1);
  assert.match(lines[0], /^asx-probe: verdict=PASS variants=14 requests=16 abort=none$/);
  assert.match(lines[1], /^asx-probe: base_company status=200 n=2 /);
});

test("PASS on the market cap per query: a filtered page 99 is older than the plain page 99", async () => {
  const f = fake((u) =>
    u.includes("announcementTypes") && u.includes("page=99") ? [item("rare", OLD)] : plain,
  );
  const { probe } = await run(f);
  assert.equal(probe.verdict, "PASS");
  const m = probe.results.find((r) => r.id === "m02_p99_rare");
  assert.equal(m.beforeCut, 1);
  assert.equal(m.newKeys, 1);
});

test("a variant that is older but holds only baseline keys is not a PASS", async () => {
  const base = [item("a", OLD), item("b", NEW)];
  const f = fake(() => base);
  const { probe } = await run(f);
  assert.equal(probe.verdict, "FAIL");
});

test("INCONCLUSIVE, not FAIL, when a baseline does not answer", async () => {
  let n = 0;
  // the first request is the company baseline: a server error, so company variants cannot be judged
  const f = fake(() => (n++ === 0 ? { status: 500 } : plain));
  const { probe, lines } = await run(f);
  assert.equal(probe.verdict, "INCONCLUSIVE");
  assert.equal(probe.abort, "none");
  assert.match(lines[0], /^asx-probe: verdict=INCONCLUSIVE /);
});

test("a baseline error still lets a real PASS on the other kind through", async () => {
  let n = 0;
  const f = fake((u) =>
    n++ === 0 ? { status: 500 } : u.includes("announcementTypes") ? [item("old9", OLD)] : plain,
  );
  const { probe } = await run(f);
  assert.equal(probe.verdict, "PASS");
});

test("FAIL when every variant equals the baseline", async () => {
  const f = fake(() => plain);
  const { probe, lines } = await run(f);
  assert.equal(probe.verdict, "FAIL");
  assert.equal(probe.requests, 16);
  assert.ok(probe.results.every((r) => r.newKeys === 0));
  const shas = new Set(probe.results.map((r) => r.keysSha256));
  assert.equal(shas.size, 1);
  assert.match(lines[0], /verdict=FAIL variants=14 requests=16 abort=none/);
});

test("ABORTED on a 403, with no request after it", async () => {
  const f = fake((u) => (u.includes("count=500") ? { status: 403 } : plain));
  const { probe, lines } = await run(f);
  assert.equal(probe.verdict, "ABORTED");
  assert.equal(probe.abort, "403");
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls[2].includes("count=500"));
  assert.match(lines[0], /verdict=ABORTED variants=1 requests=3 abort=403/);
});

test("ABORTED on a 429, with no request after it", async () => {
  const f = fake((u) =>
    u.includes("markets/announcements?page=99&itemsPerPage=100") ? { status: 429 } : plain,
  );
  const { probe } = await run(f);
  assert.equal(probe.verdict, "ABORTED");
  assert.equal(probe.abort, "429");
  assert.equal(f.calls.length, 2);
});

test("ABORTED on an HTML challenge page, with no request after it", async () => {
  const f = fake((u) => (u.includes("size=500") ? "<html>Just a moment...</html>" : plain));
  const { probe } = await run(f);
  assert.equal(probe.verdict, "ABORTED");
  assert.equal(probe.abort, "non_json");
  assert.equal(f.calls.length, 4);
});

test("at most 16 requests, 14 fixed variants, all on the Markit API", async () => {
  assert.equal(probeVariants().length, 14);
  assert.equal(PROBE_MAX_REQUESTS, 16);
  const f = fake(() => plain);
  await run(f);
  assert.equal(f.calls.length, 16);
  assert.ok(
    f.calls.every((u) => u.startsWith("https://asx.api.markitdigital.com/asx-research/1.0/")),
  );
  assert.ok(f.calls[0].endsWith("/companies/BHP/announcements"));
  assert.ok(f.calls[1].endsWith("/markets/announcements?page=99&itemsPerPage=100"));
});

test("a gap of at least 3 s before every request but the first", async () => {
  const sleeps = [];
  await run(
    fake(() => plain),
    sleeps,
  );
  assert.equal(sleeps.length, 15);
  assert.ok(sleeps.every((ms) => ms >= 3000));
  assert.equal(PROBE_GAP_MS, 3000);
});

test("dates come from item.date, not the fetch time", async () => {
  const f = fake(() => [item("x", OLD), item("y", NEW), { documentKey: "z", date: "garbage" }]);
  const { probe } = await run(f);
  const r = probe.results[0];
  assert.equal(r.oldest, new Date(OLD).toISOString());
  assert.equal(r.newest, new Date(NEW).toISOString());
  assert.equal(r.beforeCut, 1);
  assert.equal(r.n, 3);
});

test("writes nothing but probe.json", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "probe-"));
  const out = path.join(dir, "asx");
  const f = fake(() => plain);
  const logs = [];
  const orig = console.log;
  console.log = (l) => void logs.push(l);
  try {
    const code = await main(["--ann-probe", "--out-dir", out], {
      fetchImpl: f.impl,
      sleep: async () => {},
    });
    assert.equal(code, 0);
  } finally {
    console.log = orig;
  }
  try {
    assert.deepEqual(readdirSync(out), ["probe.json"]);
    assert.equal(JSON.parse(readFileSync(path.join(out, "probe.json"), "utf8")).verdict, "FAIL");
    assert.equal(f.calls.length, 16);
    assert.match(logs[0], /^asx-probe: verdict=FAIL/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
