// @vitest-environment node
// D-1908: the reserve ranks (shortlist ranks 6 to 5+N replace a name the profile already holds).
import { describe, expect, it } from "vitest";
import { applyReserve, generatePicks, type GenerateContext } from "@/lib/picks/generate";
import { SHORTLIST_RULE } from "@/lib/picks/shortlist";
import type { PickInput, UniverseCode } from "@/lib/picks/types";
import { params } from "./harness";

const D = "2030-03-22";
const codes = Array.from({ length: 12 }, (_, i) => `RS${String(i + 1).padStart(2, "0")}`);
// every code a small company, so all of them are Aggressive
const universe: UniverseCode[] = codes.map((code) => ({ code, tier: "U3", vol: 0.03 }));

const sl = (i: number): PickInput => ({
  signalId: `shortlist:AU:${D}:${SHORTLIST_RULE}:${codes[i]}`,
  cardId: null,
  family: "F1",
  ruleVersion: SHORTLIST_RULE,
  variant: "S",
  code: codes[i]!,
  tier: "U3",
  rankScore: i < 5 ? `${5 - i}/1000000` : `1/${(i - 3) * 1000000}`,
  slRank: i + 1,
  label: "UNVALIDATED",
  referenceMicro: 10_000_000n,
  stopMicro: 9_200_000n,
  advValueMicro: 5_000_000_000n,
  vol: 0.03,
  scenario: { n: 87, badPpm: -60_000, typicalPpm: 30_000, goodPpm: 110_000 },
  aimReachPpm: 400_000,
  holdMedianSessions: 15,
  medianDropPpm: 50_000,
  factors: [],
  basedOn: ["a", "b", "c", "d"],
});

const shortlist = (n: number) => Array.from({ length: n }, (_, i) => sl(i));

function run(reserve: number, held: string[], n = 12): string[] {
  const c: GenerateContext = {
    market: "AU",
    d: D,
    calendar: [],
    picks: { ...params.picks, picksMaxPerFamily: 10, reserveRanks: reserve },
    universe,
    createdAt: "2030-03-22T07:00:00.000Z",
    held: new Map([["aggressive", new Set(held)]]),
  };
  return generatePicks(shortlist(n), c)
    .filter((p) => p.profile === "aggressive")
    .map((p) => p.code);
}

describe("reserve ranks (D-1908)", () => {
  it("a profile holding 2 of the top 5 gets the other 3 plus ranks 6 and 7", () => {
    const got = run(7, [codes[0]!, codes[2]!]);
    expect(got).toEqual([codes[1], codes[3], codes[4], codes[5], codes[6]]);
  });

  it("a profile holding nothing gets ranks 1 to 5", () => {
    expect(run(7, [])).toEqual(codes.slice(0, 5));
  });

  it("holding 8 of the top 12 gives the 4 not held", () => {
    const held = [0, 1, 2, 3, 5, 6, 8, 9].map((i) => codes[i]!);
    expect(run(7, held)).toEqual([codes[4], codes[7], codes[10], codes[11]]);
  });

  it("never uses rank 13 or below", () => {
    const pool = [...shortlist(12), { ...sl(11), code: "RS13", slRank: 13 }];
    const out = applyReserve(pool, new Set(codes.slice(0, 11)), 7);
    expect(out.map((i) => i.code)).toEqual(["RS12"]);
  });

  it("a smaller N reaches less far down", () => {
    expect(run(1, [codes[0]!, codes[1]!])).toEqual([codes[2], codes[3], codes[4], codes[5]]);
  });

  it("key 0 gives today's result, whatever is held and however many inputs come", () => {
    const base = { ...params.picks, picksMaxPerFamily: 10, reserveRanks: 0 };
    const mkCtx = (held?: GenerateContext["held"]): GenerateContext => ({
      market: "AU",
      d: D,
      calendar: [],
      picks: base,
      universe,
      createdAt: "2030-03-22T07:00:00.000Z",
      held,
    });
    const today = generatePicks(shortlist(5), mkCtx());
    expect(generatePicks(shortlist(5), mkCtx(new Map([["aggressive", new Set(codes)]])))).toEqual(
      today,
    );
    expect(today.length).toBeGreaterThan(0);
  });
});
