// @vitest-environment node
// D-1869: the pre-open shadow selector: the cut-off bound on D, the 09:55 bound on S, price-sensitive only, no halts,
// the cap of 20 and the order. Plus the one-row-per-session store (feed states, idempotent).
import type { Client } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { localToUtc } from "@/lib/data/calendar";
import { defaultAgentParams } from "@/lib/agents/params";
import {
  PREOPEN_SHADOW_MAX,
  PREOPEN_SHADOW_VERSION,
  selectShadowCandidates,
  type ShadowAnnouncement,
} from "@/lib/preopenShadow/select";
import { PREOPEN_SHADOW_JOB, runPreopenShadow, shadowKey } from "@/lib/preopenShadow/store";
import { cleanupTempDbs, freshDb } from "../db/helpers";

afterEach(cleanupTempDbs);

const TZ = "Australia/Sydney";
const D = "2030-03-04"; // Monday
const S = "2030-03-05";
const at = (d: string, hm: string): string => localToUtc(d, hm, TZ).toISOString();
const CUTOFF = at(D, "18:10");
const ASOF = at(S, "09:55");
const uni = (codes: string[], tier = "U1") => codes.map((code) => ({ code, tier }));
let nextId = 1;
const ann = (
  code: string,
  publishedAt: string,
  o: Partial<ShadowAnnouncement> = {},
): ShadowAnnouncement => ({
  id: nextId++,
  code,
  publishedAt,
  priceSensitive: true,
  type: "Earnings Release",
  title: "Results",
  ...o,
});
const pick = (announcements: ShadowAnnouncement[], universe = uni(["AAA", "BBB", "CCC"])) =>
  selectShadowCandidates({ universe, announcements, cutoff: CUTOFF, asOf: ASOF });

describe("selectShadowCandidates (D-1869)", () => {
  it("takes items strictly after the cut-off of D and at or before 09:55 of S", () => {
    const out = pick([
      ann("AAA", at(D, "18:09")), // before the cut-off: the decision knew it
      ann("BBB", at(D, "18:11")),
      ann("CCC", ASOF), // at 09:55 sharp: in
    ]);
    expect(out.map((c) => c.code)).toEqual(["BBB", "CCC"]);
    expect(pick([ann("AAA", at(S, "09:56"))])).toEqual([]);
    expect(pick([ann("AAA", CUTOFF)])).toEqual([]); // exactly the cut-off is not after it
  });

  it("ignores items that are not price-sensitive, halts, suspensions and queries, and codes outside U1/U2", () => {
    const out = pick(
      [
        ann("AAA", at(S, "08:30"), { priceSensitive: false }),
        ann("BBB", at(S, "08:31"), { type: "Trading Halt", title: "Trading halt" }),
        ann("CCC", at(S, "08:32"), {
          type: "Suspension from Quotation",
          title: "Suspension from quotation",
        }),
        ann("DDD", at(S, "08:33"), { type: "Price Query", title: "Price query" }),
        ann("EEE", at(S, "08:34")),
        ann("ZZZ", at(S, "08:35")), // not in the universe
      ],
      [...uni(["AAA", "BBB", "CCC", "DDD"]), ...uni(["EEE"], "U3")],
    );
    expect(out).toEqual([]);
  });

  it("records code, tier, the announcement ids and a fixed reason", () => {
    const a = ann("AAA", at(S, "08:30"));
    const b = ann("AAA", at(D, "19:00"));
    const [c] = selectShadowCandidates({
      universe: uni(["AAA"], "U2"),
      announcements: [a, b],
      cutoff: CUTOFF,
      asOf: ASOF,
    });
    expect(c).toEqual({
      code: "AAA",
      tier: "U2",
      annIds: [a.id, b.id].sort((x, y) => x - y),
      reason: "ps_after_cutoff",
    });
  });

  it("ranks by item count, then earliest publication, then code", () => {
    const out = pick(
      [
        ann("CCC", at(S, "08:00")),
        ann("BBB", at(S, "08:00")),
        ann("AAA", at(S, "08:05")),
        ann("AAA", at(S, "08:06")),
        ann("DDD", at(S, "07:00")),
      ],
      uni(["AAA", "BBB", "CCC", "DDD"]),
    );
    expect(out.map((c) => c.code)).toEqual(["AAA", "DDD", "BBB", "CCC"]);
  });

  it("keeps at most 20", () => {
    const codes = Array.from({ length: 30 }, (_, i) => `C${String(i).padStart(2, "0")}`);
    const out = pick(
      codes.map((c) => ann(c, at(S, "08:00"))),
      uni(codes),
    );
    expect(out).toHaveLength(PREOPEN_SHADOW_MAX);
    expect(out[0]!.code).toBe("C00");
  });
});

describe("runPreopenShadow (D-1869)", () => {
  let db: Client;
  const params = { decisionCutoff: defaultAgentParams().decisionCutoff };
  const run = (now = "2030-03-04T22:54:00.000Z") =>
    runPreopenShadow(db, { market: "AU", d: S, calendar: [], params, asOf: ASOF, now });
  const stored = async () => {
    const r = await db.execute({
      sql: "SELECT details_json, items_processed FROM run_record WHERE concurrency_key = ?",
      args: [shadowKey("AU", S)],
    });
    return r.rows.map((x) => ({
      ...JSON.parse(String(x.details_json)),
      n: Number(x.items_processed),
    }));
  };
  const insertAnn = (
    code: string,
    publishedAt: string,
    ps = 1,
    type: string | null = "Earnings Release",
  ) =>
    db.execute({
      sql: `INSERT INTO announcement (market, code, ann_id, published_at, ingested_at, type, price_sensitive, title, url, source)
            VALUES ('AU', ?, ?, ?, ?, ?, ?, 'T', NULL, 'asx_announcements')`,
      args: [code, `${code}-${publishedAt}`, publishedAt, publishedAt, type, ps],
    });
  const snap = (code: string, tier: string, halted = 0) =>
    db.execute({
      sql: `INSERT INTO universe_snapshot (market, d, code, status, tier, mcap_est, adv, halted)
            VALUES ('AU', ?, ?, 'active', ?, 1e9, 1e7, ?)`,
      args: [D, code, tier, halted],
    });

  it("stores no_feed when nothing at all was published in the window, then keeps the first row", async () => {
    db = await freshDb("main");
    await insertAnn("AAA", at(D, "10:00")); // before the cut-off: not feed evidence for the window
    expect(await run()).toBe("no_feed");
    await insertAnn("AAA", at(S, "08:00"));
    await snap("AAA", "U1");
    expect(await run()).toBe("no_feed"); // the first row stays
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      version: PREOPEN_SHADOW_VERSION,
      status: "no_feed",
      candidates: [],
      announcements: 0,
      n: 0,
    });
  });

  it("stores none when announcements arrived but nothing qualified", async () => {
    db = await freshDb("main");
    await snap("AAA", "U1");
    await insertAnn("AAA", at(S, "08:00"), 0);
    expect(await run()).toBe("none");
    expect((await stored())[0]).toMatchObject({ status: "none", candidates: [], pool: [] });
  });

  it("stores the candidates, their announcement count and the pool; halted and U3 are not in the universe", async () => {
    db = await freshDb("main");
    await snap("AAA", "U1");
    await snap("BBB", "U2");
    await snap("CCC", "U1", 1);
    await snap("DDD", "U3");
    for (const [i, c] of ["AAA", "AAA", "BBB", "CCC", "DDD"].entries()) {
      await insertAnn(c, at(S, `08:0${i}`));
    }
    expect(await run()).toBe("candidates");
    const [row] = await stored();
    expect(row.n).toBe(2);
    expect(row.candidates.map((c: { code: string }) => c.code)).toEqual(["AAA", "BBB"]);
    expect(row.announcements).toBe(3);
    expect(row.pool).toEqual(["AAA", "BBB"]);
    expect(row.d).toBe(S);
    expect(row.prevD).toBe(D);
    expect(PREOPEN_SHADOW_JOB).toBe("preopen-shadow");
  });
});
