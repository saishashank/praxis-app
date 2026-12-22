// D-1923: what must hold before E1 may read the real flag's outcome (the pattern of the risk look and D-1912): the
// pre-registration is hashed, committed and pushed, its sources and data are unchanged, the tree is clean, the flag is
// given and no look or result record exists.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { dataDigest, shaRel, textSha, type Git } from "../risk/gate";
import { E1_SOURCE_FILES, type E1Prereg, type Stamp } from "./prereg";

export const PREREG_REL = "docs/research/prereg/PC-E1.json";
export const LOOK_REL = "docs/research/prereg/PC-E1.look.json";
export const RESULT_REL = "docs/research/prereg/PC-E1.result.json";
export const OUT_COUNT = "PC-E1.count.json";
export const OUT_AUDIT = "PC-E1.audit.json";
export const OUT_PLACEBO = "PC-E1.placebo.json";
export const OUT_LOOK = "PC-E1.look.json";
export const OUT_RESULT = "PC-E1.result.json";

export function e1Sources(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of E1_SOURCE_FILES) out[f] = textSha(readFileSync(path.join(root, f), "utf8"));
  return out;
}

export const stampOf = (root: string, history: string): Stamp => ({
  data: dataDigest(history),
  sources: e1Sources(root),
});

export const sameStamp = (a: Stamp | undefined, b: Stamp): boolean =>
  a?.data?.sha256 === b.data.sha256 &&
  E1_SOURCE_FILES.every((f) => a.sources?.[f] === b.sources[f]);

export type E1Gate =
  | { readonly ok: true; readonly sha: string; readonly doc: E1Prereg }
  | { readonly ok: false; readonly reason: string };

const no = (reason: string): E1Gate => ({ ok: false, reason });
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function checkE1Look(i: {
  root: string;
  git: Git;
  history: string;
  out: string | undefined;
  flag: boolean;
}): E1Gate {
  if (!i.flag) return no("refused: --i-am-the-one-look is required");
  for (const rel of [LOOK_REL, RESULT_REL])
    if (existsSync(path.join(i.root, rel)))
      return no(`refused: the one look is spent (${rel} exists)`);
  if (!i.out) return no("refused: --out <dir> is required (the look is recorded there)");
  for (const f of [OUT_LOOK, OUT_RESULT])
    if (existsSync(path.join(i.out, f)))
      return no("refused: the one look is already recorded; a second run is not allowed");
  const file = path.join(i.root, PREREG_REL);
  const shaFile = path.join(i.root, shaRel(PREREG_REL));
  if (!existsSync(file)) return no(`refused: ${PREREG_REL} does not exist`);
  if (!existsSync(shaFile)) return no(`refused: ${shaRel(PREREG_REL)} does not exist (not hashed)`);
  const want = readFileSync(shaFile, "utf8").trim().split(/\s+/)[0] ?? "";
  const text = readFileSync(file, "utf8");
  if (textSha(text) !== want) return no(`refused: ${PREREG_REL} does not match its sha256`);
  let doc: E1Prereg;
  try {
    doc = JSON.parse(text) as E1Prereg;
  } catch {
    return no(`refused: ${PREREG_REL} is not valid JSON`);
  }
  try {
    const both = [PREREG_REL, shaRel(PREREG_REL)];
    if (i.git(["status", "--porcelain", "--", ...both]) !== "")
      return no(`refused: ${PREREG_REL} or its hash is not committed`);
    const commit = i.git(["log", "-1", "--format=%H", "--", shaRel(PREREG_REL)]);
    if (commit === "" || i.git(["branch", "-r", "--contains", commit]) === "")
      return no(`refused: the hash of ${PREREG_REL} is not pushed`);
    if (i.git(["status", "--porcelain"]) !== "")
      return no("refused: the working tree is not clean");
  } catch (e) {
    return no(`refused: git could not confirm the state (${why(e)})`);
  }
  if (!sameStamp(doc, stampOf(i.root, i.history)))
    return no("refused: a source file or the history data differs from the pre-registration");
  if (!(doc.count?.tiered && doc.count.met && doc.audit?.pass && doc.placebo?.pass))
    return no("refused: the pre-registration holds no passed count, audit and placebo");
  return { ok: true, sha: want, doc };
}
