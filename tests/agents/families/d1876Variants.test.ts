// @vitest-environment node
// D-1876: F4 `rebound_rel` (quiet relative fall, no news) and F1 `turnover_cont` (heavy-volume relative
// rise, no bad news). Both shadow challengers; the v1 default is untouched. Synthetic ZZ data only.
import { describe, expect, it } from "vitest";
import { runFamilies } from "@/lib/agents/families";
import { buildAgentParams, defaultAgentParams } from "@/lib/agents/params";
import type { CodeFacts, Tier } from "@/lib/agents/families/types";
import { CONFIG_KEYS, type ConfigKey } from "@/lib/config/keys";
import { cmpRat } from "@/lib/money/rational";
import {
  DOLLAR,
  SESSIONS_N,
  dayAgo,
  ev,
  factsOf,
  inputsOf,
  makeBars,
  override,
} from "../../fixtures/agents/families/builders";

const p = defaultAgentParams();
const withKeys = (over: Partial<Record<ConfigKey, unknown>>) =>
  buildAgentParams((k) => (k in over ? over[k] : CONFIG_KEYS[k].default));
const N = SESSIONS_N;
const rebound = withKeys({ f4_entry_variant: "rebound_rel" });
const cont = withKeys({ f1_momentum_variant: "turnover_cont" });

type Shape = {
  /** Percent move over the last five sessions (negative = fall). */
  readonly pct: number;
  /** Raw volume of the last five sessions (the base is 1,000,000). */
  readonly recentVolume?: bigint;
  readonly tier?: Tier;
  readonly industry?: string | null;
};

const code = (name: string, s: Shape): CodeFacts =>
  override(
    factsOf(
      name,
      s.tier ?? "U1",
      makeBars({
        close: (i) => (i < N - 5 ? 2n * DOLLAR : (2n * DOLLAR * BigInt(100 + s.pct)) / 100n),
        volume: (i) => (i >= N - 5 ? (s.recentVolume ?? 1_000_000n) : 1_000_000n),
      }),
      p,
    ),
    { industry: s.industry === undefined ? "Mining" : s.industry },
  );

/** Five flat peers of the same industry (median 5-session return 0). */
const flatPeers = (): CodeFacts[] => [0, 1, 2, 3, 4].map((i) => code(`ZZP${i}`, { pct: 0 }));

type Out = ReturnType<typeof runFamilies>;
const f4 = (out: Out) => out.candidates.filter((c) => c.family === "F4");
const f1 = (out: Out) => out.candidates.filter((c) => c.family === "F1");
const news = (c: string, ago: number, polarity: 1 | -1, priceSensitive = true) =>
  ev({ code: c, day0: dayAgo(ago), category: "other", polarity, priceSensitive });

describe("F4 rebound_rel (D-1876)", () => {
  const faller = (over: Partial<Shape> = {}) => code("ZZF", { pct: -10, ...over });
  const run = (codes: CodeFacts[], over: Parameters<typeof inputsOf>[1] = {}) =>
    f4(runFamilies(inputsOf(codes, over), rebound));

  it("fires on a quiet relative fall with no news, with a full rule trace and no SMA200 rule", () => {
    const out = run([faller(), ...flatPeers()]);
    expect(out.map((c) => c.code)).toEqual(["ZZF"]);
    const ids = out[0]!.rules.map((r) => r.id);
    expect(ids).toEqual(["atr_warm", "relative_fall", "quiet_turnover", "no_news"]);
    expect(out[0]!.rules.every((r) => r.pass)).toBe(true);
    expect(ids).not.toContain("close_above_sma_trend");
  });

  it("v1 is unchanged: the same fall under the default variant gives no F4 candidate", () => {
    const out = f4(runFamilies(inputsOf([faller(), ...flatPeers()]), p));
    expect(out).toHaveLength(0);
  });

  it("needs a fall relative to the industry: a sector-wide fall does not fire", () => {
    const sector = [0, 1, 2, 3, 4].map((i) => code(`ZZP${i}`, { pct: -10 }));
    expect(run([faller(), ...sector])).toHaveLength(0);
  });

  it("a fall under the 8 % relative threshold does not fire; exactly 8 % does", () => {
    expect(run([faller({ pct: -7 }), ...flatPeers()])).toHaveLength(0);
    expect(run([faller({ pct: -8 }), ...flatPeers()]).map((c) => c.code)).toEqual(["ZZF"]);
  });

  it("trades U1 and U2; U3 is not traded", () => {
    expect(run([faller({ tier: "U2" }), ...flatPeers()]).map((c) => c.code)).toEqual(["ZZF"]);
    expect(run([faller({ tier: "U3" }), ...flatPeers()])).toHaveLength(0);
  });

  it("is blocked by a price-sensitive event of either polarity within 20 sessions", () => {
    for (const polarity of [1, -1] as const) {
      for (const ago of [10, 19]) {
        const out = run([faller(), ...flatPeers()], { events: [news("ZZF", ago, polarity)] });
        expect(out).toHaveLength(0);
      }
    }
  });

  it("is not blocked by an old event (20 sessions or more) or one that is not price sensitive", () => {
    expect(run([faller(), ...flatPeers()], { events: [news("ZZF", 20, -1)] })).toHaveLength(1);
    expect(run([faller(), ...flatPeers()], { events: [news("ZZF", 25, 1)] })).toHaveLength(1);
    expect(run([faller(), ...flatPeers()], { events: [news("ZZF", 3, -1, false)] })).toHaveLength(
      1,
    );
    // another code's news does not block this code
    expect(run([faller(), ...flatPeers()], { events: [news("ZZP0", 3, -1)] })).toHaveLength(1);
  });

  it("is blocked by high turnover (ratio above 1.25) and allowed at exactly 1.25", () => {
    expect(run([faller({ recentVolume: 1_250_000n }), ...flatPeers()])).toHaveLength(1);
    expect(run([faller({ recentVolume: 1_300_000n }), ...flatPeers()])).toHaveLength(0);
  });

  it("emits nothing with event coverage off, and nothing with the ASX source off", () => {
    const codes = [faller(), ...flatPeers()];
    expect(f4(runFamilies(inputsOf(codes, { eventCoverage: false }), rebound))).toHaveLength(0);
    const off = inputsOf(codes, { sources: { asx: "off", asic: "on" } });
    expect(f4(runFamilies(off, rebound))).toHaveLength(0);
  });

  it("the 20-session leg also qualifies (relative fall of 15 % over 20 sessions)", () => {
    // flat, then a 15 % step 12 sessions ago: the 5-session return is 0, the 20-session return -15 %
    const slow = override(
      factsOf(
        "ZZL",
        "U1",
        makeBars({ close: (i) => (i < N - 12 ? 2n * DOLLAR : (2n * DOLLAR * 85n) / 100n) }),
        p,
      ),
      { industry: "Mining" },
    );
    const out = run([slow, ...flatPeers()]);
    expect(out.map((c) => c.code)).toEqual(["ZZL"]);
  });

  it("ranks the largest relative fall first and is deterministic", () => {
    const codes = [
      code("ZZ1", { pct: -9 }),
      code("ZZ2", { pct: -20 }),
      code("ZZ3", { pct: -12 }),
      ...flatPeers(),
    ];
    const out = run(codes);
    expect(out).toHaveLength(3);
    const rank = (c: string) => out.find((x) => x.code === c)!.rank[0]!;
    expect(cmpRat(rank("ZZ2"), rank("ZZ3"))).toBe(1);
    expect(cmpRat(rank("ZZ3"), rank("ZZ1"))).toBe(1);
    const again = run([...codes].reverse());
    expect(again.map((c) => [c.code, c.rankText])).toEqual(out.map((c) => [c.code, c.rankText]));
  });
});

describe("F1 turnover_cont (D-1876)", () => {
  const riser = (over: Partial<Shape> = {}) =>
    code("ZZR", { pct: 12, recentVolume: 3_000_000n, ...over });
  const run = (codes: CodeFacts[], over: Parameters<typeof inputsOf>[1] = {}) =>
    f1(runFamilies(inputsOf(codes, over), cont));

  it("fires on a heavy relative rise with no negative event, with a full rule trace", () => {
    const out = run([riser(), ...flatPeers()]);
    expect(out.map((c) => c.code)).toEqual(["ZZR"]);
    expect(out[0]!.rules.map((r) => r.id)).toEqual([
      "atr_warm",
      "relative_rise",
      "heavy_turnover",
      "no_negative_event",
    ]);
    expect(out[0]!.rules.every((r) => r.pass)).toBe(true);
  });

  it("v1 is unchanged: the default variant keeps the v1 entry rules (no relative-rise rule)", () => {
    const v1 = f1(runFamilies(inputsOf([riser(), ...flatPeers()]), p));
    for (const c of v1) {
      const ids = c.rules.map((r) => r.id);
      expect(ids).toContain("high_lookback");
      expect(ids).not.toContain("relative_rise");
    }
  });

  it("needs a relative rise of 8 %: 7 % fails, 8 % passes", () => {
    expect(run([riser({ pct: 7 }), ...flatPeers()])).toHaveLength(0);
    expect(run([riser({ pct: 8 }), ...flatPeers()])).toHaveLength(1);
  });

  it("needs turnover of at least 2.0: 1.9 fails, 2.0 passes", () => {
    expect(run([riser({ recentVolume: 1_900_000n }), ...flatPeers()])).toHaveLength(0);
    expect(run([riser({ recentVolume: 2_000_000n }), ...flatPeers()])).toHaveLength(1);
  });

  it("is blocked by a negative event in the event window, not by a positive one", () => {
    expect(run([riser(), ...flatPeers()], { events: [news("ZZR", 2, -1)] })).toHaveLength(0);
    expect(run([riser(), ...flatPeers()], { events: [news("ZZR", 2, 1)] })).toHaveLength(1);
    const window = p.windows.f4EventWindow;
    expect(run([riser(), ...flatPeers()], { events: [news("ZZR", window, -1)] })).toHaveLength(1);
  });

  it("trades U1 and U2; U3 is not traded", () => {
    expect(run([riser({ tier: "U2" }), ...flatPeers()])).toHaveLength(1);
    expect(run([riser({ tier: "U3" }), ...flatPeers()])).toHaveLength(0);
  });

  it("does not need event coverage (only a negative event can block)", () => {
    const inputs = inputsOf([riser(), ...flatPeers()], { eventCoverage: false });
    expect(f1(runFamilies(inputs, cont))).toHaveLength(1);
  });

  it("ranks the largest relative rise first and is deterministic", () => {
    const codes = [
      code("ZZ1", { pct: 9, recentVolume: 3_000_000n }),
      code("ZZ2", { pct: 25, recentVolume: 3_000_000n }),
      code("ZZ3", { pct: 15, recentVolume: 3_000_000n }),
      ...flatPeers(),
    ];
    const out = run(codes);
    expect(out).toHaveLength(3);
    const rank = (c: string) => out.find((x) => x.code === c)!.rank[0]!;
    expect(cmpRat(rank("ZZ2"), rank("ZZ3"))).toBe(1);
    expect(cmpRat(rank("ZZ3"), rank("ZZ1"))).toBe(1);
    const again = run([...codes].reverse());
    expect(again.map((c) => [c.code, c.rankText])).toEqual(out.map((c) => [c.code, c.rankText]));
  });
});
