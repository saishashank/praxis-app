// @vitest-environment node
// D-1914: two code guards. (1) The promotion code of the Cortex and of learning never reaches the proof files' reader, so a
// measure "tested for" volatility can never move a family. (2) No new module computes a t, p or Wilson bound on pick
// outcomes: every such look spends part of the test budget and must be a registered runner.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");
const rel = (f: string): string => path.relative(ROOT, f).split(path.sep).join("/");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const f = path.join(dir, name);
    if (statSync(f).isDirectory()) return walk(f);
    return /\.(ts|tsx|mjs)$/.test(name) && !/\.test\./.test(name) ? [f] : [];
  });
}

const IMPORT_RE = /(?:from\s+|import\s*\(\s*)["']((?:@\/|\.)[^"']*)["']/g;

/** The repo file an import names, or null (a package, or a file that is not code). */
function resolveImport(from: string, spec: string): string | null {
  const base = spec.startsWith("@/")
    ? path.join(ROOT, "src", spec.slice(2))
    : path.resolve(path.dirname(from), spec);
  for (const end of ["", ".ts", ".tsx", ".mjs", "/index.ts"]) {
    const f = base + end;
    if (existsSync(f) && statSync(f).isFile()) return f;
  }
  return null;
}

/** Every repo file reachable from `roots` through imports. */
function closure(roots: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const todo = [...roots];
  while (todo.length > 0) {
    const f = todo.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const m of readFileSync(f, "utf8").matchAll(IMPORT_RE)) {
      const to = resolveImport(f, m[1]!);
      if (to !== null) todo.push(to);
    }
  }
  return seen;
}

describe("promotion code cannot see the evidence file (D-1914)", () => {
  it("reaches neither the reader nor the two files from the Cortex or the learning code that can promote", () => {
    // the whole Cortex (its MONEY step is where a family moves) and the two learning modules that promote a rule; the
    // learning jobs that only write review words do render the honesty line and are not promotion code
    const roots = [
      ...walk(path.join(ROOT, "src/lib/cortex")),
      path.join(ROOT, "src/lib/learning/promotion.ts"),
      path.join(ROOT, "src/lib/learning/challengerLifecycle.ts"),
    ];
    expect(roots.map(rel)).toContain("src/lib/cortex/learn/base.ts");
    expect(roots.map(rel)).toContain("src/lib/cortex/learn/baseStage.ts");
    const reached = [...closure(roots)].map(rel);
    expect(reached).not.toContain("src/lib/proof/evidence.ts");
  });

  it("the walk does follow imports", () => {
    const reached = [...closure([path.join(ROOT, "src/lib/picks/proofWording.ts")])].map(rel);
    expect(reached).toContain("src/lib/proof/evidence.ts");
  });
});

/** Text that says a module works on pick outcomes. */
const OUTCOME_RE = /pick_outcome|\bnet_micro\b|\bnet_ppm\b|\bnetMicro\b|\bnetPpm\b/;
/** Text that says a module computes (or imports) a t, p or Wilson statistic. */
const STAT_RE =
  /wilson\w*\s*\(|\btStat\w*|\bpValue\b|\boneSidedP\w*|\bneweyWest\w*|\bnwLower\w*|\btQuantile\b|\btCritical\b|\bnormalCdf\b|["']@\/lib\/stats\//i;

/** The modules that match today (2026-12-22). A new name here needs a pre-registration and a share of the test budget. */
const ALLOWED = [
  "src/lib/committee/trial.ts",
  "src/lib/cortex/look.ts",
  "src/lib/cortex/monitors/promotion.ts",
  "src/lib/cortex/night.ts",
  "src/lib/cortex/stage.ts",
  "src/lib/learning/schema.ts",
  "src/lib/learning/weeklyStages.ts",
  "src/lib/picks/slResTrial.ts",
  "src/lib/picks/sl52hTrial.ts",
  "src/lib/picks/success.ts",
  "src/lib/picks/unprovenTrial.ts",
  "src/lib/research/eventStudy.ts",
  "src/lib/research/lineages/shockStops.ts",
  "src/lib/shortShadow/evaluate.ts",
  "src/lib/ui/loaders/cards.ts",
];

describe("no new statistic on pick outcomes (D-1914)", () => {
  it("only the allow-listed modules compute a t, p or Wilson bound beside pick outcomes", () => {
    const found = [...walk(path.join(ROOT, "src")), ...walk(path.join(ROOT, "scripts"))]
      .filter((f) => {
        const s = readFileSync(f, "utf8");
        return OUTCOME_RE.test(s) && STAT_RE.test(s);
      })
      .map(rel);
    expect(found.filter((f) => !ALLOWED.includes(f))).toEqual([]);
    expect(found).toContain("src/lib/picks/success.ts");
  });
});
