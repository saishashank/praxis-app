// @vitest-environment node
// A-D1-02 on SYNTHETIC series only. The IN look runs it once, behind the gate (cli.test.ts).
import { describe, expect, it } from "vitest";
import { cleanPanel } from "@/lib/research/in/clean";
import { A_D1_02_LOOKBACK, aD102Score } from "@/lib/research/in/lookScore";
import { makeWorld } from "@/lib/research/in/engine";
import { path, synthDates, synthEntity } from "./synth";

describe("aD102Score (synthetic)", () => {
  const n = 400;
  const up = synthEntity({ id: "UP", closes: path(n, 100, 0.002, 0) });
  const down = synthEntity({ id: "DN", closes: path(n, 400, -0.002, 0) });
  const young = synthEntity({ id: "YG", closes: path(100, 100, 0.001, 0), start: 300 });
  const world = makeWorld(cleanPanel({ sessions: synthDates(n), entities: [up, down, young] }));
  const t = 399;
  it("is 1 at a fresh high, below 1 in a slide, and not scored without a full look-back", () => {
    const s = aD102Score(world)(t, [0, 1, 2]);
    expect(s[0]).toBeCloseTo(1, 9);
    expect(s[1]!).toBeLessThan(0.85);
    expect(s[1]!).toBeGreaterThan(0);
    expect(Number.isNaN(s[2])).toBe(true);
    expect(A_D1_02_LOOKBACK).toBe(250);
  });
  it("uses only the last 250 closes", () => {
    const closes = [...Array.from({ length: 150 }, () => 1000), ...path(250, 100, 0.001, 0)];
    const w = makeWorld(
      cleanPanel({ sessions: synthDates(400), entities: [synthEntity({ id: "X", closes })] }),
    );
    expect(aD102Score(w)(399, [0])[0]).toBeCloseTo(1, 9); // the 1000s lie outside the window
  });
});
