// @vitest-environment node
// D-1868: the gradient-boosted trees: learns known functions, is exactly reproducible, handles missing values and
// respects the minimum leaf size. Synthetic data from a fixed generator.
import { describe, expect, it } from "vitest";
import { fitGbt, leafCount, predictGbt, type GbtNode, type GbtParams } from "@/lib/scores/gbt";
import { mulberry32 } from "@/lib/picks/unprovenTrial";

const P: GbtParams = { trees: 30, depth: 2, learningRate: 0.3, minLeaf: 5 };

function data(n: number, f: (r: number[]) => number, seed = 7) {
  const rand = mulberry32(seed);
  const x = Array.from({ length: n }, () => [rand(), rand(), rand()]);
  return { x, y: x.map(f) };
}
const mse = (m: ReturnType<typeof fitGbt>, x: number[][], y: number[]) =>
  x.reduce((a, r, i) => a + (predictGbt(m, r) - y[i]!) ** 2, 0) / x.length;

describe("fitGbt (D-1868)", () => {
  it("learns a step function", () => {
    const d = data(400, (r) => (r[0]! > 0.5 ? 1 : 0));
    const m = fitGbt(d.x, d.y, P);
    expect(mse(m, d.x, d.y)).toBeLessThan(0.01);
    expect(predictGbt(m, [0.9, 0.1, 0.1])).toBeGreaterThan(0.9);
    expect(predictGbt(m, [0.1, 0.9, 0.9])).toBeLessThan(0.1);
  });

  it("learns an additive function of two features and barely uses the third", () => {
    const f = (r: number[]) => 2 * r[0]! + (r[1]! > 0.5 ? 1 : 0);
    const d = data(800, f);
    const m = fitGbt(d.x, d.y, { ...P, trees: 80 });
    const test = data(300, f, 99);
    expect(mse(m, test.x, test.y)).toBeLessThan(0.05);
    // the third feature is noise: changing it moves a prediction far less than the real ones
    const shift = Math.abs(predictGbt(m, [0.5, 0.2, 0.1]) - predictGbt(m, [0.5, 0.2, 0.9]));
    expect(shift).toBeLessThan(0.3);
  });

  it("is exactly reproducible: the same rows and parameters give identical JSON", () => {
    const d = data(300, (r) => r[0]! * r[1]! + (r[2]! > 0.3 ? 0.5 : 0));
    const a = JSON.stringify(fitGbt(d.x, d.y, P));
    const b = JSON.stringify(
      fitGbt(
        d.x.map((r) => [...r]),
        [...d.y],
        P,
      ),
    );
    expect(b).toBe(a);
    expect(JSON.parse(a).kind).toBe("gbt1");
  });

  it("sends missing values to the side that lowers the loss and records it", () => {
    // feature 0 is missing exactly when the target is high: the missing rows must go with the high side
    const rand = mulberry32(3);
    const x: number[][] = [];
    const y: number[] = [];
    for (let i = 0; i < 400; i += 1) {
      const miss = i % 4 === 0;
      const v = rand();
      x.push([miss ? NaN : v, rand()]);
      y.push(miss ? 1 : v > 0.5 ? 1 : 0);
    }
    const m = fitGbt(x, y, { trees: 20, depth: 1, learningRate: 0.5, minLeaf: 5 });
    const root = m.trees[0]!;
    expect("m" in root).toBe(true);
    if ("m" in root) {
      expect(root.f).toBe(0);
      // the high side holds the values above the cut, so missing goes right (m = 0)
      expect(root.m).toBe(0);
    }
    expect(predictGbt(m, [NaN, 0.2])).toBeGreaterThan(0.9);
    expect(predictGbt(m, [0.9, 0.2])).toBeGreaterThan(0.9);
    expect(predictGbt(m, [0.1, 0.2])).toBeLessThan(0.1);
  });

  it("never makes a leaf smaller than minLeaf", () => {
    const d = data(300, (r) => r[0]! + r[1]!);
    const minLeaf = 40;
    const m = fitGbt(d.x, d.y, { trees: 5, depth: 4, learningRate: 0.3, minLeaf });
    const route = (n: GbtNode, rows: number[][]): void => {
      if ("v" in n) {
        expect(rows.length).toBeGreaterThanOrEqual(minLeaf);
        return;
      }
      const left = rows.filter((r) => (Number.isNaN(r[n.f]!) ? n.m === 1 : r[n.f]! < n.t));
      route(n.l, left);
      route(
        n.r,
        rows.filter((r) => !left.includes(r)),
      );
    };
    m.trees.forEach((t) => route(t, d.x));
    expect(leafCount(m)).toBeGreaterThan(5);
  });

  it("makes no split when it would not lower the loss, and handles no rows", () => {
    const flat = fitGbt([[1], [2], [3], [4]], [1, 1, 1, 1], {
      trees: 3,
      depth: 3,
      learningRate: 0.5,
      minLeaf: 1,
    });
    expect(predictGbt(flat, [2])).toBeCloseTo(1, 9);
    expect(flat.trees.every((t) => "v" in t)).toBe(true);
    const none = fitGbt([], [], P);
    expect(predictGbt(none, [])).toBe(0);
  });

  it("drops rows with a missing target", () => {
    const m = fitGbt([[0], [1], [2], [3]], [0, NaN, 1, 1], {
      trees: 5,
      depth: 1,
      learningRate: 0.5,
      minLeaf: 1,
    });
    expect(Number.isNaN(predictGbt(m, [1]))).toBe(false);
  });
});
