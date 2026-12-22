// D-1922: what must hold before a command may read outcomes (the d1912 pattern): the pre-registration exists, its sha256
// matches and is committed and pushed, every hashed source and the data still match; the look also needs a clean tree,
// the flag, a passing W1 placebo run and no record of an earlier look.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Stage1Proof } from "./engine";
import { INDEX_FILE, historyFiles, industryFile } from "./data";
import { SOURCE_FILES, type DataDigest } from "./prereg";

export const PREREG_DIR = "docs/research/prereg";
export const STAGE0_REL = `${PREREG_DIR}/PC-RISK-DEV.json`;
export const STAGE1_REL = `${PREREG_DIR}/PC-RISK.json`;
export const LOOK_REL = `${PREREG_DIR}/PC-RISK.look.json`;
export const RESULT_REL = `${PREREG_DIR}/PC-RISK.result.json`;
export const OUT_LOOK = "PC-RISK.look.json";
export const OUT_RESULT = "PC-RISK.result.json";
export const OUT_DEV = "pc-risk-dev-result.json";
export const OUT_PLACEBO = "pc-risk-placebo.json";

export const shaRel = (rel: string): string => rel.replace(/\.json$/, ".sha256");

export const sha256 = (s: string | Uint8Array): string =>
  createHash("sha256").update(s).digest("hex");
/** Text hash with line endings normalised (a Windows checkout and a Linux one must agree). */
export const textSha = (text: string): string => sha256(text.replace(/\r\n/g, "\n"));

export function sourceShas(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of SOURCE_FILES) out[f] = textSha(readFileSync(path.join(root, f), "utf8"));
  return out;
}

/** One hash over every history file the loader reads (name and content). */
export function dataDigest(history: string): DataDigest {
  const h = createHash("sha256");
  const files = historyFiles(history).map((n) => path.join("yahoo", n));
  files.push(INDEX_FILE);
  const ind = industryFile(history);
  if (ind !== null) files.push(path.relative(history, ind));
  for (const f of files)
    h.update(`${f.split(path.sep).join("/")} ${sha256(readFileSync(path.join(history, f)))}\n`);
  return { sha256: h.digest("hex"), files: files.length };
}

export type Git = (args: readonly string[]) => string;

export const gitAt =
  (root: string): Git =>
  (args) =>
    execFileSync("git", [...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

export type Gate<T = object> =
  ({ readonly ok: true } & T) | { readonly ok: false; readonly reason: string };

const no = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/** A hashed, pushed pre-registration whose sources and data are still the ones it names. */
export function checkHashed(i: {
  root: string;
  rel: string;
  git: Git;
  history: string;
}): Gate<{ sha: string; doc: unknown }> {
  const file = path.join(i.root, i.rel);
  const shaFile = path.join(i.root, shaRel(i.rel));
  if (!existsSync(file)) return no(`refused: ${i.rel} does not exist`);
  if (!existsSync(shaFile))
    return no(`refused: ${shaRel(i.rel)} does not exist (the pre-registration is not hashed)`);
  const want = readFileSync(shaFile, "utf8").trim().split(/\s+/)[0] ?? "";
  const text = readFileSync(file, "utf8");
  if (textSha(text) !== want) return no(`refused: ${i.rel} does not match its sha256`);
  let doc: { sources?: Record<string, string>; data?: DataDigest };
  try {
    doc = JSON.parse(text) as typeof doc;
  } catch {
    return no(`refused: ${i.rel} is not valid JSON`);
  }
  try {
    const both = [i.rel, shaRel(i.rel)];
    if (i.git(["status", "--porcelain", "--", ...both]) !== "")
      return no(`refused: ${i.rel} or its hash is not committed`);
    const commit = i.git(["log", "-1", "--format=%H", "--", shaRel(i.rel)]);
    if (commit === "" || i.git(["branch", "-r", "--contains", commit]) === "")
      return no(`refused: the hash of ${i.rel} is not pushed`);
  } catch (e) {
    return no(
      `refused: git could not confirm the push (${e instanceof Error ? e.message : String(e)})`,
    );
  }
  const now = sourceShas(i.root);
  const changed = SOURCE_FILES.find((f) => doc.sources?.[f] !== now[f]);
  if (changed !== undefined)
    return no(`refused: ${changed} differs from the hashed pre-registration`);
  if (doc.data?.sha256 !== dataDigest(i.history).sha256)
    return no("refused: the history data differs from the hashed pre-registration");
  return { ok: true, sha: want, doc };
}

export const stage1Proof = (sha: string): Stage1Proof => ({ kind: "stage1-proof", sha });

/** Everything the one look needs, before it reads any price. */
export function checkLookGate(i: {
  root: string;
  git: Git;
  history: string;
  out: string | undefined;
  flag: boolean;
}): Gate<{ sha: string; doc: unknown; voided: readonly string[] }> {
  if (!i.flag) return no("refused: --i-am-the-one-look is required");
  for (const rel of [LOOK_REL, RESULT_REL])
    if (existsSync(path.join(i.root, rel)))
      return no(`refused: the one look is spent (${rel} exists)`);
  if (!i.out) return no("refused: --out <dir> is required (the look is recorded there)");
  for (const f of [OUT_LOOK, OUT_RESULT])
    if (existsSync(path.join(i.out, f)))
      return no("refused: the one look is already recorded; a second run is not allowed");
  const hashed = checkHashed({ root: i.root, rel: STAGE1_REL, git: i.git, history: i.history });
  if (!hashed.ok) return hashed;
  try {
    if (i.git(["status", "--porcelain"]) !== "")
      return no("refused: the working tree is not clean");
  } catch (e) {
    return no(`refused: git status failed (${e instanceof Error ? e.message : String(e)})`);
  }
  const placebo = path.join(i.out, OUT_PLACEBO);
  if (!existsSync(placebo)) return no("refused: the W1 placebo run is not in --out");
  const p = JSON.parse(readFileSync(placebo, "utf8")) as {
    pass?: boolean;
    stage1Sha?: string;
    voided?: string[];
  };
  if (p.pass !== true || !Array.isArray(p.voided) || p.stage1Sha !== hashed.sha)
    return no("refused: the W1 placebo run did not pass under this pre-registration");
  return { ...hashed, voided: p.voided };
}
