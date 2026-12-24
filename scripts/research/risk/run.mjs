// ASX risk look runner (offline; no network, no database). Commands and rules: src/lib/research/risk/cli.ts.
//   node --max-old-space-size=8192 scripts/research/risk/run.mjs <command> --history <dir> [--out <dir outside the repo>]
// Exit codes: 0 done, 1 failed, 2 refused or usage.
import { fileURLToPath } from "node:url";
import { loadRisk } from "./engine.mjs";

/** @param {string[]} argv */
export async function run(argv, deps = {}) {
  const { main } = await (deps.load ?? loadRisk)();
  return main(argv, deps.io);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  run(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exitCode = 1;
    },
  );
}
