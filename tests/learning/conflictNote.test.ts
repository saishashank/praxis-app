// D-1900: the arena-learn line names final attribution rows the night contradicted (kept as stored, counted).
import { describe, expect, it } from "vitest";
import { conflictNote } from "@/lib/arena/cli";

describe("conflictNote (D-1900)", () => {
  it("is empty when nothing was contradicted or nothing ran", () => {
    expect(conflictNote(undefined, undefined)).toBe("");
    expect(conflictNote({ n: 0, first: null }, undefined)).toBe("");
  });

  it("adds both counts and names the first contradiction's fields", () => {
    expect(conflictNote({ n: 1, first: null }, { n: 2, first: "blocked differs mfe_ppm" })).toBe(
      " final_conflicts=3 (blocked differs mfe_ppm)",
    );
    expect(conflictNote({ n: 1, first: "trade differs net_micro" }, { n: 1, first: "x" })).toBe(
      " final_conflicts=2 (trade differs net_micro)",
    );
    expect(conflictNote({ n: 2, first: null })).toBe(" final_conflicts=2");
  });
});
