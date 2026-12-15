// @vitest-environment node
// D-1857: a degraded batch 2b night prints its partial-input reasons in the loadDayInputs stage
// line, so the log says why without a database read. Fixed reason codes only, never a company.
import { describe, expect, it } from "vitest";
import { a2Note, partialNote } from "@/lib/agents/batch2b";

describe("partialNote", () => {
  it("complete inputs read none", () => {
    expect(partialNote([])).toBe("none");
  });

  it("each reason once, in order, with a count when it repeats", () => {
    expect(partialNote(["a3_no_index_bar"])).toBe("a3_no_index_bar");
    expect(partialNote(["a3_no_index_bar", "a2_score_failed", "a2_score_failed"])).toBe(
      "a3_no_index_bar+a2_score_failedx2",
    );
  });
});

describe("a2Note (D-1899)", () => {
  it("is empty when every announcement was read, or when the inputs carry no A2 part", () => {
    expect(a2Note(undefined)).toBe("");
    expect(a2Note({ skipped: 0, note: null })).toBe("");
  });

  it("counts the skipped announcements and names the first error", () => {
    expect(a2Note({ skipped: 2, note: "RangeError(bad published_at)" })).toBe(
      " a2_skipped=2 a2_error=RangeError(bad published_at)",
    );
    expect(a2Note({ skipped: 0, note: "LibsqlError:SERVER_ERROR" })).toBe(
      " a2_skipped=0 a2_error=LibsqlError:SERVER_ERROR",
    );
    expect(a2Note({ skipped: 1, note: null })).toBe(" a2_skipped=1");
  });
});
