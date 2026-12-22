// D-1919: what each measure was tested FOR on history, in words. Display only; read from the evidence file, never from a
// result. A measure with no row reads as not tested; nothing here changes a status.
import type { EvidenceClaim, EvidenceRow, ProvenEntry } from "@/lib/proof/evidence";

const CLAIM_WORDS: Readonly<Record<EvidenceClaim, string>> = {
  volatility: "volatility",
  range: "the usual range",
  liquidity: "liquidity",
  regime_risk: "risk when the market is weak",
  correlation: "moving together",
  move: "how often a move happens",
  return: "return",
};

const VERDICT_WORDS = {
  PASS: "passed",
  FAIL: "failed",
  HARM: "failed",
  INCONCLUSIVE: "no verdict",
} as const;

const years = (window: string): string => {
  const y = window.match(/\b(?:19|20)\d\d\b/g);
  return y === null ? "history" : `history ${y[0]} to ${y[y.length - 1]}`;
};

export function testedForText(measure: string, rows: readonly EvidenceRow[]): string {
  const mine = rows.filter((r) => r.measure === measure);
  if (mine.length === 0) return "Not tested.";
  const lines = mine.map(
    (r) => `Tested for: ${CLAIM_WORDS[r.claim]} (${years(r.window)}), ${VERDICT_WORDS[r.verdict]}.`,
  );
  return `${lines.join(" ")}${mine.some((r) => r.claim === "return") ? "" : " Not tested for profit."}`;
}

export function evidenceSentence(
  rows: readonly EvidenceRow[],
  proven: readonly ProvenEntry[],
): string {
  const verified = new Set(
    rows.flatMap((r) =>
      r.measure !== null && r.verdict === "PASS" && r.claim !== "return" ? [r.measure] : [],
    ),
  );
  const profit = new Set(proven.map((e) => e.scope).filter((s) => s.startsWith("A-D")));
  return `Angles verified on history for risk or liquidity: ${verified.size}. Angles proven for profit: ${profit.size}.`;
}
