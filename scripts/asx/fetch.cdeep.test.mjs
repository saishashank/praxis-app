// D-1909: the per-company deep back-fill (--company-deep-since). Each company's own list is paged back
// to a date, resumably; the walk aborts early when the endpoint turns out not to page. Only the
// injectable fetchImpl is used: no test ever contacts an ASX host.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { COMPANY_DEEP_BUDGET_MS, fetchAll, main } from "./fetch.mjs";
import { companyFeedPageUrl } from "../../src/lib/data/sources/asxMarkit.mjs";

const NOW = Date.parse("2026-12-19T06:00:00Z");
const DAY = 86_400_000;
const SINCE = NOW - 150 * DAY;
const DATE = new Date(SINCE).toISOString().slice(0, 10);
const csvOf = (codes) =>
  `x\n\nCompany name,ASX code,GICS industry group\n${codes.map((c) => `"CO ${c}","${c}","Materials"`).join("\n")}\n`;
const codesN = (n) => Array.from({ length: n }, (_, i) => `Z${String(i).padStart(2, "0")}`);
// n items of one company, newest first, starting `startDay` days back, one day apart
const items = (code, startDay, n, key = (d) => `${code}-${d}`) =>
  Array.from({ length: n }, (_, i) => ({
    date: new Date(NOW - (startDay + i) * DAY).toISOString(),
    documentKey: key(startDay + i),
    headline: `h${startDay + i}`,
  }));
// page p of a list of `total` announcements, `per` to a page (an endpoint that pages)
const real = (code, p, total, per = 100) =>
  items(code, p * per + 1, Math.max(0, Math.min(per, total - p * per)));
const body = (list) => JSON.stringify({ data: { items: list } });

/** company(code, page) -> items | null (refused) | string (raw body); market(page) -> items. */
function fake(codes, company, market = () => []) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    if (url.endsWith(".csv")) return { ok: true, status: 200, text: async () => csvOf(codes) };
    const c = /\/companies\/([A-Z0-9]+)\/announcements\?page=(\d+)&itemsPerPage=(\d+)/.exec(url);
    const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 0);
    const r = c === null ? market(page) : company(c[1], Number(c[2]));
    if (r === null) return { ok: false, status: 403, text: async () => "" };
    return { ok: true, status: 200, text: async () => (typeof r === "string" ? r : body(r)) };
  };
  return { impl, calls, companyCalls: () => calls.filter((u) => u.includes("/companies/")) };
}
const run = (f, extra = {}) =>
  fetchAll({
    nowMs: NOW,
    fetchImpl: f.impl,
    sleep: async () => {},
    companyDeepSince: SINCE,
    ...extra,
  });
const status = (r) => JSON.parse(r.files["fetch-status.json"]).companyDeep;
const cdeepItems = (r) =>
  Object.keys(r.files)
    .filter((n) => n.startsWith("cdeep-"))
    .sort()
    .flatMap((n) => JSON.parse(r.files[n]).data.items);

test("the page url carries page and itemsPerPage", () => {
  assert.ok(
    companyFeedPageUrl("ZZA", 2, 100).endsWith(
      "/companies/ZZA/announcements?page=2&itemsPerPage=100",
    ),
  );
});

test("pages a company back until its oldest item is before the date", async () => {
  // page p holds days 100p+1 .. 100p+100; the date is 150 days back: page 1 reaches it
  const f = fake(["ZZA"], (_c, p) => items("ZZA", p * 100 + 1, 100));
  const r = await run(f);
  assert.equal(f.companyCalls().length, 2);
  const s = status(r);
  assert.equal(s.since, DATE);
  assert.equal(s.stop, "done");
  assert.deepEqual(s.codesDone, ["ZZA"]);
  assert.equal(s.codesLeft, 0);
  assert.equal(s.codesWalked, 1);
  assert.equal(s.items, 200);
  assert.equal(s.perCodeStops.reached, 1);
  assert.equal(s.oldest, new Date(NOW - 200 * DAY).toISOString());
  const got = cdeepItems(r);
  assert.equal(got.length, 200);
  assert.ok(got.every((x) => x.symbol === "ZZA"));
  assert.equal(got[0].date, items("ZZA", 1, 1)[0].date);
});

test("a short page ends the code; chunks of HISTORY_CHUNK", async () => {
  const f = fake(["ZZA"], (c, p) => real(c, p, 40));
  const r = await run(f);
  assert.equal(f.companyCalls().length, 2); // page 1 is always asked while the page size is unlearned
  assert.equal(status(r).perCodeStops.end, 1);
  assert.deepEqual(status(r).codesDone, ["ZZA"]);
  assert.equal(cdeepItems(r).length, 40);
});

test("an empty page ends the code", async () => {
  const f = fake(["ZZA"], (_c, p) => (p === 0 ? items("ZZA", 1, 100) : []));
  const r = await run(f);
  assert.equal(status(r).perCodeStops.end, 1);
  assert.equal(status(r).items, 100);
});

test("a code whose page 1 repeats stops no_paging, the others still page", async () => {
  const codes = ["ZZA", "ZZB", "ZZC", "ZZD"];
  const f = fake(codes, (c, p) => (c === "ZZA" ? items(c, 1, 100) : items(c, p * 100 + 1, 100)));
  const r = await run(f);
  const s = status(r);
  assert.equal(s.perCodeStops.no_paging, 1);
  assert.equal(s.perCodeStops.reached, 3);
  assert.equal(s.stop, "done");
  assert.deepEqual(s.codesDone, codes); // a no_paging code is done: that is all its list holds
});

test("the first 3 codes that needed page 1 all repeating abort the whole walk, nothing done", async () => {
  const codes = codesN(5);
  const f = fake(codes, (c) => items(c, 1, 100));
  const r = await run(f);
  const s = status(r);
  assert.equal(s.stop, "no_paging");
  assert.equal(s.codesWalked, 3);
  assert.deepEqual(s.codesDone, []);
  assert.equal(s.codesLeft, 5);
  assert.equal(f.companyCalls().length, 6);
});

test("an endpoint that ignores itemsPerPage but pages 5 at a time: the size is learned, the walk reaches the date", async () => {
  const codes = codesN(12);
  const f = fake(codes, (c, p) => real(c, p, 400, 5));
  const r = await run(f);
  const s = status(r);
  assert.equal(r.stats.cdeepPageSize, 5);
  assert.equal(s.stop, "done");
  assert.equal(s.codesDone.length, 12);
  // the probe codes, judged before the size was known, are walked to the date as well (a page of 5
  // after a page 0 of 5 is not short), so no company is marked done with only its first pages
  assert.equal(s.perCodeStops.end, 0);
  assert.equal(s.perCodeStops.reached, 12);
  for (const c of ["Z00", "Z09", "Z11"]) {
    assert.ok(cdeepItems(r).filter((x) => x.symbol === c).length >= 150, c);
  }
});

test("an endpoint that ignores page aborts no_paging, nothing marked done", async () => {
  const codes = codesN(12);
  const f = fake(codes, (c) => items(c, 1, 5));
  const r = await run(f);
  const s = status(r);
  assert.equal(s.stop, "no_paging");
  assert.equal(s.codesWalked, 3);
  assert.deepEqual(s.codesDone, []);
  assert.equal(s.codesLeft, 12);
});

test("a company with more than 20 items on page 0 keeps the page size at 100", async () => {
  const codes = codesN(12);
  const f = fake(codes, (c, p) => real(c, p, c === "Z03" ? 30 : 5));
  const r = await run(f);
  assert.equal(status(r).stop, "done");
  assert.equal(status(r).codesDone.length, 12);
  assert.equal(r.stats.cdeepPageSize, 100);
});

test("the company walk has its own 42-minute budget by default", async () => {
  assert.equal(COMPANY_DEEP_BUDGET_MS, 42 * 60_000);
  let t = 0;
  const f = fake(codesN(4), (c, p) => {
    t += 20 * 60_000;
    return real(c, p, 30);
  });
  const r = await run(f, { clock: () => t, budgetMs: undefined });
  assert.equal(status(r).stop, "budget");
  assert.equal(status(r).codesDone.length, 1);
});

test("the budget stops between codes with codesLeft; done codes are kept", async () => {
  const codes = codesN(6);
  let t = 0;
  const f = fake(codes, (c, p) => {
    t += 60_000;
    return real(c, p, 30);
  });
  const r = await run(f, { clock: () => t, budgetMs: 330_000 });
  const s = status(r);
  assert.equal(s.stop, "budget");
  assert.equal(s.codesDone.length, 3);
  assert.equal(s.codesLeft, 3);
  assert.equal(s.codesWalked, 3);
});

test("the budget ends a code mid-way: it is not done, its items are kept", async () => {
  let t = 0;
  const f = fake(["ZZA", "ZZB"], (c, p) => {
    t += 60_000;
    return items(c, p * 100 + 1, 100);
  });
  const r = await run(f, { clock: () => t, budgetMs: 150_000, companyDeepSince: NOW - 900 * DAY });
  const s = status(r);
  assert.equal(s.stop, "budget");
  assert.deepEqual(s.codesDone, []);
  assert.equal(s.codesLeft, 2);
  assert.equal(s.items, 300);
});

test("an error is not marked done: refusal, bad JSON and a wrong shape", async () => {
  const f = fake(["ZZA", "ZZB", "ZZC", "ZZD"], (c, p) => {
    if (c === "ZZA") return null;
    if (c === "ZZB") return "<html>not json</html>";
    if (c === "ZZC") return JSON.stringify({ data: {} });
    return real(c, p, 30);
  });
  const r = await run(f);
  const s = status(r);
  assert.equal(s.perCodeStops.error, 3);
  assert.deepEqual(s.codesDone, ["ZZD"]);
  assert.equal(s.codesLeft, 3);
  assert.equal(r.stats.parseFailures.length, 2);
  assert.equal(JSON.parse(r.files["fetch-status.json"]).causes.server_error, 1);
});

test("five failing codes in a row stop the walk (errors)", async () => {
  const f = fake(codesN(8), () => null);
  const r = await run(f);
  assert.equal(status(r).stop, "errors");
  assert.equal(status(r).codesWalked, 5);
  assert.deepEqual(status(r).codesDone, []);
});

test("done codes and delisted codes from the state are skipped", async () => {
  const f = fake(["ZZA", "ZZB", "ZZC"], (c, p) => real(c, p, 30));
  const r = await run(f, {
    state: {
      delisted: ["ZZC"],
      consecutiveFailures: 0,
      wikidataEnabled: false,
      companyDeepDone: ["ZZA"],
    },
  });
  assert.ok(f.companyCalls().every((u) => u.includes("/ZZB/")));
  assert.deepEqual(status(r).codesDone, ["ZZB"]);
  assert.equal(status(r).codesLeft, 0);
});

test("items the feed or the deep files already hold are left out", async () => {
  const feedItem = {
    symbol: "ZZA",
    date: new Date(NOW - 3_600_000).toISOString(),
    documentKey: "FEED-1",
    headline: "in feed",
  };
  const deepItem = {
    symbol: "ZZA",
    date: new Date(NOW - 10 * DAY).toISOString(),
    documentKey: "DEEP-1",
    headline: "in deep",
  };
  const f = fake(
    ["ZZA"],
    (_c, p) =>
      p > 0
        ? []
        : [
            { ...feedItem },
            { ...deepItem },
            { date: new Date(NOW - 20 * DAY).toISOString(), documentKey: "NEW-1", headline: "new" },
            { date: new Date(NOW - 21 * DAY).toISOString(), headline: "no key" },
          ],
    (p) =>
      p === 0
        ? [
            feedItem,
            { ...feedItem, documentKey: "OLD-0", date: new Date(NOW - 5 * DAY).toISOString() },
          ]
        : p === 1
          ? [deepItem]
          : [],
  );
  const r = await run(f, { deepSince: NOW - 12 * DAY });
  assert.deepEqual(
    cdeepItems(r).map((x) => x.documentKey),
    ["NEW-1"],
  );
  assert.equal(status(r).perCodeStops.end, 1);
});

test("the cap: 60 pages per code, the code is done", async () => {
  const f = fake(["ZZA"], (c, p) =>
    items(c, 0, 100, (d) => `${c}-${p}-${d}`).map((x) => ({
      ...x,
      date: new Date(NOW - DAY).toISOString(),
    })),
  );
  const r = await run(f);
  assert.equal(f.companyCalls().length, 60);
  assert.equal(status(r).perCodeStops.cap, 1);
  assert.deepEqual(status(r).codesDone, ["ZZA"]);
  assert.equal(status(r).items, 6000);
  assert.equal(Object.keys(r.files).filter((n) => n.startsWith("cdeep-")).length, 3);
});

test("a missing company list walks nothing; off without the flag", async () => {
  const noList = {
    impl: async () => ({ ok: false, status: 403, text: async () => "" }),
  };
  const r = await run(noList);
  assert.equal(status(r).stop, "no_list");
  const f = fake(["ZZA"], () => items("ZZA", 1, 30));
  const off = await run(f, { companyDeepSince: undefined });
  assert.equal(off.stats.cdeepStop, "off");
  assert.equal(JSON.parse(off.files["fetch-status.json"]).companyDeep, undefined);
  assert.equal(f.companyCalls().length, 0);
});

test("a date that does not parse, or a bad shape, is rejected by the command line", async () => {
  const lines = [];
  const log = console.log;
  console.log = (s) => lines.push(String(s));
  try {
    for (const bad of ["2026-12-1", "20261219", "2026-13-45", ""]) {
      assert.equal(await main(["--out-dir", "x", "--company-deep-since", bad]), 2, bad);
    }
    assert.equal(await main(["--out-dir", "x", "--company-deep-since"]), 2);
  } finally {
    console.log = log;
  }
  assert.ok(lines.every((l) => l === "asx-fetch: failed (bad --company-deep-since)"));
  assert.equal(lines.length, 5);
});

test("the command line reads companyDeepDone from the state, writes cdeep files and logs the probe", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "praxis-cdeep-"));
  const lines = [];
  const log = console.log;
  console.log = (s) => lines.push(String(s));
  try {
    const f = fake(["ZZA", "ZZB"], (c, p) => real(c, p, 30));
    const stateFile = path.join(dir, "state.json");
    writeFileSync(stateFile, JSON.stringify({ delisted: [], companyDeepDone: ["ZZA", 7] }));
    const out = path.join(dir, "out");
    assert.equal(
      await main(["--out-dir", out, "--state", stateFile, "--company-deep-since", DATE], {
        fetchImpl: f.impl,
        sleep: async () => {},
      }),
      0,
    );
    assert.ok(f.companyCalls().every((u) => u.includes("/ZZB/")));
    assert.ok(readdirSync(out).includes("cdeep-001.json"));
    const s = JSON.parse(readFileSync(path.join(out, "fetch-status.json"), "utf8")).companyDeep;
    assert.deepEqual(s.codesDone, ["ZZB"]);
    const line = lines.find((l) => l.startsWith("asx-fetch: requests="));
    assert.match(
      line,
      / cdeep_items=30 cdeep_codes=1 cdeep_left=0 cdeep_oldest=\S+ cdeep_stop=done cdeep_page_size=100$/,
    );
    assert.ok(!line.includes(" deep_items="));

    // the probe result is loud: an endpoint that ignores itemsPerPage
    lines.length = 0;
    const g = fake(codesN(12), (c) => items(c, 1, 100));
    assert.equal(
      await main(["--out-dir", out, "--company-deep-since", DATE], {
        fetchImpl: g.impl,
        sleep: async () => {},
      }),
      0,
    );
    assert.ok(lines.some((l) => l.includes("cdeep_stop=no_paging")));
    assert.ok(
      lines.some((l) => l.startsWith("asx-fetch: PROBE RESULT") && l.includes("no_paging")),
    );
  } finally {
    console.log = log;
    rmSync(dir, { recursive: true, force: true });
  }
});
