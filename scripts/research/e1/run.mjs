// E1 dividend-month look runner (offline; no network, no database). Commands and rules: src/lib/research/e1/cli.ts.
//   node --max-old-space-size=8192 scripts/research/e1/run.mjs <command> --history <dir> [--out <dir outside the repo>]
// Exit codes: 0 done, 1 failed or check not met, 2 refused or usage.
import { fileURLToPath } from "node:url";
import { loadE1Look } from "./engine.mjs";

/** @param {string[]} argv */
export async function run(argv, deps = {}) {
  const { main } = await (deps.load ?? loadE1Look)();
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
