// @vitest-environment node
// D-1902: the historic probe check. Pure parts only: a strong candidate measure scored back over 150
// sessions is promoted by the unchanged strict test; pure noise is not; the BH family counts every
// pair tried plus the probes already charged; the probe rows are the plain ids (own value wins over
// the trial one) marked `probehist:`. Synthetic data, no database.
import { describe, expect, it } from "vitest";
import { angleById } from "@/lib/cortex/angles/registry";
import type { AngleStatus } from "@/lib/cortex/angles/types";
import type { EvidenceNight } from "@/lib/cortex/learn/base";
import {
  MASKED_MEASURES_LOCK_D,
  MASKED_MEASURE_IDS,
  PROBE_ANGLE_IDS,
  allProbeAngleIds,
  maskedAfterLock,
  evidenceByAngle,
  historicCorrections,
  historicVerdicts,
  readsAnnouncements,
  shadowVerdicts,
} from "@/lib/cortex/learn/probeHistory";
import { probeEligible } from "@/lib/cortex/learn/probes";
import type { AngleDayRow } from "@/lib/cortex/learn/scorecard";
import { PROBE_HISTORY_PREFIX, probeRowsOf } from "@/lib/cortex/learn/warmStart";
import { scopedPrng, uniform01 } from "@/lib/stats/rng";
import { weekdays } from "./zzLearn";
import { fullCoverageFrom } from "@/lib/replay/snapshotWorld";
import { withReadRetry } from "@/lib/cortex/transient";

const SESSIONS = weekdays("2026-05-04", "2026-12-31").slice(0, 150);
const status = (): AngleStatus => "measured";
const BASES = new Map<string, readonly string[]>([["F1", ["A-D1-02"]]]);

function normal(prng: ReturnType<typeof scopedPrng>): number {
  const u = Math.max(1e-12, uniform01(prng));
  const v = uniform01(prng);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function series(seed: string, mu: number, sd = 0.08, top20 = 20_000): EvidenceNight[] {
  const prng = scopedPrng(`probe-history-test:${seed}`);
  return SESSIONS.map((d, i) => ({
    d,
    ic1: Math.max(-1, Math.min(1, mu + sd * normal(prng))),
    ic20: mu === 0 ? sd * normal(prng) : mu,
    regime: Math.floor(i / 40) % 2 === 0 ? "RISK-ON" : "NEUTRAL",
    top20: mu === 0 ? 20_000 * normal(prng) : top20,
  }));
}

const eligible = PROBE_ANGLE_IDS.filter((id) =>
  probeEligible(angleById(id), BASES.get("F1")!, status),
);

const check = (nights: Map<string, EvidenceNight[]>, charged = 0) =>
  historicVerdicts({
    openedD: SESSIONS[0]!,
    d: SESSIONS[SESSIONS.length - 1]!,
    calendar: [],
    bases: BASES,
    status,
    nights,
    charged,
  });

describe("historicVerdicts (D-1902)", () => {
  it("tests every eligible candidate measure of every family", () => {
    expect(eligible.length).toBeGreaterThan(0);
    const c = check(new Map());
    expect(c.sessions).toBe(150);
    expect(c.probes.map((p) => p.angleId)).toEqual(eligible);
    // no nights: the blocks exist but have no mean, so they cannot agree
    expect(
      c.probes.every((p) => !p.verdict.pass && p.verdict.failed.includes("blocks_disagree")),
    ).toBe(true);
    expect(c.promotions).toEqual([]);
  });

  it("promotes a strong measure once two blocks agree, with the strict test unchanged", () => {
    const id = eligible[0]!;
    const c = check(new Map([[id, series("strong", 0.06)]]));
    const p = c.probes.find((x) => x.angleId === id)!;
    expect(p.evidence.blocksDone).toBe(2);
    expect(p.verdict.pass).toBe(true);
    expect(c.promotions).toEqual([{ family: "F1", angleId: id }]);
  });

  it("never promotes noise", () => {
    for (let s = 0; s < 50; s += 1) {
      const nights = new Map(eligible.map((id) => [id, series(`noise-${s}-${id}`, 0)] as const));
      expect(check(nights).promotions).toEqual([]);
    }
  });

  it("widens the BH family by the probes already charged", () => {
    const id = eligible[0]!;
    const nights = new Map([[id, series("strong", 0.06)]]);
    const a = check(nights).probes.find((x) => x.angleId === id)!.verdict.adjustedP;
    const b = check(nights, 40).probes.find((x) => x.angleId === id)!.verdict.adjustedP;
    expect(b).toBeGreaterThan(a);
  });
});

describe("money check (D-1902)", () => {
  it("a measure that ranks but whose top tenth loses to the average share never joins the base", () => {
    const id = eligible[0]!;
    // the same strong rank correlation as the promoted case, but the top tenth trails the universe
    const c = check(new Map([[id, series("strong", 0.06, 0.08, -6_000)]]));
    const p = c.probes.find((x) => x.angleId === id)!;
    expect(p.evidence.t!).toBeGreaterThan(3);
    expect(p.verdict.failed).toEqual(["money"]);
    expect(c.promotions).toEqual([]);
  });

  it("flags a promoted measure that fails the stricter test, and keeps one that passes", () => {
    const bad = series("strong", 0.06, 0.08, -6_000);
    const good = series("strong", 0.06, 0.08, 20_000);
    const out = historicCorrections({
      openedD: SESSIONS[0]!,
      d: SESSIONS[SESSIONS.length - 1]!,
      calendar: [],
      promoted: new Map([
        ["F1", ["A-D2-03"]],
        ["F4", ["A-D2-05"]],
      ]),
      nights: new Map([
        ["A-D2-03", bad],
        ["A-D2-05", good],
      ]),
      familySize: 4,
    });
    expect(out.map((x) => [x.family, x.angleId, x.verdict.failed])).toEqual([
      ["F1", "A-D2-03", ["money"]],
    ]);
  });

  it("does not count a probe already charged twice in the BH family", () => {
    const id = eligible[0]!;
    const nights = new Map([[id, series("strong", 0.06)]]);
    const once = historicVerdicts({
      openedD: SESSIONS[0]!,
      d: SESSIONS[SESSIONS.length - 1]!,
      calendar: [],
      bases: BASES,
      status,
      nights,
      charged: eligible.length,
      alreadyCharged: new Set(eligible.map((x) => `F1|${x}`)),
    });
    const twice = check(nights, eligible.length);
    const a = once.probes.find((x) => x.angleId === id)!.verdict.adjustedP;
    const b = twice.probes.find((x) => x.angleId === id)!.verdict.adjustedP;
    expect(a).toBeLessThan(b);
  });
});

describe("shadow verdicts (D-1903)", () => {
  it("tests a not-yet-probeable measure as evidence, stricter as the family grows", () => {
    const nights = new Map([["A-D5-03", series("strong", 0.06)]]);
    const at = (familySize: number) =>
      shadowVerdicts({
        openedD: SESSIONS[0]!,
        d: SESSIONS[SESSIONS.length - 1]!,
        calendar: [],
        nights,
        ids: ["A-D5-03"],
        familySize,
      })[0]!;
    const small = at(1);
    expect(small.angleId).toBe("A-D5-03");
    expect(small.verdict.pass).toBe(true);
    expect(at(41).verdict.adjustedP!).toBeGreaterThan(small.verdict.adjustedP!);
    expect(at(1)).toEqual(small);
  });

  it("returns nothing for no shadow ids", () => {
    expect(
      shadowVerdicts({
        openedD: SESSIONS[0]!,
        d: SESSIONS[1]!,
        calendar: [],
        nights: new Map(),
        ids: [],
        familySize: 3,
      }),
    ).toEqual([]);
  });
});

describe("allProbeAngleIds (D-1902 --all)", () => {
  it("lists every computable untested measure, keeps the presence-only event angle, drops the rest", () => {
    const ids = allProbeAngleIds();
    expect(ids).toContain("A-D1-10");
    expect(ids).toContain("A-D2-07");
    expect(ids).not.toContain("A-D5-03"); // needs a point-in-time sector map
    for (const id of ids) {
      const def = angleById(id)!;
      expect(def.kind).toBe("score");
      if (id !== "A-D2-07") expect(readsAnnouncements(id)).toBe(false);
    }
    expect(ids.length).toBeGreaterThan(PROBE_ANGLE_IDS.length);
  });
});

describe("probe rows (D-1902)", () => {
  const row = (angleId: string, horizon: 1 | 20, ic: number, manifestId: string): AngleDayRow => ({
    market: "AU",
    d: "2026-12-01",
    angleId,
    angleVersion: 1,
    horizon,
    featureD: "2026-11-30",
    n: 40,
    ic,
    topExcessPpm: null,
    bottomExcessPpm: null,
    basePpm: null,
    regime: "NEUTRAL",
    resultsSeason: 0,
    psiPpm: null,
    excludedNews: 0,
    activeSetHash: "h",
    manifestId,
  });

  it("keeps the probe angles under their plain id; the own value wins over the trial one", () => {
    const ids = new Set(["A-D2-07", "A-D1-10"]);
    const out = probeRowsOf(
      [
        row("trial:A-D2-07", 1, 0.5, "trial:m1"),
        row("A-D1-10", 1, 0.2, "m2"),
        row("trial:A-D1-10", 1, 0.9, "trial:m3"),
        row("A-D1-02", 1, 0.1, "m4"),
      ],
      ids,
    );
    expect(out.map((r) => [r.angleId, r.ic, r.manifestId]).sort()).toEqual([
      ["A-D1-10", 0.2, `${PROBE_HISTORY_PREFIX}m2`],
      ["A-D2-07", 0.5, `${PROBE_HISTORY_PREFIX}m1`],
    ]);
  });

  it("reads both horizons into one night per angle", () => {
    const ev = evidenceByAngle([row("A-D2-07", 1, 0.3, "x"), row("A-D2-07", 20, 0.1, "x")]);
    expect(ev.get("A-D2-07")).toEqual([
      { d: "2026-12-01", ic1: 0.3, ic20: 0.1, regime: "NEUTRAL", top20: null },
    ]);
  });
});

describe("full announcement coverage (D-1902)", () => {
  const days = weekdays("2026-05-04", "2026-12-31").slice(0, 150);
  it("starts where every later session has a quarter of a typical day", () => {
    const per = new Map<string, number>();
    days.forEach((d, i) => per.set(d, i < 100 ? (i % 10 === 0 ? 30 : 2) : 400));
    per.set(days[120]!, 150); // a quieter day is still covered
    expect(fullCoverageFrom(days, per)).toBe(days[100]);
  });
  it("is null without announcements", () => {
    expect(fullCoverageFrom(days, new Map())).toBeNull();
  });
});

describe("withReadRetry (D-1902)", () => {
  const dropped = () =>
    Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } });
  it("sends a read again after a dropped request, never a write", async () => {
    let reads = 0;
    let writes = 0;
    const db = {
      execute: async (s: string) => {
        if (/^select/i.test(s)) {
          reads += 1;
          if (reads < 3) throw dropped();
          return "ok";
        }
        writes += 1;
        throw dropped();
      },
      batch: async () => "b",
    };
    const r = withReadRetry(db, 5, async () => {});
    await expect(r.execute("SELECT 1")).resolves.toBe("ok");
    expect(reads).toBe(3);
    await expect(r.execute("INSERT INTO x VALUES (1)")).rejects.toThrow();
    expect(writes).toBe(1);
  });
});

describe("D-1913: the measures kept for a forward test", () => {
  it("are locked from the day before the forward alarm starts; without a lock nothing is refused", () => {
    expect(MASKED_MEASURES_LOCK_D).toBe("2027-01-04");
    expect(maskedAfterLock(MASKED_MEASURE_IDS, "2027-01-04")).toEqual([]);
    expect(maskedAfterLock(MASKED_MEASURE_IDS, "2027-01-05")).toEqual(MASKED_MEASURE_IDS);
    expect(maskedAfterLock(MASKED_MEASURE_IDS, "2030-01-01", null)).toEqual([]);
  });

  it("are refused only on a window that ends after the lock", () => {
    const ids = ["A-D1-02", "A-D2-07", "A-D3-01"];
    expect(maskedAfterLock(ids, "2027-01-04", "2027-01-04")).toEqual([]);
    expect(maskedAfterLock(ids, "2027-01-05", "2027-01-04")).toEqual(["A-D1-02", "A-D3-01"]);
    expect(new Set(MASKED_MEASURE_IDS).size).toBe(MASKED_MEASURE_IDS.length);
    for (const id of MASKED_MEASURE_IDS) expect(angleById(id), id).toBeDefined();
  });
});
