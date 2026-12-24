// D-1913: the two append-only proof files, read in one place. `alpha_ledger.json` holds the test budget and the Proven
// entries of the profit ledger; `angle_evidence.json` holds what a measure was tested FOR on history. Display only: the
// promotion code of the Cortex must never import this module (a test guards it). Pure: no database, no clock.
import evidenceFile from "../../../docs/research/angle_evidence.json";
import ledgerFile from "../../../docs/research/alpha_ledger.json";

/** The class every shown fact names. "Proven" is only ever a profit-ledger entry. */
export const PROOF_CLASS_LABELS = {
  certain: "Certain",
  settings: "Your settings",
  verified: "Verified on history",
  measured: "Measured on your fills",
  above_chance: "Above chance, not proven",
  machine: "Machine check: verified, known effect",
  proven: "Proven",
} as const;
export type ProofClass = keyof typeof PROOF_CLASS_LABELS;

export const PROFIT_NOT_PROVEN = "Profit: not proven.";

/** What a row of the evidence file can be about. `return` exists in the type; no writer of this build produces it. */
export type EvidenceClaim =
  "volatility" | "range" | "liquidity" | "regime_risk" | "correlation" | "move" | "return";

export type EvidenceVerdict = "PASS" | "FAIL" | "HARM" | "INCONCLUSIVE";

/** One tested claim. `measure` is a Cortex measure id, or null for a claim about picks (`test` names it). */
export type EvidenceRow = {
  readonly test: string;
  readonly measure: string | null;
  readonly claim: EvidenceClaim;
  readonly preregSha256: string;
  readonly window: string;
  readonly verdict: EvidenceVerdict;
  readonly lookedOn: string;
  /** Fitted constants and rates a verified line prints (never a return). */
  readonly values?: Readonly<Record<string, number>>;
};

/** A test whose verdict is Proven for profit and which paid its ledger share. `scope` is a rule or family id. */
export type ProvenEntry = {
  readonly id: string;
  readonly scope: string;
  readonly preregSha256: string;
  readonly provenOn: string;
};

export const evidenceRows = (): readonly EvidenceRow[] =>
  evidenceFile.entries as unknown as readonly EvidenceRow[]; // the shape is checked by registry-check in CI

export const provenEntries = (): readonly ProvenEntry[] =>
  ledgerFile.proven as readonly ProvenEntry[];

/** True only when the profit ledger holds a Proven entry for this rule or family (or, with none named, for any). */
export function hasProvenProfit(
  scope?: string,
  entries: readonly ProvenEntry[] = provenEntries(),
): boolean {
  return entries.some((e) => scope === undefined || e.scope === scope);
}

/** The passed evidence row of a test, or null. A failed, harmful or missing test gives null: its line is not shown. */
export function passedTest(
  test: string,
  rows: readonly EvidenceRow[] = evidenceRows(),
): EvidenceRow | null {
  return rows.find((r) => r.test === test && r.verdict === "PASS") ?? null;
}
