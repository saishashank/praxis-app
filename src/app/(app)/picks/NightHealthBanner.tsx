// D-1915 (key picks_health_gate): the latest night's health, in plain words. It cannot be hidden. The dates and reasons
// hold no company and no price, so a masked viewer sees the same banner.
import Link from "next/link";
import { Banner } from "@/components/ui/States";
import type { NightHealthView } from "@/lib/ui/loaders/picks";

const DATE = new Intl.DateTimeFormat("en-AU", {
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

export const nightDate = (d: string): string =>
  DATE.format(new Date(`${d}T00:00:00Z`)).replace(/,/g, "");

export function NightHealthBanner({ night }: { night: NightHealthView }) {
  const reasons = night.reasons.join("; ");
  if (night.state === "failed")
    return (
      <Banner tone="danger">
        Tonight&apos;s picks are not verified: {reasons}. No parcels are shown.
        {night.lastCompleteD ? (
          <>
            {" "}
            <Link href={`/picks?d=${night.lastCompleteD}`} className="underline">
              Last complete night, {nightDate(night.lastCompleteD)}, for reference
            </Link>
            .
          </>
        ) : null}
      </Banner>
    );
  const pending = night.parityPending ? ", second check pending" : "";
  return (
    <Banner tone={night.state === "reduced" ? "warning" : "info"}>
      Night: {nightDate(night.d)}, {night.state === "reduced" ? `reduced: ${reasons}` : "complete"}
      {pending}
    </Banner>
  );
}
