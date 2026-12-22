// D-1914 (key proof_wording_ledger_only): with the key on, the nightly luck comparison changes no wording. Only a Proven
// entry of the profit ledger removes "not proven", and only when it covers every pick on view (fail closed: no rows,
// or one row without an entry, keeps the line). Display only: no pick, order or promotion code imports this.
import type { Client } from "@libsql/client";
import { getConfig } from "@/lib/config/store";
import { hasProvenProfit, provenEntries, type ProvenEntry } from "@/lib/proof/evidence";

export type ProofScope = { readonly family: string; readonly ruleVersion: string };

export function ledgerProves(
  picks: readonly ProofScope[],
  entries: readonly ProvenEntry[] = provenEntries(),
): boolean {
  return (
    picks.length > 0 &&
    picks.every(
      (p) => hasProvenProfit(p.family, entries) || hasProvenProfit(p.ruleVersion, entries),
    )
  );
}

/** The key, read once per page or job. A database without it reads as off. */
export async function ledgerWordingOn(db: Pick<Client, "execute">): Promise<boolean> {
  return Number(await getConfig(db as Client, "proof_wording_ledger_only")) === 1; // money-float-ok: a 0/1 flag
}
