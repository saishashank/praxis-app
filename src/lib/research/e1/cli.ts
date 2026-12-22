// D-1923 command line of the E1 dividend-month look (bundled and run by scripts/research/e1/run.mjs). Every command
// needs --history <dir> (the extract, outside the repository).
//
//   count    --history <dir> [--tiers --out <dir>]       names and dates only; --tiers applies the claim's universe
//                                                        (reads prices for tiers and breaks, computes no return)
//   audit    --history <dir> [--out <dir>]               stored ex-dates of seven large names against expected ones
//   placebo  --history <dir> --out <dir>                 random flags and shuffled ex-dates; needs a passed count
//   prereg   --history <dir> --out <dir>                 writes the draft; needs passed count, audit and placebo
//   look     --history <dir> --out <dir> --i-am-the-one-look     the ONE look; needs the pushed hash
//   sources                                              sha256 of the hashed source files
//
// Order before the hash: count --tiers, audit, placebo, prereg; then hash, commit, push; then look.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadWorld } from "../risk/data";
import { gitAt, type Git } from "../risk/gate";
import { WINDOWS } from "../risk/windows";
import { runAudit, type AuditResult } from "./audit";
import { loadE1 } from "./data";
import {
  buildSections,
  countByDates,
  countSections,
  runE1Look,
  runE1Placebo,
  valueSections,
  type CountResult,
  type PlaceboResult,
} from "./engine";
import {
  checkE1Look,
  e1Sources,
  sameStamp,
  stampOf,
  LOOK_REL,
  OUT_AUDIT,
  OUT_COUNT,
  OUT_LOOK,
  OUT_PLACEBO,
  OUT_RESULT,
  PREREG_REL,
} from "./gate";
import type { CostKit } from "./kit";
import { buildPrereg, type Stamp } from "./prereg";

export type Io = { readonly log: (line: string) => void };
export type Deps = {
  readonly kit: CostKit;
  readonly git?: Git;
  /** Tests only: expected dates of a made-up history. */
  readonly expected?: Readonly<Record<string, readonly string[]>>;
};

type Saved<T> = Stamp & { readonly result: T };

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

/** A saved preparation result made from today's sources and data, or null. */
function saved<T>(out: string, file: string, stamp: Stamp): T | null {
  const p = path.join(out, file);
  if (!existsSync(p)) return null;
  const s = JSON.parse(readFileSync(p, "utf8")) as Saved<T>;
  return sameStamp(s, stamp) ? s.result : null;
}

const world = (history: string) => loadWorld(history, WINDOWS.w1.to);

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
  const show = (v: unknown): void => io.log(JSON.stringify(v, null, 2));
  try {
    switch (cmd) {
      case "count": {
        const history = need("history");
        let res: CountResult;
        if (flags.has("tiers")) {
          const out = guardOut(need("out"), root);
          const data = loadE1(history, { prices: false });
          res = countSections(buildSections(world(history), data), data);
          json(path.join(out, OUT_COUNT), { ...stampOf(root, history), result: res });
        } else res = countByDates(loadE1(history, { prices: false }));
        show(res);
        const floor = `${res.qualifying} of ${res.blocks} blocks qualify; floor ${res.floor}`;
        io.log(
          res.tiered
            ? `${floor}: ${res.met ? "MET" : "NOT MET, no look"}`
            : `${floor}: ${res.met ? "not confirmed (upper bound without tiers; run count --tiers)" : "NOT MET, no look"}`,
        );
        return res.met ? 0 : 1;
      }
      case "audit": {
        const history = need("history");
        const res = runAudit(history, deps.expected);
        if (opts.has("out"))
          json(path.join(guardOut(need("out"), root), OUT_AUDIT), {
            ...stampOf(root, history),
            result: res,
          });
        show(res);
        return res.pass ? 0 : 1;
      }
      case "placebo": {
        const history = need("history");
        const out = guardOut(need("out"), root);
        const stamp = stampOf(root, history);
        const count = saved<CountResult>(out, OUT_COUNT, stamp);
        if (!count?.tiered || !count.met)
          return refuse(
            "refused: no passed count check (count --tiers) for these sources and data",
          );
        const data = loadE1(history, { prices: true });
        const res = runE1Placebo(valueSections(buildSections(world(history), data), data), data);
        json(path.join(out, OUT_PLACEBO), { ...stamp, result: res });
        show(res);
        return res.pass ? 0 : 1;
      }
      case "prereg": {
        const history = need("history");
        const out = guardOut(need("out"), root);
        if (existsSync(path.join(root, LOOK_REL)))
          return refuse("refused: the look is spent; the pre-registration is closed");
        const stamp = stampOf(root, history);
        const count = saved<CountResult>(out, OUT_COUNT, stamp);
        const audit = saved<AuditResult>(out, OUT_AUDIT, stamp);
        const placebo = saved<PlaceboResult>(out, OUT_PLACEBO, stamp);
        if (!count?.met || !audit?.pass || !placebo?.pass)
          return refuse(
            "refused: needs a passed count --tiers, audit and placebo for these sources and data",
          );
        const file = path.join(root, PREREG_REL);
        mkdirSync(path.dirname(file), { recursive: true });
        json(file, buildPrereg({ stamp, count, audit, placebo }));
        io.log(`wrote ${PREREG_REL} (a draft: hash, commit and push it before \`look\`)`);
        return 0;
      }
      case "look": {
        const history = need("history");
        const out = opts.get("out") ? guardOut(opts.get("out")!, root) : undefined;
        const gate = checkE1Look({
          root,
          git,
          history,
          out,
          flag: flags.has("i-am-the-one-look"),
        });
        if (!gate.ok) return refuse(gate.reason);
        // recorded before any value is computed, exclusively: a crash still spends the look
        const record = { started: "look", prereg: PREREG_REL, sha256: gate.sha };
        json(path.join(root, LOOK_REL), record, true);
        json(path.join(out!, OUT_LOOK), record, true);
        const data = loadE1(history, { prices: true });
        const res = { preregSha: gate.sha, ...runE1Look(world(history), data, deps.kit) };
        json(path.join(out!, OUT_RESULT), res);
        show(res);
        return 0;
      }
      case "sources":
        show(e1Sources(root));
        return 0;
      default:
        io.log(
          "usage: count | audit | placebo | prereg | look | sources (see src/lib/research/e1/cli.ts)",
        );
        return 2;
    }
  } catch (e) {
    io.log(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
