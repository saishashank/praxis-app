// @vitest-environment node
import { describe, expect, it } from "vitest";
import { cleanPanel } from "@/lib/research/in/clean";
import {
  eraOf,
  REGIME_MIN_VOL_HISTORY,
  REGIME_WINDOW,
  regimeSeries,
  reviewSessions,
  universeReturns,
  WARMUP_SESSIONS,
} from "@/lib/research/in/schedule";
import { path, synthDates, synthEntity } from "./synth";

describe("review phase", () => {
  const sessions = synthDates(3000); // 2018-11-12 onward, one session per calendar day
  const r = reviewSessions(sessions);
  it("day 1 is the first session on or after 2019-11-01 once 252 sessions exist; blocks every 20", () => {
    expect(sessions[r[0]!]).toBe("2019-11-01");
    expect(r[0]).toBeGreaterThanOrEqual(WARMUP_SESSIONS);
    for (let i = 1; i < r.length; i++) expect(r[i]! - r[i - 1]!).toBe(20);
  });
  it("the last fill is on or before 2026-10-30", () => {
    expect(sessions[r[r.length - 1]! + 1]! <= "2026-10-30").toBe(true);
    expect(sessions[r[r.length - 1]! + 21]! > "2026-10-30").toBe(true);
  });
  it("waits for 252 sessions when the calendar starts late", () => {
    const late = synthDates(3000).map((_, i) =>
      new Date(Date.parse("2019-10-01") + i * 86_400_000).toISOString().slice(0, 10),
    );
    expect(reviewSessions(late)[0]).toBe(WARMUP_SESSIONS);
  });
  it("is empty when the window never opens", () => {
    expect(reviewSessions(synthDates(100))).toEqual([]);
  });
});

describe("eras", () => {
  it("cover 2019-11 to 2026-10-30 in three parts", () => {
    expect(eraOf("2019-11-01")).toBe("2019-11..2021-12");
    expect(eraOf("2021-12-31")).toBe("2019-11..2021-12");
    expect(eraOf("2022-01-03")).toBe("2022-01..2023-12");
    expect(eraOf("2024-01-01")).toBe("2024-01..2026-10-30");
    expect(eraOf("2026-10-30")).toBe("2024-01..2026-10-30");
    expect(eraOf("2019-10-31")).toBeNull();
    expect(eraOf("2026-10-31")).toBeNull();
  });
});

describe("regime proxy", () => {
  it("classes by the 60-session return and volatility against the expanding median", () => {
    const n = 500;
    const ret: number[] = [];
    for (let i = 0; i < n; i++) {
      if (i < 150)
        ret.push(0.001 + 0.001 * Math.sin(i)); // calm, up
      else if (i < 250)
        ret.push(0.001 + 0.02 * Math.sin(i * 1.3)); // loud, up
      else if (i < 320)
        ret.push(-0.004 + 0.03 * Math.sin(i * 1.3)); // loud, down
      else if (i < 400)
        ret.push(-0.001 + 0.0005 * Math.sin(i)); // quiet, down
      else ret.push(0.001 + 0.0005 * Math.sin(i)); // quiet, up
    }
    const reg = regimeSeries(ret);
    expect(reg[REGIME_WINDOW + REGIME_MIN_VOL_HISTORY - 3]).toBe("NA");
    expect(reg[230]).toBe("TURBULENT_UP");
    expect(reg[318]).toBe("SHOCK");
    expect(reg[399]).toBe("QUIET_DOWN");
    expect(reg[499]).toBe("CALM_UP");
  });
  it("is NA while a return is missing", () => {
    expect(regimeSeries(Array.from({ length: 200 }, () => NaN)).every((x) => x === "NA")).toBe(
      true,
    );
  });
  it("the universe return is the winsorised equal-weight mean of consecutive liquid sessions", () => {
    const ents = Array.from({ length: 5 }, (_, i) =>
      synthEntity({ id: `U${i}`, closes: path(120, 100, 0.001 * (i + 1), 0) }),
    );
    const p = cleanPanel({ sessions: synthDates(120), entities: ents });
    const u = universeReturns(p);
    expect(Number.isNaN(u[10])).toBe(true); // not yet liquid (54 rows)
    expect(u[100]).toBeGreaterThan(0.002);
    expect(u[100]).toBeLessThan(0.004);
  });
});
