// @vitest-environment node
// D-1902 / D-1905: what the historic probe check reads from the snapshot: ASIC short interest loaded
// with the history files (only when asked), the full-announcement-coverage rule, announcements as
// unclassified events, the regime of the night before, and the OUTCOME series (total return on the
// recorded re-bases, dividends, segments at unexplained breaks). Synthetic ZZ data only.
import { describe, expect, it } from "vitest";
import { defaultAgentParams } from "@/lib/agents/params";
import { gzipDeterministic, toJsonl } from "@/lib/data/backfill/rules.mjs";
import { loadInputs } from "@/lib/data/backfill/snapshotLoad.mjs";
import { buildSnapshot, loadSnapshot } from "@/lib/replay/snapshot";
import { fullCoverageFrom, SnapshotWorld } from "@/lib/replay/snapshotWorld";
import type { CorpActionRecord } from "@/lib/arena/corpActions";
import { backfillDb } from "../backfill/helpers";
import { series, weekdays } from "../fixtures/replay/synthetic";

const params = defaultAgentParams();
const days = weekdays("2026-09");
const calendar = days.map((d) => ({ d, kind: "session", close_time: null, confirmed: 1 }));

describe("loading short interest into the snapshot inputs", () => {
  const files = new Map<string, Uint8Array>([
    [
      "asic_short_interest-2026-09.jsonl.gz",
      gzipDeterministic(
        toJsonl([
          { code: "ZZA", as_of: "2026-09-01", short_positions: 5_000, total_in_issue: 1_000_000 },
          { code: "ZZA", as_of: "2026-09-02", short_positions: 5_000, total_in_issue: 0 }, // no shares on issue
          { code: "ZZB", as_of: "2026-09-02", short_positions: -1, total_in_issue: 100 }, // negative short
          { code: "ZZB", as_of: "2026-09-03", short_positions: 0, total_in_issue: 100 },
        ]),
      ),
    ],
  ]);
  const readAsset = (n: string) => files.get(n) ?? null;

  it("reads the history file and the recent table, the valid rows only, and only when asked", async () => {
    const db = await backfillDb();
    await db.batch(
      [
        {
          sql: `INSERT INTO short_interest (market, code, as_of, short_ppm, published_at, ingested_at, source)
                VALUES ('AU', 'ZZC', '2026-09-10', 700, 't', 't', 'zz')`,
          args: [],
        },
        {
          sql: `INSERT INTO short_interest (market, code, as_of, short_ppm, published_at, ingested_at, source)
                VALUES ('AU', 'ZZC', '2020-01-01', 1, 't', 't', 'zz')`,
          args: [],
        },
      ],
      "write",
    );
    const base = { db, readAsset, from: "2026-09-01", to: "2026-09-30", recentFrom: "2026-09-05" };
    const on = await loadInputs({ ...base, shorts: true } as never);
    expect(on.short_interest).toEqual([
      { code: "ZZA", as_of: "2026-09-01", ppm: 5000 },
      { code: "ZZB", as_of: "2026-09-03", ppm: 0 },
    ]);
    expect(on.short_interest_recent).toEqual([{ code: "ZZC", as_of: "2026-09-10", ppm: 700 }]);
    const off = await loadInputs(base);
    expect("short_interest" in off).toBe(false);
    expect("short_interest_recent" in off).toBe(false);
    // the snapshot carries the points to the world
    const snap = buildSnapshot({
      from: "2026-09-01",
      to: "2026-09-30",
      inputs: { ...on, calendar },
    });
    expect(loadSnapshot(snap.bytes).shortInterest.map((x) => x.code)).toContain("ZZC");
    db.close();
  });
});

describe("fullCoverageFrom", () => {
  const s = weekdays("2026-09");
  it("is null when the newest day is the first session (nothing before it)", () => {
    expect(fullCoverageFrom(s, new Map([[s[0]!, 50]]))).toBeNull();
  });
  it("is null when the typical day has no announcement at all", () => {
    expect(
      fullCoverageFrom(
        s,
        new Map([
          [s[3]!, 0],
          [s[10]!, 0],
        ]),
      ),
    ).toBeNull();
  });
  it("starts after the last thin day and ignores the newest day, which may still be filling", () => {
    const per = new Map<string, number>();
    s.forEach((d, i) => per.set(d, i === 4 ? 1 : 40)); // one thin day at index 4
    per.set(s[s.length - 1]!, 3); // newest: partial, not judged
    expect(fullCoverageFrom(s, per)).toBe(s[5]);
    // the last day before the newest is itself thin: no full coverage at all
    const thin = new Map(per);
    thin.set(s[s.length - 2]!, 1);
    expect(fullCoverageFrom(s, thin)).toBeNull();
  });
});

describe("announcement events, regime and coverage", () => {
  const idxDays = days.map((d, i) => ({
    index_code: "AXJO",
    d,
    o_micro: 7_000_000_000 + i * 1_000_000,
    h_micro: 7_000_000_000 + i * 1_000_000,
    l_micro: 7_000_000_000 + i * 1_000_000,
    c_micro: 7_000_000_000 + i * 1_000_000,
  }));
  const ann = (id: string, code: string, iso: string) => ({
    code,
    ann_id: id,
    published_at: iso,
    type: null,
    price_sensitive: 1,
    title: "x",
    first_ingested_at: iso,
  });
  const world = (announcements: ReturnType<typeof ann>[], index = idxDays) =>
    new SnapshotWorld(
      loadSnapshot(
        buildSnapshot({
          from: days[0]!,
          to: days[days.length - 1]!,
          inputs: {
            calendar,
            universe: [],
            bars: series("ZZA", days, 3, 500),
            index_bars: index,
            corporate_actions: [],
            announcements,
          },
        }).bytes,
      ),
      { params },
    );
  // 2026-09-05 is a Saturday: its event day is the next session (Monday the 7th)
  const sat = ann("sat", "ZZA", "2026-09-05T01:00:00.000Z");
  const late = ann("late", "ZZA", "2026-10-02T01:00:00.000Z"); // after the last session: no day 0
  const early2 = ann("b", "ZZA", "2026-09-02T01:00:00.000Z");
  const early1 = ann("a", "ZZA", "2026-09-02T01:00:00.000Z");
  const other = ann("o", "ZZB", "2026-09-03T01:00:00.000Z");

  it("events: unclassified, a weekend moves to the next session, no later session drops it, ordered", () => {
    const ev = world([sat, late, early2, early1, other]).announcementEvents();
    const a = ev.get("ZZA")!;
    expect(a.map((e) => e.id)).toEqual(["snapshot|a", "snapshot|b", "snapshot|sat"]);
    expect(a[2]).toMatchObject({
      day0: "2026-09-07",
      groupKey: "ZZA|2026-09-07",
      category: "other",
      priceSensitive: false,
      polarity: 0,
      timed: true,
    });
    expect(ev.get("ZZB")).toHaveLength(1);
    expect(world([]).announcementEvents().size).toBe(0);
  });

  it("coverage: first, last, per month and the first session of full coverage", () => {
    const w = world([early1, sat, other]);
    const c = w.announcementCoverage();
    expect(c.first).toBe("2026-09-02");
    expect(c.last).toBe("2026-09-05");
    expect([...c.perMonth]).toEqual([["2026-09", 3]]);
    expect(world([]).announcementCoverage()).toEqual({
      first: null,
      last: null,
      perMonth: new Map(),
      fullFrom: null,
    });
  });

  it("regime of the night before: the last close strictly before the night, null before the first", () => {
    const w = world([]);
    expect(w.warmRegimeBefore(days[0]!)).toBeNull();
    const r = w.warmRegimeBefore(days[10]!);
    expect(typeof r).toBe("string");
    expect(w.warmRegimeBefore(days[10]!)).toBe(r); // memoised
    // no index at all: no regime
    expect(world([], []).warmRegimeBefore(days[10]!)).toBeNull();
  });
});

describe("outcomeBarsOf", () => {
  const N = days.length;
  const splitD = days[8]!;
  const bars = (code: string, closes: number[], thinFrom = Infinity) =>
    days.map((d, i) => ({
      code,
      d,
      o: closes[i]!,
      h: Math.round(closes[i]! * 1001) / 1000,
      l: Math.round(closes[i]! * 999) / 1000,
      c: closes[i]!,
      volume: i >= thinFrom ? 100 : 1000,
    }));
  // ZZA: flat 10, a 1:2 split on splitD (price halves), ZZB: flat, a cash dividend extra of 1 on days[5],
  // ZZC: a jump no action explains, ZZD: no usable bar
  const flat = (v: number) => Array.from({ length: N }, () => v);
  const w = new SnapshotWorld(
    loadSnapshot(
      buildSnapshot({
        from: days[0]!,
        to: days[N - 1]!,
        inputs: {
          calendar,
          universe: [],
          bars: [
            ...bars(
              "ZZA",
              flat(10).map((v, i) => (i >= 8 ? v / 2 : v)),
            ),
            ...bars("ZZB", flat(20)),
            ...bars(
              "ZZC",
              flat(10).map((v, i) => (i >= 12 ? v * 3 : v)),
              12,
            ),
            ...bars("ZZD", flat(0)),
          ],
          index_bars: [],
          corporate_actions: [
            { code: "ZZA", ex_date: splitD, action_id: 1, type: "split", factor: 0.5 },
          ],
          announcements: [],
        },
      }).bytes,
    ),
    { params },
  );
  const div = (code: string, d: string, dps: number, type = "cash_dividend"): CorpActionRecord =>
    ({ id: `x:${d}`, code, type, exDate: d, payload: { dps }, knownAt: null }) as CorpActionRecord;

  it("a split does not show as a loss, a dividend is added to the day's return, a break starts a segment", () => {
    const out = w.outcomeBarsOf(
      ["ZZA", "ZZB", "ZZC", "ZZD", "NOPE"],
      days[0]!,
      days[N - 1]!,
      new Map([
        [
          "ZZB",
          [div("ZZB", days[5]!, 2), div("ZZB", days[5]!, 9), div("ZZB", days[6]!, 5, "split")],
        ],
      ]),
    );
    expect([...out.keys()]).toEqual(["ZZA", "ZZB", "ZZC"]); // ZZD has no usable bar, NOPE none
    const a = out.get("ZZA")!;
    expect(new Set(a.map((x) => x.c))).toEqual(new Set([1])); // continuous through the split
    expect(new Set(a.map((x) => x.seg))).toEqual(new Set([0]));
    const b = out.get("ZZB")!;
    // dps 2 on a 20 close: +10 % that day (the duplicate ex-date's second row is dropped), then flat
    expect(b[5]!.c).toBeCloseTo(1.1, 9);
    expect(b[4]!.c).toBe(1);
    expect(b[6]!.c).toBeCloseTo(1.1, 9);
    const c = out.get("ZZC")!;
    expect(new Set(c.map((x) => x.seg))).toEqual(new Set([0, 1]));
    expect(c.find((x) => x.d === days[12])!.seg).toBe(1);
  });

  it("only bars from `from` to `to` come back, and a window without bars drops the code", () => {
    const part = w.outcomeBarsOf(["ZZB"], days[3]!, days[7]!);
    expect(part.get("ZZB")!.map((x) => x.d)).toEqual(days.slice(3, 8));
    expect(w.outcomeBarsOf(["ZZB"], "2030-01-01", "2030-02-01").size).toBe(0);
    expect(w.outcomeBarsOf(["ZZB"], days[0]!, "2000-01-01").size).toBe(0);
  });
});
