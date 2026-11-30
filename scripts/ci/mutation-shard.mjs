// D-1865: the weekly mutation run is split into shards (.github/workflows/mutation.yml matrix), because
// one job over the whole mutate list (about 14,000 mutants) reached GitHub's 300-minute job limit and
// was cancelled (runs of 23 and 28 Nov 2026). Each shard mutates a fixed, disjoint part of the files of
// stryker.config.mjs `mutate`; together the shards cover every file exactly once.
//
// Assignment (pure, deterministic): the files are expanded from the globs, sorted by line count (largest
// first, ties by path) and each goes to the shard with the fewest lines so far (ties: lowest shard). The
// line count stands in for the number of mutants. A new file only moves files between shards; a file is
// never dropped.
//   node scripts/ci/mutation-shard.mjs <shard> <count>   prints the shard's files, comma-separated
// Exit 2 on a bad argument or an empty shard.
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import config from "../../stryker.config.mjs";

/** The files of the mutate globs, repo-relative with forward slashes, sorted and unique. */
export function mutateFiles(globs = config.mutate, cwd = process.cwd()) {
  const out = new Set();
  for (const g of globs) for (const f of globSync(g, { cwd })) out.add(f.split("\\").join("/"));
  return [...out].sort();
}

/** Pure: shard index -> files, balanced by weight (largest first, to the lightest shard). */
export function assignShards(files, count) {
  const shards = Array.from({ length: count }, () => ({ weight: 0, files: [] }));
  const order = [...files].sort(
    (a, b) => b.weight - a.weight || a.path.localeCompare(b.path, "en"),
  );
  for (const f of order) {
    let best = 0;
    for (let i = 1; i < count; i += 1) if (shards[i].weight < shards[best].weight) best = i;
    shards[best].weight += f.weight;
    shards[best].files.push(f.path);
  }
  return shards.map((s) => ({ weight: s.weight, files: [...s.files].sort() }));
}

const lines = (p) => readFileSync(p, "utf8").split("\n").length;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const shard = Number(process.argv[2]);
  const count = Number(process.argv[3]);
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    !Number.isInteger(shard) ||
    shard < 0 ||
    shard >= count
  ) {
    console.error("usage: mutation-shard.mjs <shard 0..count-1> <count>");
    process.exit(2);
  }
  const files = mutateFiles().map((path) => ({ path, weight: lines(path) }));
  const mine = assignShards(files, count)[shard];
  if (mine.files.length === 0) {
    console.error(`shard ${shard} of ${count} has no files`);
    process.exit(2);
  }
  process.stdout.write(mine.files.join(","));
}
