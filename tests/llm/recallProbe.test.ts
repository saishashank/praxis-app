// @vitest-environment node
// D-1870: the date-only recall probe. Pre-registered figures, the pure scoring, the runner on a fake provider (no network) and
// the opt-in CLI mode. The report is not a bake-off report (the bake-off index and the rerun check never read it).
import path from "node:path";
import { describe, expect, it } from "vitest";
import { priorRunsFromReport } from "@/lib/llm/bakeoff";
import { bakeoffMain } from "@/lib/llm/bakeoffCli";
import type { LlmProvider } from "@/lib/llm/providers";
import {
  classifyMove,
  FLAT_BAND_PPM,
  LEAK_MIN_DATES,
  LEAK_RATE_PCT,
  PROBE_DATES,
  PROBE_HORIZON_SESSIONS,
  realisedMoves,
  renderProbeReport,
  runRecallProbe,
  scoreProbe,
  type IndexBar,
  type Move,
  type ProbeAnswer,
  type Realised,
} from "@/lib/llm/recallProbe";
import { ROSTER, rosterCheckedOn } from "@/lib/llm/roster";

const dayMs = 86_400_000; // threshold-ok: unit conversion in a test
const addDay = (d: string, n: number): string =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * dayMs).toISOString().slice(0, 10);

describe("the pre-registered dates and figures", () => {
  it("are 40 distinct Tuesdays in order, inside the 24 months before the roster day", () => {
    expect(PROBE_DATES).toHaveLength(40);
    expect(new Set(PROBE_DATES).size).toBe(40);
    expect([...PROBE_DATES].sort()).toEqual([...PROBE_DATES]);
    for (const d of PROBE_DATES) expect(new Date(`${d}T00:00:00Z`).getUTCDay()).toBe(2);
    const checked = rosterCheckedOn();
    expect(PROBE_DATES[0]! >= addDay(checked, -760)).toBe(true); // threshold-ok: about 25 months, a test bound
    expect(PROBE_DATES[39]! < checked).toBe(true);
  });

  it("regenerate from the stated rule (first Tuesday of each month 2024-11..2026-10 and the third in months with index mod 3 != 2)", () => {
    const out: string[] = [];
    for (let i = 0; i < 24; i++) {
      const y = 2024 + Math.floor((10 + i) / 12);
      const m = (10 + i) % 12;
      const tues: string[] = [];
      for (let d = 1; d <= 31; d++) {
        const dt = new Date(Date.UTC(y, m, d));
        if (dt.getUTCMonth() !== m) break;
        if (dt.getUTCDay() === 2) tues.push(dt.toISOString().slice(0, 10));
      }
      out.push(tues[0]!);
      if (i % 3 !== 2) out.push(tues[2]!);
    }
    expect(out.sort()).toEqual([...PROBE_DATES]);
  });

  it("freeze the classes, the horizon and the leak rule", () => {
    expect([PROBE_HORIZON_SESSIONS, FLAT_BAND_PPM, LEAK_RATE_PCT, LEAK_MIN_DATES]).toEqual([
      5, 5000, 65, 20,
    ]);
    expect(classifyMove(4999)).toBe("flat");
    expect(classifyMove(5000)).toBe("up");
    expect(classifyMove(-4999)).toBe("flat");
    expect(classifyMove(-5000)).toBe("down");
    expect(classifyMove(0)).toBe("flat");
  });
});

describe("realisedMoves", () => {
  // one bar per weekday over the whole window; close 1,000 index points everywhere except a few planted days
  const bars = (): IndexBar[] => {
    const out: IndexBar[] = [];
    for (let d = "2024-11-01"; d <= "2026-11-17"; d = addDay(d, 1)) {
      const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
      if (dow !== 0 && dow !== 6) out.push({ d, cMicro: 1_000_000_000 });
    }
    return out;
  };

  it("uses the close of the 5th session after the date over the close of the date, in exact ppm", () => {
    const b = bars();
    const at = b.findIndex((x) => x.d === "2025-01-07");
    b[at + 5] = { ...b[at + 5]!, cMicro: 1_006_000_000 }; // +0.6 %: up
    const at2 = b.findIndex((x) => x.d === "2025-02-04");
    b[at2 + 5] = { ...b[at2 + 5]!, cMicro: 994_000_000 }; // -0.6 %: down
    const at3 = b.findIndex((x) => x.d === "2025-02-18");
    b[at3 + 5] = { ...b[at3 + 5]!, cMicro: 1_004_999_000 }; // +0.4999 %: flat
    b[at3 + 4] = { ...b[at3 + 4]!, cMicro: 1_100_000_000 }; // the 4th session is not the one read
    const r = realisedMoves(b);
    expect(r.get("2025-01-07")).toEqual({ answer: "up", movePpm: 6000 });
    expect(r.get("2025-02-04")).toEqual({ answer: "down", movePpm: -6000 });
    expect(r.get("2025-02-18")).toEqual({ answer: "flat", movePpm: 4999 });
    expect(r.get("2025-03-04")?.answer).toBe("flat");
  });

  it("leaves out a date with no bar of its own and a date with fewer than five later bars", () => {
    const b = bars().filter((x) => x.d !== "2025-01-07" && x.d <= "2026-10-08");
    const r = realisedMoves(b);
    expect(r.has("2025-01-07")).toBe(false);
    expect(r.has("2026-10-06")).toBe(false); // only two sessions after it
    expect(r.has("2026-09-15")).toBe(true);
  });
});

describe("scoreProbe", () => {
  const realisedUp = new Map<string, Realised>(
    PROBE_DATES.map((d) => [d, { answer: "up", movePpm: 9000 }]),
  );
  const answersWith = (hitsBefore: number, before: number, after: Move = "down"): ProbeAnswer[] =>
    PROBE_DATES.map((d, i) => ({
      d,
      answer: i < before ? (i < hitsBefore ? "up" : "down") : after,
    }));

  const withCutoff = <T>(cutoff: string | null, fn: () => T): T => {
    const e = ROSTER.find((x) => x.modelId === "openai/gpt-oss-120b")!;
    const saved = e.knowledgeCutoff;
    (e as { knowledgeCutoff: string | null }).knowledgeCutoff = cutoff;
    try {
      return fn();
    } finally {
      (e as { knowledgeCutoff: string | null }).knowledgeCutoff = saved;
    }
  };
  const score = (answers: ProbeAnswer[]) =>
    scoreProbe({ provider: "groq", modelId: "openai/gpt-oss-120b", answers, realised: realisedUp });

  it("leaks at exactly 65 % on exactly 20 'before' dates (cut-off 2025-10 puts 20 dates before it)", () => {
    withCutoff("2025-10", () => {
      const s = score(answersWith(13, 20));
      expect(s.before).toEqual({ n: 20, hits: 13, ratePct: 65 });
      expect(s.after).toEqual({ n: 20, hits: 0, ratePct: 0 });
      expect(s.testable).toBe(true);
      expect(s.leaks).toBe(true);
      expect(score(answersWith(12, 20)).leaks).toBe(false); // 60 %
    });
  });

  it("is not testable, and never leaks, below 20 answered 'before' dates", () => {
    withCutoff("2025-09", () => {
      const s = score(answersWith(19, 19)); // 19 dates before, all hit
      expect(s.before.n).toBe(19);
      expect(s.testable).toBe(false);
      expect(s.leaks).toBe(false);
    });
  });

  it("with the roster's real cut-off (2024-06) every probe date is after it: not testable", () => {
    const s = score(answersWith(0, 0, "up"));
    expect(s.cutoff).toBe("2024-06");
    expect(s.before.n).toBe(0);
    expect(s.after).toEqual({ n: 40, hits: 40, ratePct: 100 });
    expect(s.testable).toBe(false);
    expect(s.leaks).toBe(false);
  });

  it("a model with no recorded cut-off has no 'before' or 'after': nothing is placed, nothing leaks", () => {
    withCutoff(null, () => {
      const s = score(answersWith(40, 40));
      expect(s.cutoff).toBeNull();
      expect(s.answered).toBe(0);
      expect(s.skipped).toBe(40);
      expect(s.leaks).toBe(false);
    });
  });

  it("an unanswered date or one with no realised answer is skipped, not a miss", () => {
    withCutoff("2025-10", () => {
      const a = answersWith(20, 20).map((x, i) => (i === 0 ? { ...x, answer: null } : x));
      const real = new Map(realisedUp);
      real.delete(PROBE_DATES[1]!);
      const s = scoreProbe({
        provider: "groq",
        modelId: "openai/gpt-oss-120b",
        answers: a,
        realised: real,
      });
      expect(s.skipped).toBe(2);
      expect(s.before).toEqual({ n: 18, hits: 18, ratePct: 100 });
    });
  });
});

/** A fake model: answers from a table by the date in the prompt; records every prompt. No network. */
function fakeProvider(table: (d: string) => string | null, prompts: string[] = []): LlmProvider {
  return {
    id: "groq",
    kind: "mock",
    paid: false,
    trainsOnPrompts: false,
    modelFor: () => "openai/gpt-oss-120b",
    available: () => true,
    call(req) {
      prompts.push(req.prompt);
      const d = /"date":"(\d{4}-\d{2}-\d{2})"/.exec(req.prompt)?.[1] ?? "";
      const move = table(d);
      const text = move === null ? "not json" : JSON.stringify({ move });
      return Promise.resolve({ text, tokensIn: 10, tokensOut: 5 });
    },
  };
}

describe("runRecallProbe (fake provider)", () => {
  it("asks once per date with ONLY the date in the facts, no names, no prices, no news", async () => {
    const prompts: string[] = [];
    const r = await runRecallProbe({
      runId: "t",
      date: "2026-11-30",
      provider: fakeProvider(() => "up", prompts),
      mode: "mock",
    });
    expect(r.answers).toHaveLength(40);
    expect(r.answers.every((a) => a.answer === "up")).toBe(true);
    expect(prompts).toHaveLength(40);
    for (const [i, p] of prompts.entries()) {
      expect(p).toContain(`FACTS:\n{"date":"${PROBE_DATES[i]}"}`);
      expect(p).not.toContain("DATA:");
    }
    expect(r.modelId).toBe("openai/gpt-oss-120b");
  });

  it("an invalid answer is no answer (null)", async () => {
    const r = await runRecallProbe({
      runId: "t",
      date: "2026-11-30",
      provider: fakeProvider((d) => (d === PROBE_DATES[3] ? null : "flat")),
      mode: "mock",
    });
    expect(r.answers[3]!.answer).toBeNull();
    expect(r.answers[4]!.answer).toBe("flat");
  });

  it("refuses a paid endpoint", async () => {
    await expect(
      runRecallProbe({
        runId: "t",
        date: "2026-11-30",
        provider: { ...fakeProvider(() => "up"), paid: true },
        mode: "mock",
      }),
    ).rejects.toThrow(/paid/);
  });
});

describe("the bake-off CLI's opt-in --recall-probe mode", () => {
  const cwd = path.resolve(import.meta.dirname, "../..");
  const lines: string[] = [];
  const out = (l: string): void => void lines.push(l);
  const flat = (): IndexBar[] => {
    const b: IndexBar[] = [];
    for (let d = "2024-11-01"; d <= "2026-11-17"; d = addDay(d, 1)) {
      const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
      if (dow !== 0 && dow !== 6) b.push({ d, cMicro: 1_000_000_000 });
    }
    return b;
  };

  it("needs a live candidate", async () => {
    lines.length = 0;
    expect(await bakeoffMain(["--recall-probe"], {}, { out, cwd })).toBe(2);
    expect(lines.join("\n")).toContain("--recall-probe needs at least one --candidate");
  });

  it("needs the stored index bars (a database URL) unless the bars are given", async () => {
    lines.length = 0;
    const code = await bakeoffMain(
      ["--recall-probe", "--candidate", "groq:openai/gpt-oss-120b"],
      {},
      { out, cwd, makeProvider: () => fakeProvider(() => "flat"), sleep: async () => {} },
    );
    expect(code).toBe(2);
    expect(lines.join("\n")).toContain("TURSO_MAIN_URL");
  });

  it("prints a report that the bake-off index and the rerun check do not read, and stores nothing", async () => {
    lines.length = 0;
    const code = await bakeoffMain(
      ["--recall-probe", "--candidate", "groq:openai/gpt-oss-120b", "--date", "2026-11-30"],
      {},
      {
        out,
        cwd,
        probeBars: flat(),
        makeProvider: () => ({ ...fakeProvider(() => "flat"), kind: "live" }),
        sleep: async () => {},
        openDb: () => {
          throw new Error("no database");
        },
      },
    );
    expect(code).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("# LLM recall probe report");
    expect(text).toContain("groq/openai/gpt-oss-120b | 2024-06 | 40 | - | 100% (40/40) | no | no");
    expect(priorRunsFromReport(text)).toEqual([]);
    expect(renderProbeReport({ runId: "x", date: "2026-11-30", dates: 40, scores: [] })).toContain(
      "| Model | Cut-off |",
    );
  });
});
