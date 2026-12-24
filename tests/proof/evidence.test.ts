import { describe, expect, it } from "vitest";
import ledger from "../../docs/research/alpha_ledger.json";
import {
  evidenceRows,
  hasProvenProfit,
  passedTest,
  provenEntries,
  type EvidenceRow,
} from "@/lib/proof/evidence";

const row = (test: string, verdict: EvidenceRow["verdict"]): EvidenceRow => ({
  test,
  measure: null,
  claim: "range",
  preregSha256: "a".repeat(64),
  window: "2022-01-03..2026-05-19",
  verdict,
  lookedOn: "2026-12-30",
});

describe("proof files (D-1913)", () => {
  it("the shares of each ledger add up to its total", () => {
    for (const l of Object.values(ledger.ledgers)) {
      const sum = l.shares.reduce((s, x) => s + x.alpha, 0);
      expect(sum).toBeCloseTo(l.total, 10);
      expect(new Set(l.shares.map((x) => x.id)).size).toBe(l.shares.length);
    }
  });

  it("nothing is proven for profit, and no evidence row claims a return", () => {
    expect(provenEntries()).toEqual([]);
    expect(hasProvenProfit()).toBe(false);
    expect(evidenceRows().some((r) => r.claim === "return")).toBe(false);
  });

  it("a proven entry counts for its own scope only", () => {
    const e = [{ id: "X", scope: "F1", preregSha256: "b".repeat(64), provenOn: "2031-01-02" }];
    expect(hasProvenProfit(undefined, e)).toBe(true);
    expect(hasProvenProfit("F1", e)).toBe(true);
    expect(hasProvenProfit("F2", e)).toBe(false);
  });

  it("only a PASS gives a verified line", () => {
    const rows = [row("T2", "FAIL"), row("S-move", "PASS"), row("P1b", "HARM")];
    expect(passedTest("T2", rows)).toBeNull();
    expect(passedTest("P1b", rows)).toBeNull();
    expect(passedTest("L-fit", rows)).toBeNull();
    expect(passedTest("S-move", rows)?.verdict).toBe("PASS");
  });
});
