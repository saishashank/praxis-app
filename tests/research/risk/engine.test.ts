// @vitest-environment node
// D-1922: the engine's statistics and verdict rules on planted data. No real data.
import { describe, expect, it } from "vitest";
import {
  decide,
  fitW0,
  regimeBlocks,
  regimeFit,
  riskRange,
  runM1,
  runTierA,
  runTierB,
  TIER_B_CORE,
  TIER_B_EXTRA,
  type Constants,
  type Stage1Proof,
} from "@/lib/research/risk/engine";
import { runPlacebo } from "@/lib/research/risk/placebo";
import {
  benjaminiHochberg,
  holm,
  inflation,
  lag1,
  partialSpearman,
  pAbove,
  pBelow,
  seedRule,
  spearman,
  summarise,
  tQuantile,
  weightedQuantile,
  zOf,
} from "@/lib/research/risk/stats";
import {
  bandRates,
  drawBaskets,
  kpairsIndustry,
  lexitValue,
  lfitPlacebo,
  pairsOf,
  partialValue,
  ranking,
  t2Value,
  topFiveBasket,
  vstateValue,
} from "@/lib/research/risk/values";
import { planted, plantedSection, row, u } from "./synth";

const secs = planted(48);
const proof: Stage1Proof = { kind: "stage1-proof", sha: "x" };

describe("statistics", () => {
  it("block t: lag-1 inflation only for positive autocorrelation", () => {
    expect(inflation(-0.5)).toBe(1);
    expect(inflation(0.5)).toBeCloseTo(Math.sqrt(3), 12);
    expect(inflation(5)).toBeCloseTo(Math.sqrt(1.99 / 0.01), 9);
    const trend = [1, 2, 3, 4, 5, 6, 7, 8];
    expect(lag1(trend)).toBeGreaterThan(0.5);
    expect(summarise(trend).se).toBeGreaterThan(Math.sqrt(6 / 8));
    expect(lag1([1, 1, 1])).toBe(0);
    expect(summarise([]).mean).toBe(0);
  });

  it("p-values and bounds come from the Student t", () => {
    expect(tQuantile(0.975, 54)).toBeCloseTo(2.0049, 3);
    expect(tQuantile(0.9975, 54)).toBeCloseTo(2.927, 3);
    expect(pAbove(0.5, 0.05, 54, 0.4)).toBeCloseTo(0.0251, 3);
    expect(pBelow(0.8, 0.05, 54, 0.86)).toBeLessThan(0.2);
    expect([
      pAbove(1, 0, 5, 0),
      pAbove(0, 0, 5, 0),
      pBelow(0, 0, 5, 1),
      pBelow(2, 0, 5, 1),
    ]).toEqual([0, 1, 0, 1]);
    expect([pAbove(1, 1, 0, 0), pBelow(1, 1, 0, 0)]).toEqual([1, 1]);
    expect([zOf(0, 0), zOf(1, 0), zOf(2, 1)]).toEqual([0, Infinity, 2]);
  });

  it("Holm steps down and BH steps up", () => {
    const h = holm([0.04, 0.001, 0.02, 0.5], 0.025);
    expect(h.adjusted.map((x) => +x.toFixed(4))).toEqual([0.08, 0.004, 0.06, 0.5]);
    expect(h.level[1]).toBeCloseTo(0.00625, 12);
    expect(benjaminiHochberg([0.04, 0.001, 0.02, 0.5]).map((x) => +x.toFixed(4))).toEqual([
      0.0533, 0.004, 0.04, 0.5,
    ]);
  });

  it("ranks, partial ranks and weighted quantiles", () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).toBeCloseTo(1, 12);
    expect(spearman([1, 1, 1], [1, 2, 3])).toBeNull();
    expect(spearman([1, 2], [1, 2])).toBeNull();
    // a copy of the held measure carries nothing
    const z = [1, 5, 2, 8, 3, 9, 4];
    const y = [2, 4, 3, 9, 1, 8, 7];
    expect(partialSpearman(z, y, z)).toBe(0);
    expect(
      partialSpearman(
        z.map((v) => v * 3 + 1),
        y,
        z,
      ),
    ).toBe(0);
    expect(partialSpearman([1, 1, 1], y.slice(0, 3), z.slice(0, 3))).toBeNull();
    expect(weightedQuantile([3, 1, 2], [1, 1, 1], 0.8)).toBe(3);
    expect(weightedQuantile([3, 1, 2], [0.1, 1, 1], 0.8)).toBe(2);
    expect(() => weightedQuantile([], [], 0.5)).toThrow();
  });

  it("the placebo seed rule: 17 of 20 within 2 SE and a small mean z", () => {
    const noise = (s: number): number[] =>
      Array.from({ length: 40 }, (_, i) => u(`n|${s}|${i}`) - 0.5);
    expect(seedRule(Array.from({ length: 20 }, (_, s) => noise(s))).pass).toBe(true);
    expect(seedRule(Array.from({ length: 20 }, (_, s) => noise(s).map((v) => v + 0.2))).pass).toBe(
      false,
    );
    expect(seedRule([noise(1)]).pass).toBe(false);
    expect(seedRule(Array.from({ length: 20 }, () => [1])).pass).toBe(false);
  });
});

describe("planted positive and negative controls", () => {
  it("M1 finds planted persistence and fails without it", () => {
    const yes = runM1(secs, { eras: true });
    expect(yes.verdict).toBe("PASS");
    expect(yes.lower!).toBeGreaterThan(0.4);
    expect(yes.eraMeans["2022"]).toBeGreaterThan(0.3);
    const no = runM1(planted(48, { persist: false }), { eras: true });
    expect(no.verdict).toBe("FAIL");
    expect(Math.abs(no.statistic!)).toBeLessThan(0.1);
    // a missing era fails the verdict but not the development leg
    expect(runM1(planted(10), { eras: true, minBlocks: 5 }).verdict).toBe("FAIL");
    expect(runM1(planted(10), { eras: false, minBlocks: 5 }).verdict).toBe("PASS");
    expect(runM1(planted(10), { eras: false }).verdict).toBe("INCONCLUSIVE");
    expect(runM1([], { eras: false }).statistic).toBeNull();
  });

  const fit = fitW0(secs, { extra: true });
  const c: Constants = fit.constants;

  it("the W0 fit returns the constants and block sds, never R-regime", () => {
    expect(c.q).toBeGreaterThan(0.8);
    expect(c.qBasket).toBeGreaterThan(0);
    expect(c.edges[0]).toBeLessThan(c.edges[1]);
    expect(c.rates[0]).toBeGreaterThan(c.rates[2]);
    expect(c.linkThirds[0]).toBeLessThanOrEqual(c.linkThirds[1]);
    expect(Object.keys(fit.blockSd)).not.toContain("R-regime");
    expect(fit.blockSd["V-state"]).toBeGreaterThan(0);
    expect(fitW0(secs, { extra: false }).blockSd["L-exit"]).toBeUndefined();
    expect(riskRange(c.q, 0.02)).toBeCloseTo(c.q * 0.02 * Math.sqrt(20), 12);
  });

  it("Tier A passes on data that matches its constants and reports Holm and BH", () => {
    const a = runTierA(secs, c);
    expect(a.map((r) => r.id)).toEqual(["T2", "P1b", "S-move", "L-fit"]);
    const by = Object.fromEntries(a.map((r) => [r.id, r]));
    expect(by.T2!.verdict).toBe("PASS");
    expect(by["S-move"]!.verdict).toBe("PASS");
    expect(by["S-move"]!.checks.ordered).toBe(true);
    expect(by["L-fit"]!.verdict).toBe("PASS");
    for (const r of a) expect(r.pHolm).toBeGreaterThanOrEqual(r.p);
  });

  it("T2 is HARM when the range is far too narrow and FAIL when the top five disagree", () => {
    const narrow = runTierA(secs, { ...c, q: c.q * 0.3, qBasket: c.qBasket * 0.3 });
    expect(narrow[0]!.verdict).toBe("HARM");
    expect(narrow[1]!.verdict).toBe("HARM");
    const wide = runTierA(secs, { ...c, q: c.q * 10, rates: [0.1, 0.1, 0.1] });
    expect(wide[0]!.verdict).toBe("FAIL");
    expect(wide[2]!.verdict).toBe("FAIL");
    expect(wide[2]!.checks.stable).toBe(false);
    const few = runTierA(planted(48, { names: 30 }), c);
    expect(few[2]!.verdict).toBe("INCONCLUSIVE");
    expect(few[2]!.p).toBe(1);
  });

  it("Tier B passes planted incremental signal; a copy of sigma60 fails V-long and V-range", () => {
    const tests = [...TIER_B_CORE, ...TIER_B_EXTRA];
    const b = runTierB({ secs, pooled: secs, proof, tests });
    const by = Object.fromEntries(b.map((r) => [r.id, r]));
    for (const id of tests) expect([id, by[id]!.verdict]).toEqual([id, "PASS"]);
    const copies = secs.map((s) => ({
      ...s,
      rows: s.rows.map((r) => ({ ...r, vLong: r.sigma60, vRange: r.sigma60 })),
    }));
    const copy = runTierB({ secs: copies, pooled: secs, proof, tests: ["V-long", "V-range"] });
    for (const r of copy) {
      expect(r.verdict).toBe("FAIL");
      expect(r.statistic).toBe(0);
    }
    expect(() => runTierB({ secs, pooled: secs, proof, tests: ["V-nothing"] })).toThrow(/unknown/);
  });

  it("R-regime refuses without the Stage 1 proof and needs both states and a recent agreement", () => {
    expect(() =>
      runTierB({ secs, pooled: secs, proof: undefined as never, tests: ["R-regime"] }),
    ).toThrow(/refused/);
    expect(() =>
      runTierB({
        secs,
        pooled: secs,
        proof: { kind: "stage1-proof", sha: "" },
        tests: ["R-regime"],
      }),
    ).toThrow(/refused/);
    const calm = secs.map((s) => ({ ...s, regime: "RISK-ON" as const }));
    expect(runTierB({ secs, pooled: calm, proof, tests: ["R-regime"] })[0]!.verdict).toBe(
      "INCONCLUSIVE",
    );
    const flipped = secs.map((s) => ({
      ...s,
      regime: s.regime === "RISK-OFF" ? ("RISK-ON" as const) : ("RISK-OFF" as const),
    }));
    const r = runTierB({ secs, pooled: flipped, proof, tests: ["R-regime"] })[0]!;
    expect(r.verdict).toBe("FAIL");
    expect(r.checks.recentAgrees).toBe(false);
    const mixed = [...secs, { ...secs[0]!, regime: "NEUTRAL" as const }];
    expect(regimeBlocks(mixed)).toHaveLength(secs.length);
    expect(regimeFit([])).toBeNull();
  });

  it("no output can hold a signed mean return", () => {
    const out = {
      m1: runM1(secs, { eras: true }),
      a: runTierA(secs, c),
      b: runTierB({ secs, pooled: secs, proof, tests: [...TIER_B_CORE, ...TIER_B_EXTRA] }),
      fit,
    };
    const keys = new Set<string>();
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v !== null && typeof v === "object")
        for (const [k, x] of Object.entries(v)) {
          keys.add(k);
          walk(x);
        }
    };
    walk(out);
    for (const k of keys) expect(k).not.toMatch(/return|r20|leg|profit|net|gain/i);
    // every name's move mirrored: no figure changes, so nothing carries a direction
    const mirrored = secs.map((s) => {
      const flip = new Map(s.rows.map((r) => [r.code, { ...r, basketLeg: -r.basketLeg! }]));
      return {
        ...s,
        rows: [...flip.values()],
        survivors: s.survivors.map((v) => ({ ...v, row: flip.get(v.code)! })),
      };
    });
    expect(runTierA(mirrored, c)).toEqual(out.a);
  });

  it("decide: point conditions and inconclusive tests", () => {
    const summary = summarise([1, 1.1, 0.9, 1.05]);
    const d = { id: "x", summary, names: 1, p: 0.001, minBlocks: 2, conditions: true, checks: {} };
    expect(decide([d], 0.025)[0]!.verdict).toBe("PASS");
    expect(decide([{ ...d, conditions: false }], 0.025)[0]!.verdict).toBe("FAIL");
    const inc = decide([{ ...d, minBlocks: 9 }], 0.025)[0]!;
    expect([inc.verdict, inc.lower, inc.upper, inc.p]).toEqual(["INCONCLUSIVE", null, null, 1]);
  });
});

describe("block values", () => {
  it("rankings: a shuffle permutes, a random draw is seeded", () => {
    const v = [5, 6, 7, 8, 9];
    const keys = ["a", "b", "c", "d", "e"];
    expect(ranking(v, keys, null, "s")).toBe(v);
    const sh = ranking(v, keys, { kind: "shuffle", seed: "1" }, "s");
    expect([...sh].sort()).toEqual(v);
    const r = ranking(v, keys, { kind: "random", seed: "1" }, "s");
    expect(r).toEqual(ranking(v, keys, { kind: "random", seed: "1" }, "s"));
    expect(r).not.toEqual(ranking(v, keys, { kind: "random", seed: "2" }, "s"));
  });

  it("baskets: 200 seeded draws of five; none under ten survivors; the top five need data", () => {
    const s = plantedSection(1);
    expect(drawBaskets(s)).toHaveLength(200);
    expect(drawBaskets(s)).toEqual(drawBaskets(s));
    expect(drawBaskets(plantedSection(1, { names: 9 }))).toEqual([]);
    expect(topFiveBasket(s)!.sigma).toBeGreaterThan(0);
    expect(topFiveBasket(plantedSection(1, { names: 4 }))).toBeNull();
    const gap = {
      ...s,
      survivors: s.survivors.map((x, i) => (i === 0 ? { ...x, trailing: null } : x)),
    };
    expect(topFiveBasket(gap)).toBeNull();
  });

  it("blocks with too little data give no value", () => {
    const tiny = { ...plantedSection(0, { names: 3 }) };
    expect(t2Value(tiny, 1)).toBeNull();
    expect(partialValue(tiny, null, "vLong")).toBeNull();
    expect(vstateValue(tiny, null)).toBeNull();
    expect(bandRates(tiny, [1, 1.5], null)).toBeNull();
    expect(lexitValue({ ...tiny, rows: [row("a")] }, null)).toBeNull();
    expect(lfitPlacebo({ ...tiny, rows: [] }, { kind: "random", seed: "1" })).toBeNull();
    const none = { ...tiny, survivors: tiny.survivors.map((s) => ({ ...s, industry: null })) };
    expect(kpairsIndustry(none, pairsOf(none), null)).toBeNull();
    expect(kpairsIndustry(none, pairsOf(none), { kind: "shuffle", seed: "1" })).toBeNull();
    const gappy = {
      ...tiny,
      survivors: tiny.survivors.map((s) => ({ ...s, next: new Float64Array(20).fill(Number.NaN) })),
    };
    expect(pairsOf(gappy).next).toEqual([]);
  });
});

describe("placebos", { timeout: 120_000 }, () => {
  const secs = planted(42, { names: 72 });
  const constants = { edges: fitW0(secs, { extra: false }).constants.edges };
  const tests = ["M1", "T2", "P1b", "S-move", "L-fit", ...TIER_B_CORE, ...TIER_B_EXTRA];

  it("every statistic is null under random and shuffled measures", () => {
    const run = runPlacebo({ secs, tests, constants, pooled: secs, proof, minBlocks: 20 });
    expect(run.rows).toHaveLength((tests.length + 1) * 2);
    // calibrated, not perfect: each row of a sound engine fails the design's rule about 1 time in 40 by chance
    for (const r of run.rows) {
      expect([r.test, r.kind, r.skipped]).toEqual([r.test, r.kind, false]);
      expect(r.within).toBeGreaterThanOrEqual(15);
      expect(Math.abs(r.meanZ)).toBeLessThan(0.9);
    }
    expect(run.rows.filter((r) => !r.pass).length).toBeLessThanOrEqual(2);
    // only M1's own rows decide whether anything may be read; another failed row voids its test
    expect(run.pass).toBe(run.rows.filter((r) => r.test === "M1").every((r) => r.pass));
    for (const t of run.voided) expect(t).not.toBe("M1");
    expect(run.voided.length).toBeLessThanOrEqual(run.rows.filter((r) => !r.pass).length);
  });

  it("a voided test reads INCONCLUSIVE, cannot pass, and still counts in the family", () => {
    const c = fitW0(secs, { extra: false }).constants;
    const plain = runTierA(secs, c);
    const voided = runTierA(secs, c, { voided: ["T2"] });
    expect(voided[0]).toMatchObject({ id: "T2", verdict: "INCONCLUSIVE", p: 1, lower: null });
    expect(voided).toHaveLength(4);
    // voiding one test never makes another easier
    for (const i of [1, 2, 3]) expect(voided[i]!.pHolm).toBeGreaterThanOrEqual(plain[i]!.pHolm);
  });

  it("skips the placebo of a test that has too few blocks to be read", () => {
    const run = runPlacebo({
      secs: secs.slice(0, 5),
      pooled: secs.slice(0, 5),
      proof,
      tests: ["M1", "R-regime"],
    });
    expect(run.rows.map((r) => r.skipped)).toEqual([true, true, true, true]);
    // a machine check without a readable placebo stops everything
    expect(run.pass).toBe(false);
    expect(run.voided).toEqual([]);
    // the S-move rates need the same floor of W0 blocks
    const c = fitW0(secs, { extra: false }).constants;
    expect(runTierA(secs, { ...c, smoveBlocks: 10 })[2]!.verdict).toBe("INCONCLUSIVE");
  });

  it("refuses R-regime without proof, S-move without edges and unknown tests; no rows is no pass", () => {
    expect(() => runPlacebo({ secs, tests: ["R-regime"] })).toThrow(/refused/);
    expect(() => runPlacebo({ secs, tests: ["S-move"] })).toThrow(/edges/);
    expect(() => runPlacebo({ secs, tests: ["nope"] })).toThrow(/no placebo/);
    expect(runPlacebo({ secs, tests: [] }).pass).toBe(false);
    const calm = secs.map((s) => ({ ...s, regime: "RISK-ON" as const }));
    expect(runPlacebo({ secs, tests: ["R-regime"], pooled: calm, proof }).pass).toBe(false);
  });
});
