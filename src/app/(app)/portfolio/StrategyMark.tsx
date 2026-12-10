// D-1896 (Owner 2026-12-10): a holding's strategy as a short badge, its full name on hover and for screen readers, so
// the Strategy column never wraps. A family strategy uses its family badge mark; the nightly shortlist has its own.
import { FamilyBadge } from "@/components/ui/Family";
import { FAMILY_BADGE } from "@/lib/ui/familyBadge";

/** The shortlist's mark (it is not a family, so it has no family badge). */
export const SHORTLIST_MARK = "NS";

export function StrategyMark({ strategyKey, name }: { strategyKey: string; name: string }) {
  const fam = FAMILY_BADGE[strategyKey];
  if (fam !== undefined) return <FamilyBadge code={fam.code} label={name} compact />;
  return (
    <span
      title={name}
      data-strategy-mark={strategyKey === "SL" ? "shortlist" : "other"}
      className="inline-flex rounded-md bg-surface-2 px-2 py-1 font-mono text-xs font-semibold"
    >
      <span aria-hidden="true">{strategyKey === "SL" ? SHORTLIST_MARK : "··"}</span>
      <span className="sr-only">{name}</span>
    </span>
  );
}
