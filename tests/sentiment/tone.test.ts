// @vitest-environment node
// D-1872: the TONE.v1 lexicon on hand-written titles, the company sum, the clip and the known-at bounds.
import { describe, expect, it } from "vitest";
import { companyTones, titleTone, type ToneAnnouncement } from "@/lib/sentiment/tone";

const CASES: readonly (readonly [string, -1 | 0 | 1])[] = [
  ["Upgrade to FY26 earnings guidance", 1],
  ["Record quarterly revenue and strong demand", 1],
  ["Contract award for Pilbara haulage services", 1],
  ["Increase in guidance for the full year", 1],
  ["High-grade intersections at the main lode", 1],
  ["Binding agreement signed for acquisition", 1],
  ["Offtake agreement with major smelter", 1],
  ["Company secures a contract with a state utility", 1],
  ["Significant discovery at northern prospect", 1],
  ["Commences production at stage one", 1],
  ["Downgrade to FY26 earnings guidance", -1],
  ["Impairment of exploration assets", -1],
  ["Net loss widens in half-year result", -1],
  ["Withdrawal of guidance", -1],
  ["Capital raising to fund development", -1],
  ["Placement and share purchase plan", -1],
  ["Pro-rata entitlement offer", -1],
  ["Suspension from quotation", -1],
  ["Notice of breach of covenant", -1],
  ["Termination of supply agreement", -1],
  ["Delay to commissioning", -1],
  ["Going concern qualification in accounts", -1],
  ["Appendix 3B - proposed issue of securities", 0],
  ["Change of Director's Interest Notice", 0],
  ["Cleansing Notice", 0],
  ["Quarterly Activities Report", 0],
  ["Quarterly Activities Report - record revenue", 0], // routine wins over the lexicon
  ["Dividend record date", 0],
  ["Becoming a substantial holder", 0],
  ["Annual General Meeting results", 0],
  ["Placement to fund record drilling", -1], // one up, two down (lexicon and category): the sign wins
];

describe("titleTone (TONE.v1)", () => {
  for (const [title, want] of CASES) {
    it(`${want > 0 ? "+" : ""}${want}: ${title}`, () => {
      expect(titleTone(title)).toBe(want);
    });
  }
  it("is case-insensitive and whole-word (no match inside a longer word)", () => {
    expect(titleTone("UPGRADE TO GUIDANCE")).toBe(1);
    expect(titleTone("Upgrades the mineral resource")).toBe(1);
    expect(titleTone("Lossmaking subsidiary sold")).toBe(0);
    expect(titleTone("Delayed")).toBe(-1);
  });
  it("does not attempt negation", () => {
    expect(titleTone("No impairment of assets")).toBe(-1);
  });
  it("uses the ASX type code through the existing classifier", () => {
    expect(titleTone("Statement", "trading halt")).toBe(-1);
    expect(titleTone("Statement", "change in substantial holding")).toBe(0);
  });
});

const ann = (code: string, publishedAt: string, title: string, ps = true): ToneAnnouncement => ({
  code,
  publishedAt,
  priceSensitive: ps,
  type: null,
  title,
});
const PREV = "2030-03-01T07:10:00.000Z";
const CUT = "2030-03-04T07:10:00.000Z";

describe("companyTones (TONE.v1)", () => {
  it("sums price-sensitive title tones and clips to [-3, 3]", () => {
    const a = [
      ...Array.from({ length: 5 }, (_, i) =>
        ann("AAA", `2030-03-02T0${i}:00:00.000Z`, "Upgrade to guidance"),
      ),
      ann("BBB", "2030-03-02T01:00:00.000Z", "Downgrade"),
      ann("BBB", "2030-03-02T02:00:00.000Z", "Upgrade"),
      ann("CCC", "2030-03-02T03:00:00.000Z", "Impairment"),
    ];
    const t = companyTones({ announcements: a, prevCutoff: PREV, cutoff: CUT });
    expect(t.get("AAA")).toBe(3);
    expect(t.has("BBB")).toBe(false); // zero tones are omitted
    expect(t.get("CCC")).toBe(-1);
    const neg = Array.from({ length: 5 }, (_, i) =>
      ann("DDD", `2030-03-02T0${i}:00:00.000Z`, "Impairment"),
    );
    expect(companyTones({ announcements: neg, prevCutoff: PREV, cutoff: CUT }).get("DDD")).toBe(-3);
  });

  it("known-at bound: after the previous cut-off up to and including this cut-off", () => {
    const a = [
      ann("AAA", "2030-03-01T07:09:00.000Z", "Upgrade"), // 18:09 the day before: before the previous cut-off
      ann("BBB", "2030-03-01T07:11:00.000Z", "Upgrade"), // 18:11: after it, counts
      ann("CCC", "2030-03-04T07:10:00.000Z", "Upgrade"), // exactly at the cut-off: counts
      ann("DDD", "2030-03-04T07:11:00.000Z", "Upgrade"), // after the cut-off: not known
      ann("EEE", "2030-03-01T07:10:00.000Z", "Upgrade"), // exactly the previous cut-off: strictly after is required
    ];
    const t = companyTones({ announcements: a, prevCutoff: PREV, cutoff: CUT });
    expect([...t.keys()].sort()).toEqual(["BBB", "CCC"]);
  });

  it("ignores announcements that are not price-sensitive and codes outside the active set", () => {
    const a = [
      ann("AAA", "2030-03-02T00:00:00.000Z", "Upgrade", false),
      ann("BBB", "2030-03-02T00:00:00.000Z", "Upgrade"),
      ann("CCC", "2030-03-02T00:00:00.000Z", "Upgrade"),
    ];
    const t = companyTones({
      announcements: a,
      prevCutoff: PREV,
      cutoff: CUT,
      active: new Set(["AAA", "BBB"]),
    });
    expect([...t.keys()]).toEqual(["BBB"]);
  });
});
