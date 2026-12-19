// D-1912 Stage 0 runner (offline; no network, no database). Usage and rules: src/lib/research/in/cli.ts.
//   node scripts/research/d1912/run.mjs data-report --bhavcopy <dir> --out <dir outside the repo>
//   node scripts/research/d1912/run.mjs placebo     --bhavcopy <dir> --out <dir> [--seeds N]
//   node scripts/research/d1912/run.mjs turnover-au --angles <dir> --out <dir>
//   node scripts/research/d1912/run.mjs sources | prereg --placebo f --report f --turnover f
//   node scripts/research/d1912/run.mjs look ... --i-am-the-one-look      (refused until the prereg is hashed)
// Exit codes: 0 done, 1 failed (a failed placebo is 1), 2 refused or usage.
import { fileURLToPath } from "node:url";
import { loadAuCost, loadD1912 } from "./engine.mjs";

/** @param {string[]} argv */
export async function run(argv, deps = {}) {
  const { main } = await (deps.load ?? loadD1912)();
  // the report-only AU cost lines are needed only by the look, so the second bundle is built only then
  const auRoundTrip =
    argv[0] === "look" && deps.loadAu !== null
      ? (await (deps.loadAu ?? loadAuCost)()).auP6RoundTrip
      : undefined;
  return main(argv, deps.io, { auRoundTrip });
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
