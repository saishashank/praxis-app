// D-1912 runner: argument hand-off only (the logic and its tests live in src/lib/research/in and tests/research/in).
import assert from "node:assert/strict";
import test from "node:test";
import { run } from "./d1912/run.mjs";

test("run hands the arguments to the loaded main and returns its exit code", async () => {
  const seen = [];
  const code = await run(["sources", "--root", "x"], {
    load: async () => ({
      main: async (argv, io) => {
        seen.push([argv, io]);
        return 7;
      },
    }),
    io: { log() {} },
  });
  assert.equal(code, 7);
  assert.deepEqual(seen[0][0], ["sources", "--root", "x"]);
});

test("the look is refused by the real entry before any data is read", async () => {
  const lines = [];
  const code = await run(["look", "--bhavcopy", "no-such-dir"], {
    io: { log: (l) => lines.push(l) },
  });
  assert.equal(code, 2);
  assert.match(lines.join("\n"), /refused/);
});
