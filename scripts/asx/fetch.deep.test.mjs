// D-1904: the deep back-fill of the market list (--deep-since): pages back past the 48 h window,
// keeps the original publish times, and stops at the date, the end, a source that does not page, a
// failure or the budget. Metadata only, never a retry loop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchAll } from "./fetch.mjs";

const NOW = Date.parse("2026-12-18T06:00:00Z");
const DAY = 86_400_000;
const item = (days, n = 0) => ({
  symbol: "ZZA",
  date: new Date(NOW - days * DAY).toISOString(),
  documentKey: `2924-0${String(3150000 + days * 10 + n)}-X`,
  headline: `d${days}.${n}`,
});
const page = (...items) => JSON.stringify({ data: { items } });
const CSV = 'x\n\nCompany name,ASX code,GICS industry group\n"ZED A LTD","ZZA","Materials"\n';

function fake(pages) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    if (url.endsWith(".csv")) return { ok: true, status: 200, text: async () => CSV };
    const m = /[?&]page=(\d+)/.exec(url);
    const body = m === null ? null : pages(Number(m[1]));
    return body === null
      ? { ok: false, status: 403, text: async () => "" }
      : { ok: true, status: 200, text: async () => body };
  };
  return { impl, calls };
}

const run = (f, deepSince, extra = {}) =>
  fetchAll({ nowMs: NOW, fetchImpl: f.impl, sleep: async () => {}, deepSince, ...extra });

test("pages back until an item is older than --deep-since; keeps publish times", async () => {
  const f = fake((p) => page(item(p * 10 + 1), item(p * 10 + 5)));
  const r = await run(f, NOW - 30 * DAY);
  assert.equal(r.stats.deepStop, "reached");
  const deep = JSON.parse(r.files["deep-001.json"]).data.items;
  // pages 0..3 cover days 1..35; page 0 also fed the 48 h feed (its day-1 item is not repeated)
  assert.ok(deep.some((x) => x.headline === "d35.0"));
  assert.ok(!deep.some((x) => x.headline === "d1.0"));
  assert.equal(deep.find((x) => x.headline === "d15.0").date, item(15).date);
  const status = JSON.parse(r.files["fetch-status.json"]);
  assert.equal(status.deep.stop, "reached");
  assert.equal(status.historyRan, false);
});

test("stops when the source returns the same page again (no deep paging)", async () => {
  const f = fake(() => page(item(1), item(3)));
  const r = await run(f, NOW - 300 * DAY);
  assert.equal(r.stats.deepStop, "no_paging");
  assert.ok(r.stats.deepPages <= 3);
});

test("stops at an empty page, a refusal, or the budget; off without --deep-since", async () => {
  const empty = await run(
    fake((p) => (p < 2 ? page(item(p * 10 + 1)) : page())),
    NOW - 300 * DAY,
  );
  assert.equal(empty.stats.deepStop, "end");
  const refused = await run(
    fake((p) => (p < 2 ? page(item(p * 10 + 1)) : null)),
    NOW - 300 * DAY,
  );
  assert.equal(refused.stats.deepStop, "server_error");
  let t = 0;
  const budget = await run(
    fake((p) => page(item(p + 1))),
    NOW - 300 * DAY,
    {
      clock: () => (t += 60_000),
      budgetMs: 5 * 60_000,
    },
  );
  assert.equal(budget.stats.deepStop, "budget");
  const off = await run(
    fake((p) => page(item(p + 1))),
    undefined,
  );
  assert.equal(off.stats.deepStop, "off");
  assert.equal(
    Object.keys(off.files).some((n) => n.startsWith("deep-")),
    false,
  );
});
