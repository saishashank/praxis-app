// @vitest-environment node
// D-1922: the commands end to end on a made-up history folder, and every refusal of the gates. A fake git stands in for
// the push; no real data and no real repository file is touched.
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
import { main } from "@/lib/research/risk/cli";
import {
  checkHashed,
  checkLookGate,
  dataDigest,
  gitAt,
  shaRel,
  sourceShas,
  textSha,
  LOOK_REL,
  OUT_LOOK,
  OUT_PLACEBO,
  OUT_RESULT,
  STAGE0_REL,
  STAGE1_REL,
  type Git,
} from "@/lib/research/risk/gate";
import { buildStage1, SOURCE_FILES, type DevResult, type Stage0 } from "@/lib/research/risk/prereg";
import { appKit, main as scriptMain } from "../../../scripts/research/risk/appKit";
// @ts-expect-error plain .mjs runner
import { run } from "../../../scripts/research/risk/run.mjs";
import { codeList, weekdays, writeHistory } from "./synth";

const REPO = path.resolve(import.meta.dirname, "../../..");
const pushed: Git = (a) => (a[0] === "log" ? "abc" : a[0] === "branch" ? "origin/x" : "");
const dates = weekdays("2016-07-01", "2026-07-31");
const codes = codeList(120).map((c, i) => (i % 10 === 0 ? { ...c, volume: 30_000 } : c));

let history = "";
let root = "";
let out = "";
const lines: string[] = [];
const io = { log: (l: string) => void lines.push(l) };
const deps = { kit: appKit, git: pushed, minBlocks: 30 };
const cli = (cmd: string, ...extra: string[]) =>
  main([cmd, "--history", history, "--root", root, "--out", out, ...extra], deps, io);
const hash = (rel: string): void =>
  writeFileSync(
    path.join(root, shaRel(rel)),
    textSha(readFileSync(path.join(root, rel), "utf8")) + "\n",
  );
const read = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;

beforeAll(() => {
  history = writeHistory(dates, codes);
  root = mkdtempSync(path.join(os.tmpdir(), "pc-root-"));
  for (const f of SOURCE_FILES) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    cpSync(path.join(REPO, f), path.join(root, f));
  }
  out = mkdtempSync(path.join(os.tmpdir(), "pc-out-"));
}, 120_000);
afterAll(() => {
  for (const d of [history, root, out]) rmSync(d, { recursive: true, force: true });
});

describe("the whole sequence on made-up data", { timeout: 600_000 }, () => {
  it("coverage prints counts only", async () => {
    lines.length = 0;
    expect(await cli("coverage")).toBe(0);
    const c = JSON.parse(lines[0]!);
    expect([c.codes, c.last, c.w1.blocks]).toEqual([120, "2026-05-19", 57]);
    expect(lines[0]).not.toMatch(/mean|statistic|return|vol/i);
  });

  it("refuses before anything is hashed", async () => {
    expect(await cli("dev")).toBe(2);
    expect(await cli("prereg")).toBe(2);
    expect(await cli("placebo")).toBe(2);
    expect(await cli("look")).toBe(2);
    expect(await cli("look", "--i-am-the-one-look")).toBe(2);
    expect(existsSync(path.join(root, LOOK_REL))).toBe(false);
  });

  it("Stage 0, then the W0 fit, then Stage 1", async () => {
    expect(await cli("dev-prereg")).toBe(0);
    expect(existsSync(path.join(root, shaRel(STAGE0_REL)))).toBe(false);
    expect(await cli("dev")).toBe(2);
    hash(STAGE0_REL);
    expect(await cli("dev")).toBe(0);
    const dev = read<DevResult>(path.join(out, "pc-risk-dev-result.json"));
    expect(dev.m1.verdict).toBe("PASS");
    expect(dev.placebo!.pass).toBe(true);
    expect(await cli("prereg", "--cut", "L-exit")).toBe(0);
    const s1 = read<{ tierB: string[]; familySizes: { tierB: number } }>(
      path.join(root, STAGE1_REL),
    );
    expect([s1.tierB.includes("L-exit"), s1.familySizes.tierB]).toEqual([false, 5]);
  });

  it("W1 placebos, then one look and never a second", async () => {
    hash(STAGE1_REL);
    // the look needs the placebo run first
    expect(await cli("look", "--i-am-the-one-look")).toBe(2);
    expect(lines.at(-1)).toMatch(/placebo/);
    const code = await cli("placebo");
    const placebo = read<{ pass: boolean; rows: unknown[] }>(path.join(out, OUT_PLACEBO));
    expect(code).toBe(placebo.pass ? 0 : 1);
    // the look itself is exercised with a passing record whatever the small synthetic universe gave
    writeFileSync(path.join(out, OUT_PLACEBO), JSON.stringify({ ...placebo, pass: true }));
    expect(await cli("look")).toBe(2);
    expect(await cli("look", "--i-am-the-one-look")).toBe(0);
    const res = read<{ m1: { verdict: string }; tierA: { id: string }[]; tierB: { id: string }[] }>(
      path.join(out, OUT_RESULT),
    );
    expect(res.m1.verdict).toBe("PASS");
    expect(res.tierA.map((t) => t.id)).toEqual(["T2", "P1b", "S-move", "L-fit"]);
    expect(res.tierB.map((t) => t.id)).toEqual([
      "V-long",
      "V-range",
      "R-regime",
      "K-pairs",
      "V-state",
    ]);
    expect(await cli("look", "--i-am-the-one-look")).toBe(2);
    expect(lines.at(-1)).toMatch(/spent/);
    rmSync(path.join(root, LOOK_REL));
    expect(await cli("look", "--i-am-the-one-look")).toBe(2);
    expect(lines.at(-1)).toMatch(/already recorded/);
    rmSync(path.join(out, OUT_LOOK));
    rmSync(path.join(out, OUT_RESULT));
  });

  it("the gate names what is wrong", () => {
    const i = { root, history, git: pushed, rel: STAGE1_REL };
    expect(checkHashed(i).ok).toBe(true);
    const why = (o: Partial<typeof i>): string => {
      const g = checkHashed({ ...i, ...o });
      return g.ok ? "ok" : g.reason;
    };
    expect(why({ git: (a) => (a[0] === "status" ? " M x" : pushed(a)) })).toMatch(/not committed/);
    expect(why({ git: (a) => (a[0] === "branch" ? "" : pushed(a)) })).toMatch(/not pushed/);
    expect(why({ git: (a) => (a[0] === "log" ? "" : pushed(a)) })).toMatch(/not pushed/);
    expect(
      why({
        git: () => {
          throw new Error("boom");
        },
      }),
    ).toMatch(/boom/);
    const look = (git: Git) => checkLookGate({ root, history, git, out, flag: true });
    const dirty = look((a) => (a.join(" ") === "status --porcelain" ? "?? junk" : pushed(a)));
    expect(dirty.ok ? "" : dirty.reason).toMatch(/not clean/);
    const broken = look((a) => {
      if (a.join(" ") === "status --porcelain") throw new Error("no git");
      return pushed(a);
    });
    expect(broken.ok ? "" : broken.reason).toMatch(/no git/);
    expect(checkLookGate({ root, history, git: pushed, out: undefined, flag: true }).ok).toBe(
      false,
    );

    const source = path.join(root, "src/lib/picks/shortlist.ts");
    const text = readFileSync(source, "utf8");
    writeFileSync(source, `${text}// changed\n`);
    expect(why({})).toMatch(/shortlist\.ts differs/);
    writeFileSync(source, text);
    const data = path.join(history, "yahoo", "S001.json");
    const bars = readFileSync(data, "utf8");
    writeFileSync(data, `${bars} `);
    expect(why({})).toMatch(/history data differs/);
    writeFileSync(data, bars);
    const doc = path.join(root, STAGE1_REL);
    const s1 = readFileSync(doc, "utf8");
    writeFileSync(doc, `${s1} `);
    expect(why({})).toMatch(/does not match/);
    writeFileSync(doc, "{");
    hash(STAGE1_REL);
    expect(why({})).toMatch(/not valid JSON/);
    writeFileSync(doc, s1);
    hash(STAGE1_REL);
  });

  it("refuses a dev result from another Stage 0, a failed W0 leg, failed placebos and unknown cuts", async () => {
    const stage0 = read<Stage0>(path.join(root, STAGE0_REL));
    const dev = read<DevResult>(path.join(out, "pc-risk-dev-result.json"));
    const build =
      (d: DevResult, cut: string[] = []) =>
      () =>
        buildStage1({ stage0, dev: d, cut, sources: {} });
    expect(build({ ...dev, m1: { ...dev.m1, verdict: "FAIL" } })).toThrow(/M1/);
    expect(build({ ...dev, fit: null })).toThrow(/M1/);
    expect(build({ ...dev, placebo: null })).toThrow(/placebo/);
    expect(build(dev, ["T2"])).toThrow(/cannot cut/);
    writeFileSync(
      path.join(out, "pc-risk-dev-result.json"),
      JSON.stringify({ ...dev, stage0Sha: "other" }),
    );
    expect(await cli("prereg")).toBe(2);
  });

  it("a failed M1 on W1 stops the look before the tiers", async () => {
    // the same folder with every share equally volatile after 2021: nothing for the estimate to rank
    const flat = writeHistory(
      dates,
      codes.map((c) => ({ ...c, vol: 0.02 })),
    );
    const root2 = mkdtempSync(path.join(os.tmpdir(), "pc-root2-"));
    const out2 = mkdtempSync(path.join(os.tmpdir(), "pc-out2-"));
    cpSync(root, root2, { recursive: true });
    const s1 = JSON.parse(readFileSync(path.join(root2, STAGE1_REL), "utf8"));
    s1.data = dataDigest(flat);
    s1.sources = sourceShas(root2);
    writeFileSync(path.join(root2, STAGE1_REL), JSON.stringify(s1));
    writeFileSync(
      path.join(root2, shaRel(STAGE1_REL)),
      textSha(readFileSync(path.join(root2, STAGE1_REL), "utf8")),
    );
    const sha = readFileSync(path.join(root2, shaRel(STAGE1_REL)), "utf8");
    writeFileSync(
      path.join(out2, OUT_PLACEBO),
      JSON.stringify({ pass: true, voided: [], stage1Sha: sha }),
    );
    expect(
      await main(
        ["look", "--history", flat, "--root", root2, "--out", out2, "--i-am-the-one-look"],
        deps,
        io,
      ),
    ).toBe(0);
    const res = read<{ stopped?: string; tierA?: unknown }>(path.join(out2, OUT_RESULT));
    expect(res.stopped).toMatch(/M1/);
    expect(res.tierA).toBeUndefined();
    for (const d of [flat, root2, out2]) rmSync(d, { recursive: true, force: true });
  });
});

describe("usage and errors", () => {
  it("usage, sources, errors and the runner", async () => {
    expect(await main(["nonsense"], deps, io)).toBe(2);
    expect(await main(["sources", "--root", REPO], deps, io)).toBe(0);
    expect(await main(["coverage"], deps, io)).toBe(1);
    expect(
      await main(
        ["dev", "--history", history, "--out", path.join(REPO, "x"), "--root", REPO],
        deps,
        io,
      ),
    ).toBe(1);
    expect(lines.at(-1)).toMatch(/outside the repository/);
    expect(await scriptMain(["nonsense"], io)).toBe(2);
    expect(await run(["nonsense"], { load: async () => ({ main: scriptMain }), io })).toBe(2);
    expect(() => gitAt(REPO)(["rev-parse", "HEAD"])).not.toThrow();
    // with no --root and no git given, the current folder and the real git are used
    expect(await main(["dev", "--history", history, "--out", out], { kit: appKit }, io)).toBe(2);
  });
});
