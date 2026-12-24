// D-1912 Stage 0 command line (bundled and run by scripts/research/d1912/run.mjs; all logic here so tests can call it).
//
//   data-report  --bhavcopy <dir> --out <dir>             sessions, ISINs, universe sizes, exclusions, factor events
//   placebo      --bhavcopy <dir> --out <dir> [--seeds N] random and shuffled rankings through V1/V2/V3 (no A-D1-02)
//   turnover-au  --angles <dir> --out <dir>               AU M15 rank-only one-way turnover of V1/V2/V3 (no return read)
//   sources                                               sha256 of the cleaning and engine source files
//   prereg       --placebo <file> --report <file> --turnover <file> [--root <repo>]   writes the DRAFT prereg (never hashes)
//   look         --bhavcopy <dir> --out <dir> --i-am-the-one-look [--root <repo>]
//                the ONE Stage A look: refused unless docs/research/prereg/D-1912.json exists, its sha256 matches
//                D-1912.sha256, the source files still match the prereg, the flag is given and no look is recorded.
//
// THE HARD RULE (Stage 0): no command above except `look` computes an A-D1-02 value, rank, portfolio or return on IN data.
// `lookScore.ts` is imported only inside `runLook`, after every gate has passed. Output: counts and aggregate figures.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildPanel, parseBhavcopy, type DayRows, type Panel } from "./bhavcopy";
import { cleanPanel, type CleanPanel } from "./clean";
import { readAngleRaw } from "./angleChunk";
import {
  decide,
  IN_ROUND_TRIP,
  makeWorld,
  placeboPasses,
  randomScore,
  rankTurnover,
  ROUND_TRIP_COST,
  runVariant,
  shuffledScore,
  summarise,
  VARIANTS,
  type BlockResult,
  type ScoreFn,
  type World,
} from "./engine";
import { AU_PARCELS_AUD, dataReport, type AuRoundTrip } from "./report";
import { buildPrereg, SOURCE_FILES } from "./prereg";

export type Io = { readonly log: (line: string) => void };
export type Deps = { readonly auRoundTrip?: AuRoundTrip };

export const PREREG_REL = "docs/research/prereg/D-1912.json";
export const PREREG_SHA_REL = "docs/research/prereg/D-1912.sha256";
export const LOOK_RECORD = "D-1912.look.json";
/** The committed verdict of the one look; while it exists in the repository, no look runs again (any --out). */
export const RESULT_REL = "docs/research/prereg/D-1912.result.json";
export const PLACEBO_PRIMARY_SEED = "d1912-p0"; // threshold-ok: label of the primary placebo seed
export const PLACEBO_EXTRA_SEEDS = 20; // threshold-ok: extra placebo seeds, report only
/** The AU rank-only turnover uses the same warm-up and review spacing as the IN schedule. */
export const AU_FIRST_REVIEW = 252; // threshold-ok: D-1912 warm-up in sessions
export const AU_REVIEW_EVERY = 20; // threshold-ok: D-1912 review spacing in sessions

const sha256 = (s: string | Uint8Array): string => createHash("sha256").update(s).digest("hex");
/** Text hash with line endings normalised (a Windows checkout and a Linux one must agree). */
export const textSha = (text: string): string => sha256(text.replace(/\r\n/g, "\n"));

export function sourceShas(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of SOURCE_FILES) out[f] = textSha(readFileSync(path.join(root, f), "utf8"));
  return out;
}

function parseArgs(argv: readonly string[]): {
  cmd: string;
  opts: Map<string, string>;
  flags: Set<string>;
} {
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

const REPO_ROOT = process.cwd();

function guardOut(out: string, root: string): string {
  const abs = path.resolve(out);
  const rel = path.relative(root, abs);
  if (!rel.startsWith("..") && !path.isAbsolute(rel))
    throw new Error("--out must lie outside the repository (SEC-110)");
  mkdirSync(abs, { recursive: true });
  return abs;
}

// ---- loading ----------------------------------------------------------------------------------------------------

export function loadDays(dir: string): { days: DayRows[]; skipped: string[] } {
  const days: DayRows[] = [];
  const skipped: string[] = [];
  for (const y of readdirSync(dir).sort()) {
    const yd = path.join(dir, y);
    for (const f of readdirSync(yd).sort()) {
      if (!f.endsWith(".csv")) continue; // `.csv.none` marks a holiday: no session
      const d = f.slice(0, 10);
      const rows = parseBhavcopy(readFileSync(path.join(yd, f), "utf8"), d);
      if (rows === null) skipped.push(f);
      else days.push({ d, rows });
    }
  }
  days.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  return { days, skipped };
}

export function loadClean(dir: string): { panel: Panel; clean: CleanPanel; skipped: string[] } {
  const { days, skipped } = loadDays(dir);
  const panel = buildPanel(days);
  return { panel, clean: cleanPanel(panel), skipped };
}

function bridgeStats(panel: Panel): {
  isins: number;
  entities: number;
  bridgedEntities: number;
  symbolChanges: number;
} {
  return {
    isins: panel.entities.reduce((a, e) => a + e.isins.length, 0),
    entities: panel.entities.length,
    bridgedEntities: panel.entities.filter((e) => e.isins.length > 1).length,
    symbolChanges: panel.entities.reduce((a, e) => a + Math.max(0, e.symbols.length - 1), 0),
  };
}

const r6 = (x: number | null): number | null => (x === null ? null : Math.round(x * 1e6) / 1e6);

// ---- placebo ----------------------------------------------------------------------------------------------------

export type PlaceboRow = {
  readonly ranking: "random" | "shuffled";
  readonly variant: string;
  readonly blocks: number;
  readonly grossMeanPct: number;
  readonly grossSePct: number | null;
  readonly z: number | null;
  readonly hit: number;
  readonly hitBand: number;
  readonly turnoverMean: number;
  readonly netMeanPct: number;
  readonly netT: number | null;
  readonly icMean: number | null;
  readonly pass: boolean;
};

export function placeboRows(world: World, seed: string): PlaceboRow[] {
  const rows: PlaceboRow[] = [];
  const rankings: [PlaceboRow["ranking"], ScoreFn][] = [
    ["random", randomScore(world, seed)],
    ["shuffled", shuffledScore(world, seed)],
  ];
  for (const [ranking, fn] of rankings) {
    for (const v of VARIANTS) {
      const blocks: BlockResult[] = runVariant(world, fn, v);
      const s = summarise(v.id, blocks);
      const pp = placeboPasses(s);
      rows.push({
        ranking,
        variant: v.id,
        blocks: s.blocks,
        grossMeanPct: r6(s.grossMean * 100)!,
        grossSePct: r6(s.grossSe === null ? null : s.grossSe * 100),
        z: r6(pp.z),
        hit: r6(s.hit)!,
        hitBand: r6(pp.hitBand)!,
        turnoverMean: r6(s.turnoverMean)!,
        netMeanPct: r6(s.netMean * 100)!,
        netT: r6(s.netT),
        icMean: r6(s.icMean),
        pass: pp.pass,
      });
    }
  }
  return rows;
}

// ---- AU rank-only turnover -----------------------------------------------------------------------------------------

export type TurnoverRow = {
  readonly variant: string;
  readonly reviews: number;
  readonly meanTurnover: number;
  readonly meanTurnoverAfterFirst: number;
  readonly meanHeld: number;
};

export function auTurnover(
  sessions: readonly { readonly values: readonly (readonly [string, number])[] }[],
): TurnoverRow[] {
  const ids = new Map<string, number>();
  const reviews: { t: number; scores: Map<number, number> }[] = [];
  for (let i = AU_FIRST_REVIEW; i < sessions.length; i += AU_REVIEW_EVERY) {
    const scores = new Map<number, number>();
    for (const [code, v] of sessions[i]!.values) {
      let id = ids.get(code);
      if (id === undefined) ids.set(code, (id = ids.size));
      scores.set(id, v);
    }
    reviews.push({ t: i, scores });
  }
  return VARIANTS.map((v) => {
    const t = rankTurnover(reviews, v);
    const rest = t.slice(1);
    const m = (xs: readonly number[]): number =>
      xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
    return {
      variant: v.id,
      reviews: t.length,
      meanTurnover: r6(m(t.map((x) => x.turnover)))!,
      meanTurnoverAfterFirst: r6(m(rest.map((x) => x.turnover)))!,
      meanHeld: r6(m(t.map((x) => x.held)))!,
    };
  });
}

// ---- the gated look ---------------------------------------------------------------------------------------------

export type Gate = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Every check that must pass before the single IN look reads any IN price. Pure over the files named. */
export function checkLookGate(i: { root: string; out: string | undefined; flag: boolean }): Gate {
  if (!i.flag) return { ok: false, reason: "refused: --i-am-the-one-look is required" };
  if (existsSync(path.join(i.root, RESULT_REL)))
    return { ok: false, reason: `refused: the one look is spent (${RESULT_REL} exists)` };
  const prereg = path.join(i.root, PREREG_REL);
  const shaFile = path.join(i.root, PREREG_SHA_REL);
  if (!existsSync(prereg)) return { ok: false, reason: `refused: ${PREREG_REL} does not exist` };
  if (!existsSync(shaFile))
    return {
      ok: false,
      reason: `refused: ${PREREG_SHA_REL} does not exist (the prereg is not hashed)`,
    };
  const want = readFileSync(shaFile, "utf8").trim().split(/\s+/)[0] ?? "";
  const text = readFileSync(prereg, "utf8");
  if (textSha(text) !== want && sha256(text) !== want)
    return { ok: false, reason: "refused: the prereg file does not match its sha256" };
  let parsed: { sources?: Record<string, string> };
  try {
    parsed = JSON.parse(text) as { sources?: Record<string, string> };
  } catch {
    return { ok: false, reason: "refused: the prereg is not valid JSON" };
  }
  const sources = parsed.sources ?? {};
  const now = sourceShas(i.root);
  for (const f of SOURCE_FILES) {
    if (sources[f] !== now[f])
      return { ok: false, reason: `refused: ${f} differs from the hashed prereg` };
  }
  if (!i.out)
    return { ok: false, reason: "refused: --out <dir> is required (the look is recorded there)" };
  if (existsSync(path.join(i.out, LOOK_RECORD)))
    return {
      ok: false,
      reason: "refused: the one look is already recorded; a second run is not allowed",
    };
  return { ok: true };
}

async function runLook(
  bhav: string,
  out: string,
  root: string,
  io: Io,
  au: AuRoundTrip | undefined,
): Promise<number> {
  // the record is written BEFORE any value is computed, exclusively: a crash still spends the look
  const record = path.join(out, LOOK_RECORD);
  writeFileSync(record, JSON.stringify({ started: "look", prereg: PREREG_REL }) + "\n", {
    flag: "wx",
  });
  const { aD102Score } = await import("./lookScore");
  const { clean } = loadClean(bhav);
  const world = makeWorld(clean);
  const score = aD102Score(world);
  const summaries = VARIANTS.map((v) => ({ v, blocks: runVariant(world, score, v) })).map(
    ({ v, blocks }) => ({
      blocks,
      s: summarise(v.id, blocks),
    }),
  );
  const verdicts = decide(summaries.map((x) => x.s));
  const reportOnly = summaries.map(({ s, blocks }) => ({
    id: s.id,
    icMean: s.icMean,
    icT: s.icT,
    grossMeanPerBlock: s.grossMean,
    turnoverMean: s.turnoverMean,
    cStar: s.cStar,
    cStarLower90: s.cStarLower90,
    netAtInCost: summarise(s.id, blocks, IN_ROUND_TRIP).netMean,
    netAtAuP6:
      au === undefined
        ? null
        : AU_PARCELS_AUD.map((p) => ({
            parcelAud: p,
            roundTripU1: au(p, "U1"),
            roundTripU2: au(p, "U2"),
            netU1: summarise(s.id, blocks, au(p, "U1")).netMean,
            netU2: summarise(s.id, blocks, au(p, "U2")).netMean,
          })),
  }));
  const result = {
    roundTripCost: ROUND_TRIP_COST,
    summaries: summaries.map((x) => x.s),
    verdicts,
    reportOnly,
  };
  writeFileSync(path.join(out, "D-1912.result.json"), JSON.stringify(result, null, 2) + "\n");
  writeFileSync(
    record,
    JSON.stringify({ done: true, prereg: PREREG_REL, verdicts }, null, 2) + "\n",
  );
  io.log(JSON.stringify(result, null, 2));
  void root;
  return 0;
}

// ---- main -------------------------------------------------------------------------------------------------------

export async function main(
  argv: readonly string[],
  io: Io = { log: (l) => console.log(l) },
  deps: Deps = {},
): Promise<number> {
  const { cmd, opts, flags } = parseArgs(argv);
  const root = path.resolve(opts.get("root") ?? REPO_ROOT);
  const need = (k: string): string => {
    const v = opts.get(k);
    if (!v) throw new Error(`--${k} is required`);
    return v;
  };
  try {
    switch (cmd) {
      case "sources": {
        io.log(JSON.stringify(sourceShas(root), null, 2));
        return 0;
      }
      case "data-report": {
        const out = guardOut(need("out"), root);
        const { panel, clean, skipped } = loadClean(need("bhavcopy"));
        const rep = { ...dataReport(clean, bridgeStats(panel)), skippedFiles: skipped.length };
        writeFileSync(
          path.join(out, "d1912-data-report.json"),
          JSON.stringify(rep, null, 2) + "\n",
        );
        io.log(JSON.stringify(rep, null, 2));
        return 0;
      }
      case "placebo": {
        const out = guardOut(need("out"), root);
        const { clean } = loadClean(need("bhavcopy"));
        const world = makeWorld(clean);
        const primary = placeboRows(world, PLACEBO_PRIMARY_SEED);
        const nSeeds = Number(opts.get("seeds") ?? PLACEBO_EXTRA_SEEDS);
        const extra: { seed: string; rows: PlaceboRow[] }[] = [];
        for (let k = 1; k <= nSeeds; k++)
          extra.push({ seed: `d1912-x${k}`, rows: placeboRows(world, `d1912-x${k}`) });
        const share = (ranking: string, variant: string): number =>
          extra.length === 0
            ? NaN
            : extra.filter(
                (e) => e.rows.find((r) => r.ranking === ranking && r.variant === variant)!.pass,
              ).length / extra.length;
        const res = {
          reviews: world.reviews.length,
          primarySeed: PLACEBO_PRIMARY_SEED,
          primary,
          primaryPass: primary.every((r) => r.pass),
          extraSeeds: nSeeds,
          extraPassShare: VARIANTS.flatMap((v) =>
            (["random", "shuffled"] as const).map((r) => ({
              ranking: r,
              variant: v.id,
              share: share(r, v.id),
            })),
          ),
        };
        writeFileSync(path.join(out, "d1912-placebo.json"), JSON.stringify(res, null, 2) + "\n");
        io.log(JSON.stringify(res, null, 2));
        return res.primaryPass ? 0 : 1;
      }
      case "turnover-au": {
        const out = guardOut(need("out"), root);
        const dir = need("angles");
        const all: { values: readonly (readonly [string, number])[] }[] = [];
        for (let y = Number(opts.get("from") ?? 2000); y <= Number(opts.get("to") ?? 2021); y++) {
          const f = path.join(dir, `angles_${y}.bin.gz`);
          if (!existsSync(f)) continue;
          for (const s of readAngleRaw(readFileSync(f), "A-D1-02")) all.push(s);
        }
        const rows = auTurnover(all);
        const res = { sessions: all.length, note: "rank changes only; no return was read", rows };
        writeFileSync(
          path.join(out, "d1912-au-turnover.json"),
          JSON.stringify(res, null, 2) + "\n",
        );
        io.log(JSON.stringify(res, null, 2));
        return 0;
      }
      case "prereg": {
        const read = (k: string): unknown => JSON.parse(readFileSync(need(k), "utf8"));
        const draft = buildPrereg({
          sources: sourceShas(root),
          placebo: read("placebo"),
          dataReport: read("report"),
          auTurnover: read("turnover"),
        });
        const file = path.join(root, PREREG_REL);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(draft, null, 2) + "\n");
        io.log(`wrote ${PREREG_REL} (a draft: ${PREREG_SHA_REL} is not written)`);
        return 0;
      }
      case "look": {
        const out = opts.get("out") ? guardOut(opts.get("out")!, root) : undefined;
        const gate = checkLookGate({ root, out, flag: flags.has("i-am-the-one-look") });
        if (!gate.ok) {
          io.log(gate.reason);
          return 2;
        }
        return await runLook(need("bhavcopy"), out!, root, io, deps.auRoundTrip);
      }
      default:
        io.log(
          "usage: data-report | placebo | turnover-au | sources | prereg | look (see the header of src/lib/research/in/cli.ts)",
        );
        return 2;
    }
  } catch (e) {
    io.log(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
