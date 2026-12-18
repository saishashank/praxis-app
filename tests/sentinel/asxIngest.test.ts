// @vitest-environment node
// D-194: the store half of the GitHub ASX fetch: announcements first-seen through ingestFeed, the
// poll recorded for System Health, the company list through importUniverse; counts only.
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { asxIngestMain } from "@/lib/data/asxIngest";
import { loadMigrations, migrateUp } from "@/lib/db/migrate-core.mjs";
import { cleanupTempDbs, MIGRATIONS, tempDbUrl, track } from "../db/helpers";

afterEach(cleanupTempDbs);

const NOW = Date.parse("2026-10-26T10:00:00.000Z");

async function setup() {
  const url = tempDbUrl();
  const db = track(createClient({ url }));
  await migrateUp(db, await loadMigrations(MIGRATIONS("main")));
  const dir = mkdtempSync(path.join(tmpdir(), "asx-"));
  writeFileSync(
    path.join(dir, "feed.json"),
    JSON.stringify({
      data: {
        items: [
          {
            symbol: "ZZA",
            date: "2026-10-26T09:00:00.000Z",
            documentKey: "2924-03150001-A",
            headline: "Quarterly report",
            isPriceSensitive: true,
            announcementTypes: ["Quarterly"],
          },
          {
            symbol: "ZZB",
            date: "2026-10-26T08:00:00.000Z",
            documentKey: "2924-03150002-B",
            headline: "Notice of AGM",
            isPriceSensitive: false,
            announcementTypes: ["Notice"],
          },
        ],
      },
    }),
  );
  return { url, db, dir };
}

const run = (url: string, dir: string, lines: string[]) =>
  asxIngestMain(
    ["--dir", dir],
    { TURSO_MAIN_URL: url, TURSO_MAIN_TOKEN: "secret-do-not-print" },
    {
      nowMs: () => NOW,
      out: (s) => lines.push(s),
      openDb: (u) => createClient({ url: u }),
    },
  );

const count = async (db: Client, sql: string) => Number((await db.execute(sql)).rows[0]!.n);

// GL-05: first_ingested_at on the stored rows and the "first completed poll after 18:10" marker.
// 2026-10-26 is AEDT: the cut-off 18:10 is 07:10Z.
describe("asx-ingest: cut-off poll marker (GL-05)", () => {
  const marker = async (db: Client) =>
    (
      await db.execute("SELECT key, value_json FROM worker_state WHERE key LIKE 'cutoff_poll:%'")
    ).rows.map((r) => [String(r.key), JSON.parse(String(r.value_json))]);
  const fetchedAt = (dir: string, iso: string) => {
    const t = new Date(iso);
    utimesSync(path.join(dir, "feed.json"), t, t);
  };

  it("stamps first_ingested_at with the ingest time on every stored announcement", async () => {
    const { url, db, dir } = await setup();
    expect(await run(url, dir, [])).toBe(0);
    const rs = await db.execute("SELECT ingested_at, first_ingested_at FROM announcement");
    expect(rs.rows).toHaveLength(2);
    for (const r of rs.rows) {
      expect(r.first_ingested_at).toBe("2026-10-26T10:00:00.000Z");
      expect(r.first_ingested_at).toBe(r.ingested_at);
    }
  });

  it("a feed fetched at or after 18:10 Melbourne writes the marker at the store completion time, once", async () => {
    const { url, db, dir } = await setup();
    fetchedAt(dir, "2026-10-26T07:11:00.000Z"); // 18:11
    expect(await run(url, dir, [])).toBe(0);
    expect(await marker(db)).toEqual([["cutoff_poll:AU:2026-10-26", "2026-10-26T10:00:00.000Z"]]);
    const later: string[] = [];
    await asxIngestMain(
      ["--dir", dir],
      { TURSO_MAIN_URL: url, TURSO_MAIN_TOKEN: "t" },
      {
        nowMs: () => NOW + 60_000,
        out: (s) => later.push(s),
        openDb: (u) => createClient({ url: u }),
      },
    );
    expect(await marker(db)).toEqual([["cutoff_poll:AU:2026-10-26", "2026-10-26T10:00:00.000Z"]]);
  });

  it("a feed fetched before 18:10, or one that failed, writes no marker", async () => {
    const early = await setup();
    fetchedAt(early.dir, "2026-10-26T07:09:00.000Z"); // 18:09
    expect(await run(early.url, early.dir, [])).toBe(0);
    expect(await marker(early.db)).toEqual([]);
    const bad = await setup();
    writeFileSync(path.join(bad.dir, "feed.json"), "<html>challenge</html>");
    fetchedAt(bad.dir, "2026-10-26T07:11:00.000Z");
    expect(await run(bad.url, bad.dir, [])).toBe(1);
    expect(await marker(bad.db)).toEqual([]);
  });
});

describe("asx-ingest", () => {
  it("stores the announcements first-seen, records the poll, and a re-run adds nothing", async () => {
    const { url, db, dir } = await setup();
    const lines: string[] = [];
    expect(await run(url, dir, lines)).toBe(0);
    expect(lines[0]).toMatch(/^asx-ingest feed\.json: ok seen=2 new=2/);
    expect(await count(db, "SELECT COUNT(*) AS n FROM announcement")).toBe(2);
    expect(
      await count(db, "SELECT COUNT(*) AS n FROM announcement WHERE price_sensitive = 1"),
    ).toBe(1);
    const poll = (await db.execute("SELECT ok, last_ok_at FROM sentinel_poll_day")).rows[0]!;
    expect(poll.ok).toBe(1);
    expect(poll.last_ok_at).toBe("2026-10-26T10:00:00.000Z");
    const again: string[] = [];
    expect(await run(url, dir, again)).toBe(0);
    expect(again[0]).toMatch(/new=0/);
    expect(await count(db, "SELECT COUNT(*) AS n FROM announcement")).toBe(2);
    expect([...lines, ...again].join("\n")).not.toMatch(/secret|file:/);
  });

  it("an unreadable feed is a visible failure and records a failed poll", async () => {
    const { url, db, dir } = await setup();
    writeFileSync(path.join(dir, "feed.json"), "<html>challenge</html>");
    const lines: string[] = [];
    expect(await run(url, dir, lines)).toBe(1);
    expect(lines[0]).toBe("asx-ingest feed.json: failed (unrecognised_format)");
    expect(
      (await db.execute("SELECT failed, last_ok_at FROM sentinel_poll_day")).rows[0],
    ).toMatchObject({
      failed: 1,
      last_ok_at: null,
    });
  });

  it("stores every history chunk in order, after the feed (D-197)", async () => {
    const { url, db, dir } = await setup();
    const chunk = (code: string, n: number) =>
      JSON.stringify({
        data: {
          items: Array.from({ length: n }, (_, i) => ({
            symbol: code,
            date: "2026-10-20T09:00:00.000Z",
            documentKey: `2924-0${code}${i}-A`,
            headline: "Update",
          })),
        },
      });
    writeFileSync(path.join(dir, "history-002.json"), chunk("ZZD", 2));
    writeFileSync(path.join(dir, "history-001.json"), chunk("ZZC", 3));
    writeFileSync(path.join(dir, "history.json"), "ignored: not a chunk name");
    const lines: string[] = [];
    expect(await run(url, dir, lines)).toBe(0);
    expect(lines.slice(0, 3)).toEqual([
      expect.stringMatching(/^asx-ingest feed\.json: ok seen=2 new=2/),
      expect.stringMatching(/^asx-ingest history-001\.json: ok seen=3 new=3/),
      expect.stringMatching(/^asx-ingest history-002\.json: ok seen=2 new=2/),
    ]);
    expect(await count(db, "SELECT COUNT(*) AS n FROM announcement")).toBe(7);
  });

  it("a missing folder stores nothing and records a failed poll", async () => {
    const { url, db, dir } = await setup();
    const lines: string[] = [];
    expect(await run(url, path.join(dir, "absent"), lines)).toBe(0);
    expect(lines).toEqual([]);
    expect(await count(db, "SELECT COUNT(*) AS n FROM announcement")).toBe(0);
    expect((await db.execute("SELECT failed FROM sentinel_poll_day")).rows[0]!.failed).toBe(1);
  });

  it("without a directory or a database it says so", async () => {
    const l: string[] = [];
    expect(await asxIngestMain([], {}, { out: (s) => l.push(s) })).toBe(2);
    expect(await asxIngestMain(["--dir", "x"], {}, { out: (s) => l.push(s) })).toBe(1);
    expect(l).toEqual([
      "asx-ingest: failed (usage: --dir <dir> | --write-state <file>)",
      "asx-ingest: failed (database not configured)",
    ]);
  });
});

// D-1909: the per-company deep walk (cdeep-NNN.json plus done markers in run_record).
describe("asx-ingest: per-company deep back-fill (D-1909)", () => {
  const SINCE = "2026-07-01";
  const markers = async (db: Client) =>
    (
      await db.execute(
        "SELECT concurrency_key AS k, scheduled_for AS s FROM run_record WHERE job = 'asx-company-deep' ORDER BY 1",
      )
    ).rows.map((r) => [String(r.k), String(r.s)]);
  const writeCdeep = (dir: string, codesDone: string[], since: string = SINCE) => {
    writeFileSync(
      path.join(dir, "cdeep-001.json"),
      JSON.stringify({
        data: {
          items: [
            {
              symbol: "ZZC",
              date: "2026-03-10T01:00:00.000Z",
              documentKey: "2924-03100001-C",
              headline: "Old announcement",
            },
          ],
        },
      }),
    );
    writeFileSync(
      path.join(dir, "fetch-status.json"),
      JSON.stringify({ companyDeep: { since, codesDone, codesLeft: 0, stop: "done" } }),
    );
  };

  it("stores cdeep files with the original time and marks the done codes once", async () => {
    const { url, db, dir } = await setup();
    writeCdeep(dir, ["ZZC", "ZZD"]);
    const lines: string[] = [];
    expect(await run(url, dir, lines)).toBe(0);
    expect(lines).toContain("asx-ingest company-deep: done_codes=2 since=2026-07-01");
    expect(lines.some((l) => /^asx-ingest cdeep-001.json: ok seen=1 new=1/.test(l))).toBe(true);
    expect(await markers(db)).toEqual([
      ["asx-company-deep:AU:2026-07-01:ZZC", SINCE],
      ["asx-company-deep:AU:2026-07-01:ZZD", SINCE],
    ]);
    const pub = await db.execute(
      "SELECT published_at FROM announcement WHERE title = 'Old announcement'",
    );
    expect(pub.rows[0]!.published_at).toBe("2026-03-10T01:00:00.000Z");
    // a repeat run keeps one marker per code
    expect(await run(url, dir, [])).toBe(0);
    expect(await markers(db)).toHaveLength(2);
  });

  it("marks nothing for a malformed date, an empty done list, or a failing write", async () => {
    const { url, db, dir } = await setup();
    writeCdeep(dir, ["ZZC"], "not-a-date");
    expect(await run(url, dir, [])).toBe(0);
    writeCdeep(dir, []);
    expect(await run(url, dir, [])).toBe(0);
    expect(await markers(db)).toEqual([]);
    writeCdeep(dir, ["ZZC"]);
    const lines: string[] = [];
    const code = await asxIngestMain(
      ["--dir", dir],
      { TURSO_MAIN_URL: url },
      {
        nowMs: () => NOW,
        out: (s) => lines.push(s),
        openDb: (u) => {
          const c = createClient({ url: u });
          c.batch = (() => Promise.reject(new Error("boom"))) as Client["batch"];
          return c;
        },
      },
    );
    expect(code).toBe(1);
    expect(lines).toContain("asx-ingest company-deep: failed (could not store the done markers)");
    expect(await markers(db)).toEqual([]);
  });

  it("--write-state returns the done codes of the since date only, and batches many codes", async () => {
    const { url, db, dir } = await setup();
    const many = Array.from({ length: 1203 }, (_, i) => `Z${String(i).padStart(4, "0")}`);
    writeCdeep(dir, many);
    expect(await run(url, dir, [])).toBe(0);
    expect(await markers(db)).toHaveLength(1203);
    const read = async (extra: string[]) => {
      const f = path.join(dir, "state.json");
      const code = await asxIngestMain(
        ["--write-state", f, ...extra],
        { TURSO_MAIN_URL: url },
        {
          nowMs: () => NOW,
          out: () => {},
          openDb: (u) => createClient({ url: u }),
        },
      );
      expect(code).toBe(0);
      return JSON.parse(readFileSync(f, "utf8")) as { companyDeepDone?: string[] };
    };
    const got = (await read(["--company-deep-since", SINCE])).companyDeepDone!;
    expect(got).toHaveLength(1203);
    expect(got[0]).toBe("Z0000");
    expect((await read(["--company-deep-since", "2026-08-01"])).companyDeepDone).toEqual([]);
    expect((await read([])).companyDeepDone).toBeUndefined();
    expect((await read(["--company-deep-since", "x;drop"])).companyDeepDone).toBeUndefined();
    expect((await read(["--company-deep-since"])).companyDeepDone).toBeUndefined();
  });
});
