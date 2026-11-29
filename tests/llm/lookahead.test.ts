// @vitest-environment node
// D-1870: the look-ahead guard. Evidence counts only when dated after the last day of the model's cut-off month; no recorded
// cut-off, or a model that is not in the roster, cannot be cleared. Pure: no clock, no network.
import { describe, expect, it } from "vitest";
import {
  evidenceCounts,
  filterCountedEvidence,
  modelsForStore,
  rosterCutoff,
} from "@/lib/llm/lookahead";
import { ROSTER } from "@/lib/llm/roster";

const G = { provider: "groq", modelId: "openai/gpt-oss-120b" }; // cut-off 2024-06
const NO_CUTOFF = { provider: "groq", modelId: "qwen/qwen3.8-27b" }; // none recorded

describe("evidenceCounts", () => {
  it("counts the day after the last day of the cut-off month and not that day, nor earlier ones", () => {
    expect(evidenceCounts({ ...G, evidenceD: "2024-07-01" })).toEqual({
      counts: true,
      reason: "after_cutoff",
      cutoff: "2024-06",
    });
    expect(evidenceCounts({ ...G, evidenceD: "2024-06-30" })).toEqual({
      counts: false,
      reason: "on_or_before_cutoff",
      cutoff: "2024-06",
    });
    expect(evidenceCounts({ ...G, evidenceD: "2020-01-02" }).counts).toBe(false);
  });

  it("uses the last day of a short month (a February cut-off ends on the 28th or 29th)", () => {
    const t = ROSTER.find((e) => e.knowledgeCutoff === "2025-01")!;
    expect(
      evidenceCounts({ provider: t.provider, modelId: t.modelId, evidenceD: "2025-01-31" }).counts,
    ).toBe(false);
    expect(
      evidenceCounts({ provider: t.provider, modelId: t.modelId, evidenceD: "2025-02-01" }).counts,
    ).toBe(true);
  });

  it("does not count when no cut-off is recorded, and not when the model is not in the roster", () => {
    expect(evidenceCounts({ ...NO_CUTOFF, evidenceD: "2030-01-01" })).toEqual({
      counts: false,
      reason: "no_cutoff",
      cutoff: null,
    });
    expect(
      evidenceCounts({ provider: "groq", modelId: "zz-unknown", evidenceD: "2030-01-01" }),
    ).toEqual({
      counts: false,
      reason: "not_in_roster",
      cutoff: null,
    });
  });

  it("matches on the model id alone when a stored row names no provider (latest cut-off, any missing one blocks)", () => {
    expect(evidenceCounts({ modelId: "openai/gpt-oss-120b", evidenceD: "2024-07-01" }).counts).toBe(
      true,
    );
    expect(evidenceCounts({ modelId: "qwen/qwen3.8-27b", evidenceD: "2030-01-01" }).reason).toBe(
      "no_cutoff",
    );
    expect(rosterCutoff(null, "openai/gpt-oss-120b")).toEqual({ found: true, cutoff: "2024-06" });
    expect(rosterCutoff("google", "openai/gpt-oss-120b")).toEqual({ found: false, cutoff: null });
  });

  it("refuses a malformed date", () => {
    expect(() => evidenceCounts({ ...G, evidenceD: "2024-6-1" })).toThrow(/YYYY-MM-DD/);
  });
});

describe("filterCountedEvidence", () => {
  type R = { m: string | null; d: string; v: number };
  const rows: R[] = [
    { m: "openai/gpt-oss-120b", d: "2024-06-30", v: 1 },
    { m: "openai/gpt-oss-120b", d: "2024-07-01", v: 2 },
    { m: "openai/gpt-oss-120b", d: "2026-01-05", v: 3 },
    { m: "qwen/qwen3.8-27b", d: "2026-01-05", v: 4 },
    { m: null, d: "2026-01-05", v: 5 },
  ];
  const get = (r: R) => ({ modelId: r.m, evidenceD: r.d });

  it("keeps the rows that count, drops the rest and summarises per model with its cut-off", () => {
    const f = filterCountedEvidence(rows, get);
    expect(f.kept.map((r) => r.v)).toEqual([2, 3]);
    expect(f.dropped.map((r) => r.v)).toEqual([1, 4, 5]);
    expect(f.models).toEqual([
      { modelId: "none", cutoff: null, reason: "not_in_roster", kept: 0, dropped: 1 },
      {
        modelId: "openai/gpt-oss-120b",
        cutoff: "2024-06",
        reason: "after_cutoff",
        kept: 2,
        dropped: 1,
      },
      { modelId: "qwen/qwen3.8-27b", cutoff: null, reason: "no_cutoff", kept: 0, dropped: 1 },
    ]);
  });

  it("a later roster cut-off takes old evidence out again (the guard reads the roster cut-off now)", () => {
    const entry = ROSTER.find((e) => e.modelId === "openai/gpt-oss-120b")!;
    const saved = entry.knowledgeCutoff;
    try {
      expect(filterCountedEvidence(rows, get).kept.map((r) => r.v)).toEqual([2, 3]);
      (entry as { knowledgeCutoff: string | null }).knowledgeCutoff = "2025-12";
      expect(filterCountedEvidence(rows, get).kept.map((r) => r.v)).toEqual([3]);
    } finally {
      (entry as { knowledgeCutoff: string | null }).knowledgeCutoff = saved;
    }
  });

  it("stores model id and cut-off, at most eight models", () => {
    const f = filterCountedEvidence(rows, get);
    expect(modelsForStore(f.models)[1]).toEqual({
      model: "openai/gpt-oss-120b",
      cutoff: "2024-06",
      kept: 2,
      dropped: 1,
    });
    expect(modelsForStore(f.models, 2)).toHaveLength(2);
  });
});
