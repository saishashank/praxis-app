// D-1865: scripts/ci/mutation-shard.mjs splits the mutate files into disjoint, balanced shards.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assignShards, mutateFiles } from "./mutation-shard.mjs";

const COUNT = 8; // the matrix size in .github/workflows/mutation.yml

test("every mutate file is in exactly one shard, and no shard is empty", () => {
  const files = mutateFiles();
  assert.ok(files.length > COUNT);
  const shards = assignShards(
    files.map((path) => ({ path, weight: readFileSync(path, "utf8").split("\n").length })),
    COUNT,
  );
  const all = shards.flatMap((s) => s.files);
  assert.deepEqual([...all].sort(), files);
  assert.equal(new Set(all).size, all.length);
  for (const s of shards) assert.ok(s.files.length > 0);
  const w = shards.map((s) => s.weight);
  assert.ok(Math.max(...w) <= 1.25 * Math.min(...w), `unbalanced: ${w.join(", ")}`);
});

test("assignment is deterministic: largest first to the lightest shard, ties by path and lowest shard", () => {
  const files = [
    { path: "c.ts", weight: 5 },
    { path: "a.ts", weight: 10 },
    { path: "b.ts", weight: 5 },
    { path: "d.ts", weight: 1 },
  ];
  const r = assignShards(files, 2);
  assert.deepEqual(r, [
    { weight: 11, files: ["a.ts", "d.ts"] },
    { weight: 10, files: ["b.ts", "c.ts"] },
  ]);
  assert.deepEqual(assignShards([...files].reverse(), 2), r);
});

test("the workflow's shard count matches the test", () => {
  const wf = readFileSync(".github/workflows/mutation.yml", "utf8");
  assert.match(wf, new RegExp(`SHARD_COUNT: "${COUNT}"`));
});
