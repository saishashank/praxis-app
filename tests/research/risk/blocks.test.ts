// @vitest-environment node
// D-1922: the loader and the cross-sections on made-up history: windows, overlap, breaks and the app kit.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import {
  barAtOrBefore,
  blockNights,
  buildSection,
  buildSections,
  universeAt,
} from "@/lib/research/risk/blocks";
import {
  breakBetween,
  industryFile,
  loadWorld,
  parseStock,
  type World,
} from "@/lib/research/risk/data";
import { WINDOWS } from "@/lib/research/risk/windows";
import { dailyVol60 } from "@/lib/picks/volSizing";
import { appKit } from "../../../scripts/research/risk/appKit";
import { codeList, weekdays, writeHistory, type SynthCode } from "./synth";

const dates = weekdays("2019-07-01", "2026-07-31");
const base = codeList(70);
const jumpAt = dates.findIndex((d) => d >= "2023-03-01");
const codes: SynthCode[] = [
  ...base,
  { code: "JUMP", vol: 0.01, jump: { at: jumpAt, factor: 5 } },
  { code: "THIN", vol: 0.01, volume: 100 },
  {
    code: "SPLIT",
    vol: 0.01,
    splits: {
      a: { date: Date.parse("2024-01-02T00:00:00Z") / 1000, numerator: 2, denominator: 1 },
    },
  },
];

let dir = "";
let world: World;
beforeAll(() => {
  dir = writeHistory(dates, codes);
  world = loadWorld(dir, WINDOWS.w1.to);
}, 120_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("loader", () => {
  it("never reads a session after the window asked for, and keeps one block phase", () => {
    expect(world.dates[world.dates.length - 1]!).toBe("2026-05-19");
    for (const s of world.stocks)
      expect(s.session[s.session.length - 1]!).toBeLessThan(world.dates.length);
    const early = loadWorld(dir, WINDOWS.w0.to);
    expect(early.dates[early.dates.length - 1]!).toBe("2021-12-31");
    expect(early.phase).toBe(world.phase);
    expect(world.dates[world.phase]!).toBe("2022-01-03");
    expect(blockNights(early, "w1")).toEqual([]);
  });

  it("blocks do not overlap and stay inside their window", () => {
    const w1 = blockNights(world, "w1");
    expect(w1[0]).toBe(world.phase);
    expect(new Set(w1.slice(1).map((t, i) => t - w1[i]!))).toEqual(new Set([20]));
    expect(world.dates[w1[w1.length - 1]! + 20]! <= "2026-05-19").toBe(true);
    const w0 = blockNights(world, "w0");
    expect(world.dates[w0[w0.length - 1]! + 20]! <= "2021-12-31").toBe(true);
    const pooled = blockNights(world, "pooled");
    expect(pooled.length).toBe(w0.length + w1.length + 1);
  });

  it("flags an unexplained jump, keeps the split factor and reads the industry map", () => {
    const jump = world.stocks.find((s) => s.code === "JUMP")!;
    const bar = jump.pos[jumpAt]!;
    expect(breakBetween(jump, bar - 1, bar)).toBe(true);
    expect(breakBetween(jump, bar, bar + 30)).toBe(false);
    expect(breakBetween(jump, 0, bar - 1)).toBe(false);
    const split = world.stocks.find((s) => s.code === "SPLIT")!;
    expect([split.rawFactor[0], split.rawFactor[split.rawFactor.length - 1]]).toEqual([2, 1]);
    expect(world.industry.get("S001")).toBe("Banks");
    expect(industryFile("/no/such/folder")).toBeNull();
    expect(barAtOrBefore(split, -1)).toBe(-1);
  });

  it("parses one code: off-calendar and empty bars are dropped, a repeated date keeps the later row", () => {
    const sessionOf = new Map([
      ["2024-01-02", 0],
      ["2024-01-03", 1],
    ]);
    const ts = ["2024-01-02", "2024-01-02", "2024-01-03", "2024-01-06"].map(
      (d) => Date.parse(`${d}T01:00:00Z`) / 1000,
    );
    const s = parseStock(
      "A",
      { timestamps: ts, close: [1, 2, 3, 4], volume: [1, null, -1, 1] },
      sessionOf,
      2,
    )!;
    expect([...s.close]).toEqual([2, 3]);
    expect([...s.volume]).toEqual([0, 0]);
    expect(Number.isNaN(s.open[0]!)).toBe(true);
    expect(s.high[0]).toBe(2);
    expect(
      parseStock("B", { timestamps: ts, close: [null, null, null, null] }, sessionOf, 2),
    ).toBeNull();
    expect(() =>
      parseStock("C", { timestamps: [ts[2]!, ts[0]!], close: [1, 1] }, sessionOf, 2),
    ).toThrow(/order/);
  });
});

describe("cross-sections", () => {
  const night = (): number => blockNights(world, "w1")[30]!;

  it("the measure ends at D and the outcome starts with the return D to D+1", () => {
    const t = night();
    const s = world.stocks.find((x) => x.code === "S000")!;
    const i = s.pos[t]!;
    const read = (w: World) =>
      buildSection(w, appKit, t, { level: "all" })!.rows.find((r) => r.code === "S000")!;
    const before = read(world);
    const closes = [...s.close.subarray(i - 60, i + 1)].map((c) => BigInt(Math.round(c * 1e6)));
    expect(before.sigma60).toBe(dailyVol60(closes, 60));
    const bumped = (bar: number): World => {
      const close = Float64Array.from(s.close);
      for (let b = bar; b < close.length; b++) close[b]! *= 1.3;
      return {
        ...world,
        stocks: world.stocks.map((x) => (x.code === "S000" ? { ...s, close } : x)),
      };
    };
    const ahead = read(bumped(i + 1));
    expect(ahead.sigma60).toBe(before.sigma60);
    expect(ahead.realised!).toBeGreaterThan(before.realised!);
    const behind = read(bumped(i));
    expect(behind.sigma60!).toBeGreaterThan(before.sigma60!);
    expect(behind.realised!).toBeCloseTo(before.realised!, 9);
  });

  it("uses the app's tiers, survivors and angles; a broken or thin code is left out", () => {
    const t = night();
    const universe = universeAt(world, t).map((x) => x.stock.code);
    expect(universe).toContain("S000");
    expect(universe).not.toContain("THIN");
    const sec = buildSection(world, appKit, t, { level: "all", extra: true })!;
    const r = sec.rows.find((x) => x.code === "S001")!;
    for (const k of [
      "sigma60",
      "realised",
      "absR20",
      "adv20",
      "liqShare",
      "vLong",
      "vRange",
      "vState",
      "exitFlag",
      "exitOutcome",
    ] as const)
      expect([k, r[k] === null]).toEqual([k, false]);
    expect(r.vLong!).toBeGreaterThan(0);
    expect(r.vRange!).toBeGreaterThan(0);
    expect(sec.survivors.length).toBeGreaterThan(0);
    expect(sec.survivors.map((s) => s.rank)).toEqual(sec.survivors.map((_, i) => i));
    const sv = sec.survivors[0]!;
    expect(sv.k!).toBeGreaterThan(0);
    expect(typeof sv.touched).toBe("boolean");
    expect(sv.trailing).toHaveLength(60);
    expect(sv.next).toHaveLength(20);
    const broken = world.dates.findIndex((d) => d >= "2023-03-01");
    const inBlock = blockNights(world, "w1").find((n) => n < broken && n + 20 >= broken)!;
    const at = buildSection(world, appKit, inBlock, { level: "all" })!;
    expect(at.rows.map((x) => x.code)).not.toContain("JUMP");
  });

  it("level m1 computes the estimate and the volatility only; a small universe gives no block", () => {
    const sec = buildSection(world, appKit, night(), { level: "m1" })!;
    expect(sec.survivors).toEqual([]);
    expect(sec.rows.every((r) => r.absR20 === null && r.vLong === null && r.adv20 === null)).toBe(
      true,
    );
    const few = { ...world, stocks: world.stocks.slice(0, 40) };
    expect(buildSections(few, appKit, [night()], { level: "m1" })).toEqual([]);
  });
});
