// @vitest-environment node
// D-1927: every hashed pre-registration still has the sha256 that was committed beside it, and the harm alarm's source files
// are the ones its plan was hashed with (a rule change needs a new plan, never an edit).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PROOF_FORWARD_LOCK_D } from "@/lib/picks/harmAlarm";

const ROOT = path.resolve(import.meta.dirname, "../..");
const DIR = "docs/research/prereg";
const lf = (rel: string): string =>
  readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const sha = (rel: string): string => createHash("sha256").update(lf(rel)).digest("hex");

describe("hashed pre-registrations", () => {
  const hashes = readdirSync(path.join(ROOT, DIR)).filter((f) => f.endsWith(".sha256"));

  it("match the hash committed beside them", () => {
    expect(hashes).toEqual(
      expect.arrayContaining(["PC-COST", "PC-E1", "PC-HARM", "PC-RISK"].map((n) => `${n}.sha256`)),
    );
    for (const f of hashes) {
      const [hash, file] = lf(`${DIR}/${f}`).trim().split(/\s+/);
      expect(sha(`${DIR}/${file}`), f).toBe(hash);
    }
  });

  it("PC-HARM names the start date of the code and its unchanged source files", () => {
    const plan = JSON.parse(lf(`${DIR}/PC-HARM.json`)) as {
      lock: string;
      sources: Record<string, string>;
    };
    expect(plan.lock).toContain(PROOF_FORWARD_LOCK_D);
    for (const [file, hash] of Object.entries(plan.sources)) expect(sha(file), file).toBe(hash);
  });
});
