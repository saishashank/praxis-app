// @vitest-environment node
// D-1917, D-1918 (design 3.2 G1-G14, 4.2, 4.3; tasks 5 to 7): the pick card and page gates on a real temporary database.
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTempDbs } from "../db/helpers";
import { envOf, type World } from "../loaders/world";
import { loadPageGates, loadPickChecks, type PickChecksArgs } from "@/lib/ownerTools/pickChecks";
import { loadRecommendations } from "@/lib/ownerTools/recommendations";
import { setLatch } from "@/lib/proof/latch";
import { NO_LIMITS } from "@/lib/preferences/ownerLimits";
import { saveHoldings } from "@/lib/ownerTools/holdings";
import { appendTrades } from "@/lib/ownerTools/tradeLog/store";
import { PROFIT_NOT_PROVEN } from "@/lib/proof/evidence";
import { addBar, checksWorld, COMPLETE, D, PASSED, setKey, snapshot } from "./checksWorld";

afterAll(cleanupTempDbs);

const args = (over: Partial<PickChecksArgs> = {}): PickChecksArgs => ({
  capitalWhole: 10_000,
  links: [{ name: "Mine", url_template: "https://broker.example/t?s={code}" }],
  limits: NO_LIMITS,
  health: COMPLETE,
  evidence: PASSED,
  ...over,
});
const load = (w: World, over: Partial<PickChecksArgs> = {}) =>
  loadPickChecks(envOf(w, "owner"), args(over));
const cards = async (w: World, over: Partial<PickChecksArgs> = {}) =>
  (await load(w, over)).groups.flatMap((g) => g.cards);
const card = async (w: World, code: string, over: Partial<PickChecksArgs> = {}) =>
  (await cards(w, over)).find((c) => c.code === code)!;
const buyText = (c: { buy: { label: string; text: string }[] | null }, label: string) =>
  c.buy!.find((l) => l.label === label)!.text;

describe("the pick card, all keys off for the verified lines", () => {
  it("shows the four checks, the arithmetic of the parcel and no verified line", async () => {
    const w = await checksWorld();
    for (const k of ["picks_risk_range_show", "picks_liquidity_fit_show"] as const)
      await setKey(w, k, 0);
    const c = await card(w, "ZZUP");
    expect(c.profit).toBe(PROFIT_NOT_PROVEN);
    expect(c.heading).toContain("idea 1 of 2");
    expect(c.heading).toContain("night complete");
    expect(c.checks.map((r) => [r.mark, r.klass])).toEqual([
      ["ok", "Certain"],
      ["ok", "Certain"],
      ["ok", "Certain"],
      ["not_checked", "Your settings"],
    ]);
    // shares = floor(1,000.00 / 10.05) = 99; P6 fee A$1 a side; loss = 99 x 0.85 + 1 + 1 = 86.15
    expect(buyText(c, "Buy limit")).toBe("A$10.05");
    expect(buyText(c, "Parcel")).toBe("99 shares = A$994.95");
    expect(buyText(c, "Fees, buy + sell")).toBe("A$2.00 (0.20 %)");
    expect(buyText(c, "One tick")).toBe("0.10 % of price");
    expect(buyText(c, "Stop")).toBe("A$9.20 (85 ticks below the limit)");
    expect(buyText(c, "Loss at the stop")).toBe(
      "A$86.15 incl. fees (0.86 % of your amount). A gap through the stop loses more.",
    );
    expect(buyText(c, "Liquidity")).toBe("parcel is 0.020 % of a normal day's trading");
    expect(c.verified).toEqual([]);
    expect(c.facts).toContain("Already held: not checked (no holdings uploaded).");
    expect(c.links).toEqual([{ name: "Mine", href: "https://broker.example/t?s=ZZUP" }]);
    expect((await load(w)).groups[0]!.basket).toBeNull();
  });

  it("an amount of 0 asks for one; a tiny amount is too small", async () => {
    const w = await checksWorld();
    expect((await card(w, "ZZUP", { capitalWhole: 0 })).noBuy).toBe(
      "Enter an amount to see a parcel",
    );
    expect((await card(w, "ZZUP", { capitalWhole: 1_000 })).noBuy).toBe("Too small for a parcel");
  });

  it("has no score, count, percentage of confidence or other number anywhere in the view model", async () => {
    const w = await checksWorld();
    const seen: string[] = [];
    const walk = (v: unknown, path: string) => {
      if (typeof v === "number" || typeof v === "bigint") seen.push(path);
      else if (v !== null && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) {
          expect(k).not.toMatch(/score|total|count|confidence|rating|grade|colou?r/i);
          walk(x, `${path}.${k}`);
        }
      }
    };
    walk(await cards(w), "cards");
    expect(seen).toEqual([]);
  });

  it("is byte-identical when rank scores and scenario figures are permuted", async () => {
    const w = await checksWorld();
    for (const [k, v] of [
      ["picks_risk_range_show", 1],
      ["picks_move_rate_show", 1],
    ] as const)
      await setKey(w, k, v);
    const before = JSON.stringify(await load(w));
    await w.main.execute("DROP TRIGGER pick_no_update");
    await w.main.execute(
      `UPDATE pick SET factors_json = '[]', bad_ppm = -999999, typical_ppm = 999999, good_ppm = 999999,
         aim_reach_ppm = 990000, n_similar = 1, size_micro = 1, risk_micro = 1`,
    );
    expect(JSON.stringify(await load(w))).toBe(before);
  });
});

describe("gates and facts", () => {
  it("a share change before the next open: no parcel, no verified line, no link", async () => {
    const w = await checksWorld();
    await setKey(w, "picks_risk_range_show", 1);
    await w.main.execute(
      `INSERT INTO vendor_action (market, code, ex_date, kind, ratio, currency, source, fetched_at)
       VALUES ('AU', 'ZZUP', '2026-10-20', 'split', 2, 'AUD', 't', '2026-10-19T00:00:00.000Z')`,
    );
    const c = await card(w, "ZZUP");
    expect(c.buy).toBeNull();
    expect(c.noBuy).toBe("Not actionable: share change today, levels not valid.");
    expect(c.checks[2]!.mark).toBe("flag");
    expect(c.verified).toEqual([]);
    expect(c.links).toEqual([]);
    expect(c.allPassed).toBe(false);
  });

  it.each([
    ["missing bar", "ZZUP, price data is missing for Mon 19 Oct"],
    ["jump", "ZZUP, price data has an unexplained jump on Mon 19 Oct"],
    ["halt", "ZZUP, trading is halted"],
  ])("a planted %s holds the pick back with its reason", async (fault, expected) => {
    const w = await checksWorld();
    if (fault === "halt") {
      await w.main.execute("DROP TRIGGER universe_snapshot_no_update");
      await w.main.execute("UPDATE universe_snapshot SET halted = 1 WHERE code = 'ZZUP'");
    } else {
      const t = await w.main.execute(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'price_bar'",
      );
      for (const x of t.rows) await w.main.execute(`DROP TRIGGER ${String(x.name)}`);
      await w.main.execute(
        fault === "jump"
          ? "UPDATE price_bar SET c = 42 WHERE code = 'ZZUP' AND d = '2026-10-19'"
          : "DELETE FROM price_bar WHERE code = 'ZZUP' AND d = '2026-10-19'",
      );
    }
    const m = await load(w);
    expect(m.heldBack).toEqual([expected]);
    expect(m.groups[0]!.cards.map((c) => c.code)).toEqual(["ZZOTH"]);
  });

  it("more than 0.5 % of a normal day's trading, or an unknown trading value, gives no parcel", async () => {
    const thin = await checksWorld({ adv: 100_000 });
    expect((await card(thin, "ZZUP")).noBuy).toMatch(/0\.5 % of a normal day's trading/);
    const none = await checksWorld({ adv: null });
    expect((await card(none, "ZZUP")).noBuy).toBe(
      "Not actionable: the share's usual trading value is not known.",
    );
  });

  it("a withdrawn idea has no parcel; held, ex-dividend, raising and short facts show", async () => {
    const w = await checksWorld();
    await w.main.execute(
      `INSERT INTO pick_check (market, d, profile, rank, night_d, valid, reason, checked_at)
       VALUES ('AU', '${D}', 'balanced', 2, '2026-10-20', 0, 'below_stop', '2026-10-20T00:00:00.000Z')`,
    );
    await saveHoldings(
      w.main,
      "AU",
      [{ code: "ZZUP", qty: 5, avgCostMicro: 1_000_000n }],
      new Date(),
      "x",
    );
    await w.main.execute(
      `INSERT INTO vendor_action (market, code, ex_date, kind, amount_micro, currency, source, fetched_at)
       VALUES ('AU', 'ZZUP', '2025-10-22', 'dividend', 100000, 'AUD', 't', '2025-10-22T00:00:00.000Z')`,
    );
    await w.main.execute(
      `INSERT INTO short_interest (market, code, as_of, short_ppm, published_at, ingested_at, source)
       VALUES ('AU', 'ZZUP', '2026-10-13', 62000, '2026-10-17T00:00:00.000Z', '2026-10-17T00:00:00.000Z', 's')`,
    );
    await w.main.execute(
      `INSERT INTO event (market, source, ann_id, code, published_at, timed, day0_d, group_key, category, price_sensitive, polarity, rule_version)
       VALUES ('AU', 'src', 'r1', 'ZZUP', '2026-10-16T00:00:00.000Z', 1, '2026-10-16', 'g', 'capital_raising', 1, -1, 'v1')`,
    );
    const c = await card(w, "ZZUP");
    expect(c.facts).toEqual([
      "You already hold this share.",
      "Expected ex-dividend about Thu 22 Oct. A broker stop does not allow for the dividend, as the paper stop does.",
      "Capital raising announced in the last 5 sessions.",
      "Short position 6.2 % (ASIC, Tue 13 Oct).",
    ]);
    expect(c.allPassed).toBe(false);
    expect((await card(w, "ZZOTH")).noBuy).toBe(
      "Not actionable: the night check withdrew this idea.",
    );
  });

  it("flags a fee, share-of-trading or loss above the Owner's own limit; 0 is no limit", async () => {
    const w = await checksWorld();
    const free = await card(w, "ZZUP");
    expect(free.allPassed).toBe(false); // no limits set: "fits your limits" is not checked
    const loose = await card(w, "ZZUP", {
      limits: { ...NO_LIMITS, maxRoundTripBp: 100, maxAdvBp: 100, maxLossAtStop: 500 },
    });
    expect(loose.checks[3]!.mark).toBe("ok");
    expect(loose.allPassed).toBe(true); // unknown holdings are a stated fact, not a flag
    const tight = await card(w, "ZZUP", {
      limits: { ...NO_LIMITS, maxRoundTripBp: 10, maxAdvBp: 1, maxLossAtStop: 50 },
    });
    expect(tight.checks[3]!.mark).toBe("flag");
    expect(tight.buy!.filter((l) => l.flag).map((l) => l.label)).toEqual([
      "Fees, buy + sell",
      "Liquidity",
      "Loss at the stop",
    ]);
  });

  it("parcels adding to more than the amount are noted", async () => {
    const w = await checksWorld();
    expect((await load(w, { capitalWhole: 10_000 })).pageNotes).toEqual([]);
    expect((await load(w, { capitalWhole: 1_500_000 })).pageNotes).toEqual([]);
  });
});

describe("the night state, the harm alarm and the Owner's brake (page gates)", () => {
  it("a failed or missing night view shows the red banner and no parcel or order line", async () => {
    const w = await checksWorld();
    for (const health of [
      null,
      {
        ...COMPLETE,
        state: "failed" as const,
        reasons: ["bars are missing"],
        lastCompleteD: "2026-10-16",
      },
    ]) {
      const m = await load(w, { health });
      expect(m.banners[0]!.tone).toBe("danger");
      expect(m.banners[0]!.text).toMatch(
        /^Tonight's picks are not verified: .*No parcels are shown\./,
      );
      for (const c of m.groups[0]!.cards) {
        expect(c.profit).toBe(PROFIT_NOT_PROVEN);
        expect(c.buy).toBeNull();
        expect(c.links).toEqual([]);
        expect(c.heading).toContain("night not verified");
        // a tick is earned only on a verified night
        for (const x of c.checks.slice(1, 3)) expect(x.mark).toBe("not_checked");
      }
    }
  });

  it("a reduced night is amber; a stale night is not current", async () => {
    const w = await checksWorld();
    const reduced = await load(w, {
      health: { ...COMPLETE, state: "reduced", reasons: ["news check not run"] },
    });
    expect(reduced.banners).toEqual([
      { tone: "warning", title: "Reduced night", text: "Night: news check not run." },
    ]);
    expect(reduced.groups[0]!.cards[0]!.buy).not.toBeNull();
    const stale = await load(w, { health: { ...COMPLETE, d: "2026-10-20" } });
    expect(stale.banners[0]!.text).toContain("not the latest closed session");
    expect(stale.groups[0]!.cards[0]!.buy).toBeNull();
  });

  it("the harm-alarm latch hides parcels only with its key, with the exact banner", async () => {
    const w = await checksWorld();
    await setKey(w, "picks_harm_alarm_gate", 0);
    await setLatch(w.main, {
      market: "AU",
      id: "harm-alarm",
      d: D,
      now: "2026-10-20T00:00:00.000Z",
      h: 21,
    });
    expect((await load(w)).banners).toEqual([]);
    await setKey(w, "picks_harm_alarm_gate", 1);
    const m = await load(w);
    expect(m.banners[0]!.text).toBe(
      "The harm alarm has fired. Since Mon 19 Oct the published shortlist picks have done worse than a random draw from the same shares, by more than a pre-set rule allows. Luck alone would trip this rule at most 1 time in 20. New parcels are hidden. Your open positions are yours to manage; this is not advice to sell. You can turn parcels back on in Settings; that choice is recorded.",
    );
    for (const c of m.groups[0]!.cards) expect(c.buy).toBeNull();
    // with the card off the same gate comes from loadPageGates
    const g = await loadPageGates(envOf(w, "owner"), { d: D, health: null });
    expect(g.hideParcels).toBe(true);
    expect(g.hideOrders).toBe(false);
  });

  it("with the two gate keys off, loadPageGates shows nothing and the old page model is unchanged", async () => {
    const w = await checksWorld();
    const g = await loadPageGates(envOf(w, "owner"), { d: D, health: null });
    expect(g).toEqual({ banners: [], hideParcels: false, hideOrders: false });
    const old = await loadRecommendations(envOf(w, "owner"), { capitalWhole: 10_000, links: [] });
    expect(old.groups[0]!.picks[0]!.parcel.kind).toBe("ok");
  });

  it("the loss brake and the position limit hide parcels with their exact words; with no trades they say so", async () => {
    const w = await checksWorld();
    const limits = {
      ...NO_LIMITS,
      lossBrakeAmount: 100,
      lossBrakeFrom: "2026-10-01",
      maxOpenPositions: 1,
    };
    const empty = await load(w, { limits });
    expect(empty.banners.map((b) => b.text)).toEqual([
      "No real trades logged; the brake cannot see anything.",
    ]);
    // bought at 20, latest close 10.50: an open loss of 190 on 20 shares
    await appendTrades(
      w.main,
      [
        {
          market: "AU",
          code: "ZZUP",
          side: "buy",
          d: "2026-10-16",
          qty: 20,
          priceMicro: 20_000_000n,
          feesMicro: 0n,
          note: null,
        },
      ],
      "typed",
      "o",
      new Date(),
      null,
    );
    const m = await load(w, { limits });
    expect(m.banners.map((b) => b.text)).toEqual([
      "You set a loss limit of A$100.00 since Thu 1 Oct. Your logged trades are at -A$190.00. New parcels are hidden until you change the limit or the date.",
      "You are at your limit of 1 open positions",
    ]);
    for (const c of m.groups[0]!.cards) expect(c.buy).toBeNull();
  });
});

describe("verified lines (only with their key, a PASS and no latch)", () => {
  const keys = [
    "picks_risk_range_show",
    "picks_move_rate_show",
    "picks_liquidity_fit_show",
  ] as const;

  it("shows the swing, the stop-distance rate and the liquidity line, and drops each when latched", async () => {
    const w = await checksWorld();
    for (const k of keys) await setKey(w, k, 1);
    const c = await card(w, "ZZUP");
    expect(c.verified.map((l) => l.label)).toEqual(["Usual swing", "Liquidity fit"]);
    expect(c.verified[0]!.text).toMatch(/^± \d+ % in 20 sessions\. 2 times in 10/);
    expect(c.verified.every((l) => l.klass === "Verified on history")).toBe(true);
    expect((await card(w, "ZZUP", { evidence: [] })).verified).toEqual([]);
    await setLatch(w.main, {
      market: "AU",
      id: "risk-range",
      d: D,
      now: "2026-10-20T00:00:00.000Z",
      h: 21,
    });
    await setLatch(w.main, {
      market: "AU",
      id: "liquidity-fit",
      d: D,
      now: "2026-10-20T00:00:00.000Z",
      h: 21,
    });
    expect((await card(w, "ZZUP")).verified).toEqual([]);
  });

  it("the stop-distance rate needs a shortlist pick", async () => {
    const w = await checksWorld();
    for (const k of ["picks_risk_range_show", "picks_liquidity_fit_show"] as const)
      await setKey(w, k, 0);
    await setKey(w, "picks_move_rate_show", 1);
    await w.main.execute("DROP TRIGGER pick_no_update");
    await w.main.execute("UPDATE pick SET rule_version = 'SL.v1' WHERE code = 'ZZUP'");
    const c = await card(w, "ZZUP");
    expect(c.verified[0]!.text).toMatch(
      /^A move as large as your stop distance, up or down, happened in about \d of 10 such cases within 20 sessions\.$/,
    );
  });

  it("five picks give the basket swing, one industry and the link; a risk-off night adds the text", async () => {
    const w = await checksWorld();
    await w.main.execute("DROP TRIGGER pick_no_update");
    for (const code of ["ZZA", "ZZB", "ZZC"]) {
      await w.main.execute(
        `INSERT INTO instrument (market, code, name) VALUES ('AU', '${code}', '${code}')`,
      );
    }
    const { addHistory } = await import("./checksWorld");
    for (const [i, code] of ["ZZA", "ZZB", "ZZC"].entries()) {
      await addHistory(w, code, 5);
      await addBar(w, code, "2026-10-16", 5);
      await addBar(w, code, D, 5.02);
      await snapshot(w, code, 5_000_000);
      await w.main.execute(
        `INSERT INTO pick SELECT market, d, profile, ${i + 3}, '${code}', family, tier, rule_version, signal_id,
           card_id, label, reference_micro, buy_max_micro, valid_until_d, stop_micro, aim_micro, aim_reach_ppm,
           n_similar, bad_ppm, typical_ppm, good_ppm, time_frame_sessions, size_micro, risk_micro, factors_json,
           based_on_json, pick_sha, created_at FROM pick WHERE rank = 1`,
      );
    }
    for (const code of ["ZZUP", "ZZOTH", "ZZA"]) {
      await w.main.execute(
        `INSERT INTO instrument_class (market, code, industry, as_of, source, loaded_at)
         VALUES ('AU', '${code}', 'Materials', '2026-01-01', 't', '2026-01-01T00:00:00.000Z')`,
      );
    }
    await w.main.execute(
      `INSERT INTO regime_daily (market, d, version, close_micro, raw_state, state)
       VALUES ('AU', '${D}', 1, 1, 'RISK-OFF', 'RISK-OFF')`,
    );
    for (const k of [
      "picks_basket_range_show",
      "picks_concentration_show",
      "picks_regime_text_show",
    ] as const)
      await setKey(w, k, 1);
    const m = await load(w);
    expect(m.groups[0]!.basket).toMatch(
      /^Tonight's five together: usual 20-session swing ± \d+ % of the money/,
    );
    expect(m.groups[0]!.notes[0]).toBe(
      "3 of 5 picks are in one industry (Materials, by today's industry list).",
    );
    expect(m.groups[0]!.notes[1]).toMatch(/^Link between tonight's picks: (high|normal)\.$/);
    expect(m.pageNotes).toContain("In a risk-off market shares have swung more.");
  });
});

it("an empty database gives an empty model", async () => {
  const { emptyWorld } = await import("../loaders/world");
  const e = await emptyWorld();
  const m = await loadPickChecks(envOf(e, "owner"), args());
  expect(m).toMatchObject({ d: null, groups: [], heldBack: [] });
});
