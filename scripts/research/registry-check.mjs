// Checks the committed offline ledger (M23 A2; D-1606, D-1609): `node scripts/research/registry-check.mjs --check`
// (npm `test:research-registry`, one step of the CI `app` job). Fails on a gap or repeat in `seq`, a repeated lineage-market
// look, a frozen file that is missing, a sha that does not match its frozen file (which is also a frozen file changed after
// its entry), when the test budget or evidence file is wrong (D-1913), and, with `--against <earlier ledger file>`, any earlier entry that was changed or removed (append-only).
// Options: `--root <dir>` reads the ledger and the frozen files from another folder (a test), `--ledger <relative path>`.
// Pure reads of committed files; no network, no secrets.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEngine } from "../arena/engine.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function parseArgs(argv) {
  const out = { check: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--check") out.check = true;
    else if (a === "--root" || a === "--ledger" || a === "--against") {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      out[a.slice(2)] = v;
      i += 1;
    } else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

const SHA_RE = /^[0-9a-f]{64}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}/;
const CLAIMS = ["volatility", "range", "liquidity", "regime_risk", "correlation", "move"];
const VERDICT_WORDS = ["PASS", "FAIL", "HARM", "INCONCLUSIVE"];
const EPS = 1e-9; // decimal shares are added in floating point

const isWord = (v) => typeof v === "string" && v !== "";
const isDay = (v) => typeof v === "string" && DAY_RE.test(v);
const isSha = (v) => typeof v === "string" && SHA_RE.test(v);

/** Problems of the test budget file: shares that add to more than a ledger's total, or a Proven entry without a share. */
export function alphaLedgerProblems(v) {
  const out = [];
  if (v?.format !== 1 || !v.ledgers?.risk || !v.ledgers?.profit || !Array.isArray(v.proven))
    return ["the test budget file has the wrong shape"];
  const profitIds = new Set();
  for (const [name, l] of Object.entries(v.ledgers)) {
    const ids = new Set();
    let sum = 0;
    for (const s of Array.isArray(l.shares) ? l.shares : []) {
      if (!isWord(s.id) || !(s.alpha > 0))
        out.push(`test budget ${name}: a share without id or size`);
      if (ids.has(s.id)) out.push(`test budget ${name}: ${s.id} appears twice`);
      ids.add(s.id);
      sum += Number(s.alpha) || 0;
      if (name === "profit" && s.id !== "reserve") profitIds.add(s.id);
    }
    if (!(l.total > 0) || sum > l.total + EPS)
      out.push(`test budget ${name}: the shares add to ${sum}, more than the total ${l.total}`);
  }
  for (const p of v.proven) {
    if (!profitIds.has(p?.id))
      out.push(`a Proven entry (${p?.id}) has no share of the profit budget`);
    if (!isWord(p?.scope) || !isSha(p?.preregSha256) || !isDay(p?.provenOn))
      out.push(`a Proven entry (${p?.id}) lacks a scope, plan hash or date`);
  }
  return out;
}

/** Problems of the "tested for" file. A return claim has no writer in this build and is refused. */
export function angleEvidenceProblems(v) {
  if (v?.format !== 1 || !Array.isArray(v.entries))
    return ["the evidence file has the wrong shape"];
  const out = [];
  const seen = new Set();
  v.entries.forEach((e, i) => {
    const at = `evidence row ${i + 1}`;
    if (!isWord(e?.test) || !(e.measure === null || isWord(e.measure)))
      out.push(`${at}: no test name or measure`);
    if (!CLAIMS.includes(e?.claim)) out.push(`${at}: the claim ${e?.claim} is not allowed`);
    if (!isSha(e?.preregSha256) || !isWord(e?.window) || !isDay(e?.lookedOn))
      out.push(`${at}: no plan hash, window or look date`);
    if (!VERDICT_WORDS.includes(e?.verdict)) out.push(`${at}: unknown verdict`);
    if (e?.values !== undefined && !Object.values(e.values).every((x) => Number.isFinite(x)))
      out.push(`${at}: a value that is not a number`);
    const key = `${e?.test}|${e?.measure}|${e?.claim}|${e?.window}`;
    if (seen.has(key)) out.push(`${at}: the same test is recorded twice`);
    seen.add(key);
  });
  return out;
}

/** Both proof files of D-1913, when they are under `root` (a test folder may hold none). */
function proofProblems(read) {
  const out = [];
  for (const [file, check] of [
    ["docs/research/alpha_ledger.json", alphaLedgerProblems],
    ["docs/research/angle_evidence.json", angleEvidenceProblems],
  ]) {
    const text = read(file);
    if (text === null) continue;
    try {
      out.push(...check(JSON.parse(text)));
    } catch {
      out.push(`${file} cannot be read`);
    }
  }
  return out;
}

/** The problems of the ledger under `root`, in plain words (an empty list means it is sound). */
export async function checkRegistry({ root = ROOT, ledger, against } = {}) {
  const lib = await loadEngine(path.join("src", "lib", "research", "ledgerFile.ts"));
  const rel = ledger ?? lib.LEDGER_PATH;
  const read = (p) => {
    if (path.isAbsolute(p) || p.split(/[\\/]/).includes("..")) return null;
    const f = path.join(root, p);
    return existsSync(f) ? readFileSync(f, "utf8") : null;
  };
  const text = read(rel);
  if (text === null) return [`the ledger ${rel} is missing`];
  let parsed;
  try {
    parsed = lib.parseLedger(text);
  } catch (e) {
    return [`the ledger cannot be read: ${e.message}`];
  }
  const problems = [...lib.checkLedger(parsed.entries, read), ...proofProblems(read)];
  if (against !== undefined) {
    const prev = readFileSync(path.resolve(against), "utf8");
    problems.push(...lib.appendOnlyProblems(lib.parseLedger(prev).entries, parsed.entries));
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  (async () => {
    const args = parseArgs(process.argv.slice(2));
    if (!args.check)
      throw new Error(
        "usage: registry-check.mjs --check [--root <dir>] [--ledger <path>] [--against <file>]",
      );
    const problems = await checkRegistry({
      root: args.root,
      ledger: args.ledger,
      against: args.against,
    });
    if (problems.length > 0) {
      for (const p of problems) console.error(`registry-check: ${p}`);
      process.exit(1);
    }
    console.log("registry-check: the offline ledger is sound");
  })().catch((e) => {
    console.error(`registry-check: ${e.message}`);
    process.exit(1);
  });
}
