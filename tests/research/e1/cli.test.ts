// @vitest-environment node
// D-1923: the E1 commands end to end on made-up history folders, and every refusal of the gates. A fake git stands in
// for the push; no real data and no real repository file is touched.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadWorld } from "@/lib/research/risk/data";
import { shaRel, textSha, type Git } from "@/lib/research/risk/gate";
import { AUDIT_EXPECTED, runAudit } from "@/lib/research/e1/audit";
import { main, type Deps } from "@/lib/research/e1/cli";
import { loadE1 } from "@/lib/research/e1/data";
import * as E from "@/lib/research/e1/engine";
import {
  checkE1Look,
  LOOK_REL,
  OUT_LOOK,
  OUT_PLACEBO,
  OUT_RESULT,
  PREREG_REL,
  RESULT_REL,
} from "@/lib/research/e1/gate";
import { E1_SOURCE_FILES } from "@/lib/research/e1/prereg";
import { appKit, main as scriptMain } from "../../../scripts/research/e1/appKit";
// @ts-expect-error plain .mjs runner
import { run } from "../../../scripts/research/e1/run.mjs";
import { exDatesOf, writeE1History } from "./synth";

const REPO = path.resolve(import.meta.dirname, "../../..");
const pushed: Git = (a) => (a[0] === "log" ? "abc" : a[0] === "branch" ? "origin/x" : "");
const expected = { S001: exDatesOf(1).slice(2, 5).sort() };
const deps: Deps = { kit: appKit, git: pushed, expected };

const made: string[] = [];
const temp = (prefix: string): string => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
};
const history = (premium: number, codes = 240): string => {
  const d = writeE1History({ premium, codes });
  made.push(d);
  return d;
};
const repo = (): string => {
  const root = temp("e1-root-");
  for (const f of E1_SOURCE_FILES) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    cpSync(path.join(REPO, f), path.join(root, f));
  }
  return root;
};

const lines: string[] = [];
const io = { log: (l: string) => void lines.push(l) };
const runner =
  (h: string, root: string, out: string) =>
  (cmd: string, ...extra: string[]) => {
    lines.length = 0;
    return main([cmd, "--history", h, "--root", root, "--out", out, ...extra], deps, io);
  };
const hash = (root: string): void =>
  writeFileSync(
    path.join(root, shaRel(PREREG_REL)),
    textSha(readFileSync(path.join(root, PREREG_REL), "utf8")) + "\n",
  );
const read = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;

let planted = "";
let zero = "";
beforeAll(() => {
  planted = history(0.0045);
  zero = history(0);
}, 120_000);
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

async function prepare(cli: ReturnType<typeof runner>): Promise<void> {
  expect(await cli("count", "--tiers"), lines.join("\n").slice(-900)).toBe(0);
  expect(await cli("audit"), lines.join("\n").slice(-900)).toBe(0);
  expect(await cli("placebo"), lines.join("\n").slice(-900)).toBe(0);
  expect(await cli("prereg"), lines.join("\n").slice(-900)).toBe(0);
}

describe("the whole sequence on made-up data", { timeout: 600_000 }, () => {
  it("count by dates and names only is an upper bound and prints no price figure", async () => {
    const cli = runner(planted, repo(), temp("e1-o-"));
    expect(await cli("count")).toBe(0);
    const c = JSON.parse(lines[0]!) as E.CountResult;
    expect([c.tiered, c.blocks, c.met]).toEqual([false, 54, true]);
    expect(lines[0]).not.toMatch(/ret|mean|price|adv/i);
    expect(lines[1]).toContain("not confirmed");
    const tiered = E.countSections(
      E.buildSections(loadWorld(planted, "2026-05-19"), loadE1(planted, { prices: false })),
      loadE1(planted, { prices: false }),
    );
    tiered.rows.forEach((r, i) =>
      expect(r.flagged + r.unflagged).toBeLessThanOrEqual(
        c.rows[i]!.flagged + c.rows[i]!.unflagged,
      ),
    );
  });

  it("refuses under 24 qualifying blocks: placebo and prereg stay shut", async () => {
    const small = history(0, 30);
    const cli = runner(small, repo(), temp("e1-o-"));
    expect(await cli("count")).toBe(1);
    expect(await cli("count", "--tiers")).toBe(1);
    expect(lines.at(-1)).toContain("NOT MET, no look");
    expect(await cli("placebo")).toBe(2);
    expect(await cli("prereg")).toBe(2);
  });

  it("a planted 45 bp premium passes the one look; the placebo stores no real statistic", async () => {
    const [root, out] = [repo(), temp("e1-o-")];
    const cli = runner(planted, root, out);
    expect(await cli("placebo")).toBe(2); // no count yet
    await prepare(cli);
    const p = read<{ result: E.PlaceboResult }>(path.join(out, OUT_PLACEBO)).result;
    expect(Object.keys(p).sort()).toEqual(["pass", "planted", "random", "shuffled"]);
    expect(await cli("look", "--i-am-the-one-look")).toBe(2); // not hashed
    expect(lines[0]).toContain("not hashed");
    hash(root);
    expect(await cli("look")).toBe(2); // no flag
    expect(await cli("look", "--i-am-the-one-look")).toBe(0);
    const r = read<E.E1Look>(path.join(out, OUT_RESULT));
    expect([r.verdict, r.netUpgrade]).toEqual(["PASS", true]);
    // cost is charged on both groups, so the net difference stays near the gross one
    expect(Math.abs(r.net.overall.mean - r.gross.overall.mean)).toBeLessThan(0.001);
    expect(r.feeOnly.overall.mean).toBeCloseTo(r.gross.overall.mean, 3);
    expect(r.committedFlag.overall.blocks).toBeGreaterThan(0);
    expect(existsSync(path.join(root, LOOK_REL))).toBe(true);
    expect(await cli("look", "--i-am-the-one-look")).toBe(2);
    expect(lines[0]).toContain("spent");
    expect(await cli("prereg")).toBe(2);
  });

  it("a zero edge does not pass", async () => {
    const [root, out] = [repo(), temp("e1-o-")];
    const cli = runner(zero, root, out);
    await prepare(cli);
    hash(root);
    expect(await cli("look", "--i-am-the-one-look")).toBe(0);
    expect(read<E.E1Look>(path.join(out, OUT_RESULT)).verdict).toBe("FAIL");
  });

  it("a crash after the look record blocks a second look", async () => {
    const [root, out] = [repo(), temp("e1-o-")];
    const cli = runner(planted, root, out);
    await prepare(cli);
    hash(root);
    const boom: Deps = {
      ...deps,
      kit: {
        ...appKit,
        roundTripPpm: () => {
          throw new Error("boom");
        },
      },
    };
    const args = ["look", "--history", planted, "--root", root, "--out", out];
    expect(await main([...args, "--i-am-the-one-look"], boom, io)).toBe(1);
    expect(existsSync(path.join(out, OUT_LOOK))).toBe(true);
    expect(existsSync(path.join(out, OUT_RESULT))).toBe(false);
    expect(await cli("look", "--i-am-the-one-look")).toBe(2);
    rmSync(path.join(root, LOOK_REL));
    expect(await cli("look", "--i-am-the-one-look")).toBe(2); // the record in --out still stands
    expect(lines[0]).toContain("already recorded");
  });
});

describe("the gate refuses", { timeout: 600_000 }, () => {
  it("in each case", async () => {
    const h = history(0.0045);
    const [root, out] = [repo(), temp("e1-o-")];
    const cli = runner(h, root, out);
    await prepare(cli);
    hash(root);
    const check = (o: Partial<Parameters<typeof checkE1Look>[0]> = {}) => {
      const g = checkE1Look({ root, git: pushed, history: h, out, flag: true, ...o });
      return g.ok ? "ok" : g.reason;
    };
    expect(check()).toBe("ok");
    expect(check({ flag: false })).toContain("--i-am-the-one-look");
    expect(check({ out: undefined })).toContain("--out");
    const git =
      (f: (a: readonly string[]) => string | null): Git =>
      (a) =>
        f(a) ?? pushed(a);
    expect(check({ git: git((a) => (a[0] === "branch" ? "" : null)) })).toContain("not pushed");
    expect(
      check({ git: git((a) => (a[0] === "status" && a.length > 2 ? "M x" : null)) }),
    ).toContain("not committed");
    expect(
      check({ git: git((a) => (a[0] === "status" && a.length === 2 ? "?? x" : null)) }),
    ).toContain("not clean");
    expect(
      check({
        git: () => {
          throw new Error("no git");
        },
      }),
    ).toContain("could not confirm");

    const prereg = path.join(root, PREREG_REL);
    const text = readFileSync(prereg, "utf8");
    writeFileSync(prereg, text.replace("D-1923", "D-1924"));
    expect(check()).toContain("does not match");
    writeFileSync(prereg, "{");
    hash(root);
    expect(check()).toContain("not valid JSON");
    writeFileSync(prereg, text.replace('"met": true', '"met": false'));
    hash(root);
    expect(check()).toContain("no passed count");
    writeFileSync(prereg, text);
    hash(root);
    const source = path.join(root, E1_SOURCE_FILES[0]);
    const was = readFileSync(source, "utf8");
    writeFileSync(source, `${was}\n// changed`);
    expect(check()).toContain("differs");
    writeFileSync(source, was);
    const bar = path.join(h, "yahoo", "S001.json");
    const bars = readFileSync(bar, "utf8");
    writeFileSync(bar, `${bars} `);
    expect(check()).toContain("differs");
    writeFileSync(bar, bars);
    writeFileSync(path.join(root, RESULT_REL), "{}");
    expect(check()).toContain("spent");
    rmSync(prereg);
    rmSync(path.join(root, RESULT_REL));
    expect(check()).toContain("does not exist");
  });
});

describe("audit and runner", { timeout: 600_000 }, () => {
  it("reports each expected date, the nearest stored one and a missing file", () => {
    const bad = runAudit(planted, { S001: ["2023-02-05"], NOPE: ["2023-01-01"] });
    expect(bad.pass).toBe(false);
    expect(bad.rows).toEqual([
      { code: "S001", expected: "2023-02-05", found: false, nearest: "2023-02-08" },
      { code: "NOPE", expected: "2023-01-01", found: false, nearest: null },
    ]);
    expect(Object.keys(AUDIT_EXPECTED)).toEqual(["CBA", "WBC", "NAB", "TLS", "WES", "BHP", "RIO"]);
  });

  it("usage, missing options and errors", async () => {
    expect(await scriptMain(["nothing"], io)).toBe(2);
    expect(await main(["count"], deps, io)).toBe(1);
    expect(await main(["sources", "--root", REPO], deps, io)).toBe(0);
    expect(
      await run(["x"], { load: () => Promise.resolve({ main: () => Promise.resolve(7) }) }),
    ).toBe(7);
  });
});
