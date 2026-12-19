// @vitest-environment node
// D-1894: the three R3 shadow challengers: F4 `price_floor`, F4 `u2_quiet` and F3 `category_no_runup`.
// The v1 default is untouched. Synthetic ZZ data only.
import { describe, expect, it } from "vitest";
import { runFamilies } from "@/lib/agents/families";
import { inRunupTopFifth } from "@/lib/agents/families/relative";
import { buildAgentParams, defaultAgentParams } from "@/lib/agents/params";
import { CONFIG_KEYS, type ConfigKey } from "@/lib/config/keys";
import {
  CENT,
  DOLLAR,
  SESSIONS_N,
  dayAgo,
  ev,
  factsOf,
  inputsOf,
  makeBars,
  rising,
  wobble,
} from "../../fixtures/agents/families/builders";

const p = defaultAgentParams();
const withKeys = (over: Partial<Record<ConfigKey, unknown>>) =>
  buildAgentParams((k) => (k in over ? over[k] : CONFIG_KEYS[k].default));
const N = SESSIONS_N;

type Out = ReturnType<typeof runFamilies>;
const f = (out: Out, family: string) =>
  [...out.candidates, ...out.blocked].filter((c) => c.family === family);

/** Uptrend, then three sharp down days (a 12 % fall over five sessions); `scale` divides every close. */
const fall =
  (scale = 1n) =>
  (i: number): bigint => {
    const base = rising(CENT)(Math.min(i, N - 4));
    const k = BigInt(Math.max(0, i - (N - 4)));
    return (base * (100n - 4n * k)) / 100n / scale;
  };

describe("F4 price_floor (D-1894)", () => {
  const floor = withKeys({ f4_entry_variant: "price_floor" });
  const run = (scale: bigint, params = floor) =>
    f(
      runFamilies(inputsOf([factsOf("ZZL", "U1", makeBars({ close: fall(scale) }), p)]), params),
      "F4",
    );

  it("v1 enters a cheap oversold stock; the variant skips a close below A$0.50", () => {
    expect(run(10n, p)).toHaveLength(1);
    expect(run(10n)).toHaveLength(0);
  });

  it("the variant keeps a stock closing at A$0.50 or more, with the extra rule traced", () => {
    const out = run(1n);
    expect(out).toHaveLength(1);
    const r = out[0]!.rules.find((x) => x.id === "price_floor")!;
    expect(r.pass).toBe(true);
    // v1 carries no price_floor rule
    expect(run(1n, p)[0]!.rules.some((x) => x.id === "price_floor")).toBe(false);
  });
});

describe("F4 u2_quiet (D-1894)", () => {
  const quiet = withKeys({ f4_entry_variant: "u2_quiet" });
  const code = (tier: "U1" | "U2") => factsOf("ZZQ", tier, makeBars({ close: fall() }), p);
  const note = (ago: number, polarity: 1 | -1 = 1, priceSensitive = false) =>
    ev({ code: "ZZQ", day0: dayAgo(ago), category: "other", polarity, priceSensitive });

  it("takes a U2 reversal with no announcement, traced; U1 is not traded", () => {
    const out = f(runFamilies(inputsOf([code("U2")]), quiet), "F4");
    expect(out).toHaveLength(1);
    expect(out[0]!.rules.find((r) => r.id === "no_announcement")!.pass).toBe(true);
    expect(f(runFamilies(inputsOf([code("U1")]), quiet), "F4")).toHaveLength(0);
  });

  it("an announcement of any kind on D or the two sessions before blocks; the fourth session back does not", () => {
    for (const ago of [0, 1, 2]) {
      const e = [note(ago)];
      expect(f(runFamilies(inputsOf([code("U2")], { events: e }), quiet), "F4")).toHaveLength(0);
    }
    const old = [note(3)];
    expect(f(runFamilies(inputsOf([code("U2")], { events: old }), quiet), "F4")).toHaveLength(1);
  });

  it("emits nothing without event coverage (no news cannot be checked)", () => {
    const out = runFamilies(inputsOf([code("U2")], { eventCoverage: false }), quiet);
    expect(f(out, "F4")).toHaveLength(0);
  });

  it("the plain reversal5_u2 variant is unchanged: an announcement does not block it", () => {
    const rev = withKeys({ f4_entry_variant: "reversal5_u2" });
    const out = runFamilies(inputsOf([code("U2")], { events: [note(1)] }), rev);
    expect(f(out, "F4")).toHaveLength(1);
  });
});

describe("F3 category_no_runup (D-1894)", () => {
  const mode = withKeys({ f3_surprise_mode: "category_no_runup" });
  /** Flat, then a `pct` percent rise over the 5 sessions before D (D keeps the new level). */
  const ramped = (name: string, pct: bigint) =>
    factsOf(
      name,
      "U1",
      makeBars({
        close: (i) => (i < N - 6 ? 2n * DOLLAR : (2n * DOLLAR * (100n + pct)) / 100n),
      }),
      p,
    );
  const flat = (name: string) => factsOf(name, "U1", makeBars({ close: wobble(2n * DOLLAR) }), p);
  const crowd = (n: number, prefix = "ZZP") =>
    Array.from({ length: n }, (_, i) => flat(`${prefix}${i}`));
  const event = () => ev({ code: "ZZE", category: "results", polarity: 1, ar: "0.04", vol: "2" });
  const run = (codes: ReturnType<typeof flat>[], params = mode) =>
    f(runFamilies(inputsOf(codes, { events: [event()] }), params), "F3");

  it("v1 is unchanged: the same run-up still enters under the default mode", () => {
    expect(run([ramped("ZZE", 20n), ...crowd(24)], p)).toHaveLength(1);
  });

  it("skips a code in the top fifth of the night's pre-announcement return", () => {
    expect(run([ramped("ZZE", 20n), ...crowd(24)])).toHaveLength(0);
  });

  it("keeps a code with a flat run-in, and one that rose but is outside the top fifth", () => {
    const out = run([flat("ZZE"), ...crowd(24)]);
    expect(out).toHaveLength(1);
    expect(out[0]!.rules.find((r) => r.id === "no_pre_announcement_runup")!.pass).toBe(true);
    const peersUp = Array.from({ length: 10 }, (_, i) => ramped(`ZZU${i}`, 10n));
    expect(run([ramped("ZZE", 3n), ...peersUp, ...crowd(14)])).toHaveLength(1);
  });

  it("with a cross-section under 20 codes, the fixed +10 % line decides", () => {
    expect(run([ramped("ZZE", 11n), ...crowd(4)])).toHaveLength(0);
    expect(run([ramped("ZZE", 9n), ...crowd(4)])).toHaveLength(1);
  });

  it("reads only bars before the announcement day (a jump on D itself does not count)", () => {
    const jumpOnD = factsOf(
      "ZZE",
      "U1",
      makeBars({ close: wobble(2n * DOLLAR), last: { close: 4n * DOLLAR } }),
      p,
    );
    const r = inRunupTopFifth([jumpOnD, ...crowd(24)], "ZZE");
    expect(r.flagged).toBe(false);
  });
});
