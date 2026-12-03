// @vitest-environment node
// D-1882: the US overnight label, the D-1 known-at-cut-off rule, and the offline lead check.
import { describe, expect, it } from "vitest";
import {
  overnightLabel,
  overnightLabels,
  overnightMove,
  type UsBar,
} from "@/lib/picks/overnightGate";
import { LEAD_LINES_PPM, overnightLead } from "@/lib/scorecard/overnightLead";

const us = (d: string, c: number): UsBar => ({ d, closeMicro: BigInt(Math.round(c * 1e6)) });

describe("overnightLabel (D-1882)", () => {
  it("delay at -2 % or lower, favourable at +2 % or higher, else none", () => {
    expect(overnightLabel(-20_000)).toBe("delay");
    expect(overnightLabel(-35_000)).toBe("delay");
    expect(overnightLabel(-19_999)).toBe("none");
    expect(overnightLabel(0)).toBe("none");
    expect(overnightLabel(19_999)).toBe("none");
    expect(overnightLabel(20_000)).toBe("favourable");
    expect(overnightLabel(40_000)).toBe("favourable");
    expect(overnightLabel(null)).toBe("none");
  });
});

describe("overnightMove: the bar dated D is never used at the cut-off of D", () => {
  const bars = [
    us("2030-03-01", 100),
    us("2030-03-04", 102),
    us("2030-03-05", 99),
    us("2030-03-06", 120),
  ];
  it("takes the last US session dated before D against the one before it", () => {
    expect(overnightMove(bars, "2030-03-05")).toEqual({
      usD: "2030-03-04",
      movePpm: Math.round((102 / 100 - 1) * 1e6),
    });
    expect(overnightMove(bars, "2030-03-06")!.usD).toBe("2030-03-05");
    // the bar dated 2030-03-06 (a +21 % jump) is not seen on 2030-03-06
    expect(overnightMove(bars, "2030-03-06")!.movePpm).toBe(Math.round((99 / 102 - 1) * 1e6));
    // a weekend or holiday D: the latest bar before it
    expect(overnightMove(bars, "2030-03-09")!.usD).toBe("2030-03-06");
  });
  it("is null with fewer than two earlier bars", () => {
    expect(overnightMove(bars, "2030-03-04")).toBeNull();
    expect(overnightMove(bars, "2030-03-01")).toBeNull();
    expect(overnightMove([], "2030-03-04")).toBeNull();
  });
  it("labels each session of a list; sessions without a move are left out", () => {
    const b = [us("2030-03-01", 100), us("2030-03-04", 96), us("2030-03-05", 99)];
    const m = overnightLabels(b, ["2030-03-04", "2030-03-05", "2030-03-06"]);
    expect([...m]).toEqual([
      ["2030-03-05", "delay"], // 96 / 100 = -4 %
      ["2030-03-06", "favourable"], // 99 / 96 = +3.1 %
    ]);
  });
});

describe("overnightLead (D-1882 offline check)", () => {
  const gspc = [
    us("2030-03-01", 100),
    us("2030-03-04", 103), // +3 %: the move before 03-05
    us("2030-03-05", 100.94), // -2 %: before 03-06
    us("2030-03-06", 101.95), // +1 %: before 03-07
    us("2030-03-07", 101.95), // 0 %: before 03-08
  ];
  const asx = [
    us("2030-03-04", 7000),
    us("2030-03-05", 7070), // up: same as +3 %
    us("2030-03-06", 7100), // up: opposite to -2 %
    us("2030-03-07", 7150), // up: same as +1 %
    us("2030-03-08", 7100), // down: the US move was flat, in no line
  ];
  const r = overnightLead({ asx, gspc });
  it("counts the sessions with a US move and the same-direction share per line", () => {
    expect(LEAD_LINES_PPM).toEqual([10_000, 20_000, 25_000]);
    expect(r.sessions).toBe(4);
    expect(r.lines[0]).toMatchObject({ n: 3, same: 2, sharePpm: 666_667 }); // 3 %, -2 %, 1 %
    expect(r.lines[1]).toMatchObject({ n: 2, same: 1, sharePpm: 500_000 }); // 3 %, -2 %
    expect(r.lines[2]).toMatchObject({ n: 1, same: 1, sharePpm: 1_000_000 }); // 3 %
  });
  it("is empty without data", () => {
    const e = overnightLead({ asx: [], gspc: [] });
    expect(e.sessions).toBe(0);
    expect(e.lines.every((l) => l.n === 0 && l.sharePpm === 0)).toBe(true);
  });
});
