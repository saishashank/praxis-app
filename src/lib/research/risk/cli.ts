// D-1922 command line of the ASX risk look (bundled and run by scripts/research/risk/run.mjs; all logic here so tests can
// call it). Every command needs --history <dir> (the extract, outside the repository).
//
//   coverage    --history <dir>                                  counts only: dates, codes, bars, universe sizes
//   sources                                                      sha256 of the hashed source files
//   dev-prereg  --history <dir> [--core-only] [--root <repo>]    writes the Stage 0 draft (never hashes)
//   dev         --history <dir> --out <dir>                      W0 fit and placebos; needs the pushed Stage 0 hash
//   prereg      --history <dir> --out <dir> [--cut a,b]          writes the Stage 1 draft from the dev result
//   placebo     --history <dir> --out <dir>                      W1 placebos; needs the pushed Stage 1 hash
//   look        --history <dir> --out <dir> --i-am-the-one-look  the ONE look: M1 first, then Tier A and Tier B
//
// W2 and later sessions are never loaded: every command cuts the calendar at the end of its window.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  blockNights,
  buildSections,
  selectSurvivors,
  universeAt,
  MIN_CODES,
  type Section,
} from "./blocks";
import { historyFiles, loadWorld, type World } from "./data";
import { fitW0, runM1, runTierA, runTierB, TIER_B_CORE, TIER_B_EXTRA, TIER_A } from "./engine";
import {
  checkHashed,
  checkLookGate,
  dataDigest,
  gitAt,
  sourceShas,
  stage1Proof,
  LOOK_REL,
  OUT_DEV,
  OUT_LOOK,
  OUT_PLACEBO,
  OUT_RESULT,
  STAGE0_REL,
  STAGE1_REL,
  type Git,
} from "./gate";
import type { AppKit } from "./kit";
import { runPlacebo } from "./placebo";
import { buildStage0, buildStage1, type DevResult, type Stage0, type Stage1 } from "./prereg";
import { MIN_BAND, MIN_SURVIVORS } from "./values";
import { WINDOWS } from "./windows";

export type Io = { readonly log: (line: string) => void };
export type Deps = {
  readonly kit: AppKit;
  readonly git?: Git;
  /** Tests only: fewer blocks than the design's 40. */
  readonly minBlocks?: number;
};

function parseArgs(argv: readonly string[]) {
  const [cmd = "", ...rest] = argv;
  const opts = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("--")) continue;
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      opts.set(a.slice(2), next);
      i++;
    } else flags.add(a.slice(2));
  }
  return { cmd, opts, flags };
}

function guardOut(out: string, root: string): string {
  const abs = path.resolve(out);
  const rel = path.relative(root, abs);
  if (!rel.startsWith("..") && !path.isAbsolute(rel))
    throw new Error("--out must lie outside the repository (SEC-110)");
  mkdirSync(abs, { recursive: true });
  return abs;
}

const json = (file: string, value: unknown, exclusive = false): void => {
  writeFileSync(
    file,
    JSON.stringify(value, null, 2) + "\n",
    exclusive ? { flag: "wx" } : undefined,
  );
};

const usesExtra = (tests: readonly string[]): boolean =>
  tests.some((t) => (TIER_B_EXTRA as readonly string[]).includes(t));

// ---- coverage (counts only) -------------------------------------------------------------------------------------

const span = (xs: readonly number[]) => {
  const v = [...xs].sort((a, b) => a - b);
  return {
    blocks: v.length,
    min: v[0] ?? 0,
    median: v[v.length >> 1] ?? 0,
    max: v[v.length - 1] ?? 0,
  };
};

export function coverage(world: World, files: number, kit: AppKit) {
  const barsByYear: Record<string, number> = {};
  let bars = 0;
  let codesWithBreaks = 0;
  for (const s of world.stocks) {
    bars += s.session.length;
    for (const t of s.session) {
      const y = world.dates[t]!.slice(0, 4);
      barsByYear[y] = (barsByYear[y] ?? 0) + 1;
    }
    if (s.breaksUpTo[s.breaksUpTo.length - 1]! > 0) codesWithBreaks += 1;
  }
  const window = (w: "w0" | "w1") => {
    const nights = blockNights(world, w).map((t) => {
      const universe = universeAt(world, t);
      return { names: universe.length, survivors: selectSurvivors(world, kit, t, universe).length };
    });
    const survivors = nights.map((n) => n.survivors);
    return {
      ...span(nights.map((n) => n.names)),
      under50: nights.filter((n) => n.names < MIN_CODES).length,
      survivors: {
        ...span(survivors),
        // the fewest names that can fill three bands of 20 (S-move) and a basket pool (P1b)
        enoughForBands: survivors.filter((n) => n >= 3 * MIN_BAND).length,
        enoughForBaskets: survivors.filter((n) => n >= MIN_SURVIVORS).length,
      },
    };
  };
  return {
    files,
    codes: world.stocks.length,
    sessions: world.dates.length,
    first: world.dates[0] ?? null,
    last: world.dates[world.dates.length - 1] ?? null,
    bars,
    barsByYear,
    codesWithUnexplainedBreaks: codesWithBreaks,
    regimeKnownFrom: world.dates[world.regime.findIndex((r) => r !== "unknown")] ?? null,
    codesWithIndustry: world.stocks.filter((s) => world.industry.has(s.code)).length,
    w0: window("w0"),
    w1: window("w1"),
  };
}

// ---- runs -------------------------------------------------------------------------------------------------------

function devRun(history: string, stage0: Stage0, stage0Sha: string, deps: Deps): DevResult {
  const world = loadWorld(history, WINDOWS.w0.to);
  const nights = blockNights(world, "w0");
  const head = buildSections(world, deps.kit, nights, { level: "m1" });
  const m1 = runM1(head, { eras: false, minBlocks: deps.minBlocks });
  const base = { stage0Sha, data: stage0.data, m1 };
  // the W0 leg decides whether anything else is computed
  if (m1.verdict !== "PASS") return { ...base, fit: null, placebo: null };
  const secs = buildSections(world, deps.kit, nights, {
    level: "all",
    extra: usesExtra(stage0.tierB),
  });
  const fit = fitW0(secs, { extra: usesExtra(stage0.tierB) });
  const tests = ["M1", ...TIER_A, ...stage0.tierB.filter((t) => t !== "R-regime")];
  const placebo = runPlacebo({
    secs,
    tests,
    constants: fit.constants,
    minBlocks: deps.minBlocks,
  });
  return { ...base, fit, placebo };
}

type W1 = { world: World; secs: Section[] };

function loadW1(history: string, deps: Deps, level: "m1" | "all", extra: boolean): W1 {
  const world = loadWorld(history, WINDOWS.w1.to);
  return {
    world,
    secs: buildSections(world, deps.kit, blockNights(world, "w1"), { level, extra }),
  };
}

/** W0 blocks (volatility and regime only) before the W1 blocks, for R-regime. */
function pooledOf(w: W1, deps: Deps): Section[] {
  const inW1 = new Set(w.secs.map((s) => s.t));
  const early = blockNights(w.world, "pooled").filter((t) => !inW1.has(t));
  return [...buildSections(w.world, deps.kit, early, { level: "m1" }), ...w.secs].sort(
    (a, b) => a.t - b.t,
  );
}

function placeboRun(history: string, stage1: Stage1, sha: string, deps: Deps) {
  const w = loadW1(history, deps, "all", usesExtra(stage1.tierB));
  const run = runPlacebo({
    secs: w.secs,
    tests: ["M1", ...stage1.tierA, ...stage1.tierB],
    constants: stage1.constants,
    pooled: stage1.tierB.includes("R-regime") ? pooledOf(w, deps) : undefined,
    proof: stage1Proof(sha),
    minBlocks: deps.minBlocks,
  });
  return { stage1Sha: sha, ...run };
}

function lookRun(
  history: string,
  stage1: Stage1,
  sha: string,
  deps: Deps,
  placeboVoided: readonly string[],
) {
  const first = loadW1(history, deps, "m1", false);
  const m1 = runM1(first.secs, { eras: true, minBlocks: deps.minBlocks });
  if (m1.verdict !== "PASS")
    return { stage1Sha: sha, m1, stopped: "M1 did not pass: nothing else was computed" };
  const w: W1 = {
    world: first.world,
    secs: buildSections(first.world, deps.kit, blockNights(first.world, "w1"), {
      level: "all",
      extra: usesExtra(stage1.tierB),
    }),
  };
  const voided = [...new Set([...stage1.voided, ...placeboVoided])];
  const o = { minBlocks: deps.minBlocks, voided };
  return {
    stage1Sha: sha,
    m1,
    voided,
    tierA: runTierA(w.secs, stage1.constants, o),
    tierB: runTierB({
      secs: w.secs,
      pooled: pooledOf(w, deps),
      proof: stage1Proof(sha),
      tests: stage1.tierB,
      ...o,
    }),
  };
}

// ---- main -------------------------------------------------------------------------------------------------------

export async function main(
  argv: readonly string[],
  deps: Deps,
  io: Io = { log: (l) => console.log(l) },
): Promise<number> {
  const { cmd, opts, flags } = parseArgs(argv);
  const root = path.resolve(opts.get("root") ?? process.cwd());
  const git = deps.git ?? gitAt(root);
  const need = (k: string): string => {
    const v = opts.get(k);
    if (!v) throw new Error(`--${k} is required`);
    return v;
  };
  const refuse = (reason: string): number => {
    io.log(reason);
    return 2;
  };
  const hashed = (rel: string, history: string) => checkHashed({ root, rel, git, history });
  try {
    switch (cmd) {
      case "coverage": {
        const history = need("history");
        const world = loadWorld(history, WINDOWS.w1.to);
        io.log(JSON.stringify(coverage(world, historyFiles(history).length, deps.kit), null, 2));
        return 0;
      }
      case "sources":
        io.log(JSON.stringify(sourceShas(root), null, 2));
        return 0;
      case "dev-prereg": {
        const tierB = flags.has("core-only") ? TIER_B_CORE : [...TIER_B_CORE, ...TIER_B_EXTRA];
        const doc = buildStage0({
          tierB,
          data: dataDigest(need("history")),
          sources: sourceShas(root),
        });
        const file = path.join(root, STAGE0_REL);
        mkdirSync(path.dirname(file), { recursive: true });
        json(file, doc);
        io.log(`wrote ${STAGE0_REL} (a draft: hash, commit and push it before \`dev\`)`);
        return 0;
      }
      case "dev": {
        const history = need("history");
        const out = guardOut(need("out"), root);
        const gate = hashed(STAGE0_REL, history);
        if (!gate.ok) return refuse(gate.reason);
        const res = devRun(history, gate.doc as Stage0, gate.sha, deps);
        json(path.join(out, OUT_DEV), res);
        io.log(JSON.stringify(res, null, 2));
        return res.m1.verdict === "PASS" && res.placebo?.pass === true ? 0 : 1;
      }
      case "prereg": {
        const history = need("history");
        const out = guardOut(need("out"), root);
        const gate = hashed(STAGE0_REL, history);
        if (!gate.ok) return refuse(gate.reason);
        const dev = JSON.parse(readFileSync(path.join(out, OUT_DEV), "utf8")) as DevResult;
        if (dev.stage0Sha !== gate.sha)
          return refuse("refused: the dev result was not made under this Stage 0");
        const doc = buildStage1({
          stage0: gate.doc as Stage0,
          dev,
          cut: opts.get("cut")?.split(",") ?? [],
          sources: sourceShas(root),
        });
        json(path.join(root, STAGE1_REL), doc);
        io.log(`wrote ${STAGE1_REL} (a draft: hash, commit and push it before \`placebo\`)`);
        return 0;
      }
      case "placebo": {
        const history = need("history");
        const out = guardOut(need("out"), root);
        const gate = hashed(STAGE1_REL, history);
        if (!gate.ok) return refuse(gate.reason);
        const res = placeboRun(history, gate.doc as Stage1, gate.sha, deps);
        json(path.join(out, OUT_PLACEBO), res);
        io.log(JSON.stringify(res, null, 2));
        return res.pass ? 0 : 1;
      }
      case "look": {
        const history = need("history");
        const out = opts.get("out") ? guardOut(opts.get("out")!, root) : undefined;
        const gate = checkLookGate({
          root,
          git,
          history,
          out,
          flag: flags.has("i-am-the-one-look"),
        });
        if (!gate.ok) return refuse(gate.reason);
        // recorded before any value is computed, exclusively: a crash still spends the look
        const record = { started: "look", prereg: STAGE1_REL, sha256: gate.sha };
        json(path.join(root, LOOK_REL), record, true);
        json(path.join(out!, OUT_LOOK), record, true);
        const res = lookRun(history, gate.doc as Stage1, gate.sha, deps, gate.voided);
        json(path.join(out!, OUT_RESULT), res);
        io.log(JSON.stringify(res, null, 2));
        return 0;
      }
      default:
        io.log(
          "usage: coverage | sources | dev-prereg | dev | prereg | placebo | look (see the header of src/lib/research/risk/cli.ts)",
        );
        return 2;
    }
  } catch (e) {
    io.log(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
