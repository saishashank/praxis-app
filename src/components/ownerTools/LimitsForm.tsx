"use client";
// The Owner's own limits (D-1918). Every box empty or 0 means off; the app proposes no value. The server action checks
// them again. A limit only stops new parcels from being shown.
import { useActionState } from "react";
import type { OwnerActionResult } from "@/lib/ownerTools/result";
import type { OwnerLimits } from "@/lib/preferences/ownerLimits";

const shown = (n: number): string => (n > 0 ? String(n) : "");
const percent = (bp: number): string => (bp > 0 ? String(bp / 100) : ""); // money-float-ok: basis points to a typed percent

export function LimitsForm({
  action,
  current,
  symbol,
}: {
  action: (fd: FormData) => Promise<OwnerActionResult>;
  current: OwnerLimits;
  symbol: string;
}) {
  const [state, run, pending] = useActionState<OwnerActionResult | null, FormData>(
    (_prev, fd) => action(fd),
    null,
  );
  const field = (name: string, label: string, value: string, type = "text") => (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      <input
        type={type}
        inputMode={type === "text" ? "decimal" : undefined}
        name={name}
        defaultValue={value}
        className="min-h-9 w-48 rounded border px-2 py-1"
      />
    </label>
  );
  return (
    <form action={run} className="flex flex-col gap-2" data-testid="limits-form">
      <p className="m-0 text-sm text-text-muted">
        Your own numbers. An empty box or 0 means off. A limit only stops new parcels from being
        shown.
      </p>
      {field("max_open_positions", "Most open real positions", shown(current.maxOpenPositions))}
      {field(
        "loss_brake_amount",
        `Loss limit on your logged trades (${symbol})`,
        shown(current.lossBrakeAmount),
      )}
      {field("loss_brake_from", "Count losses from", current.lossBrakeFrom, "date")}
      {field(
        "max_round_trip_percent",
        "Highest buy and sell fees (percent of the parcel)",
        percent(current.maxRoundTripBp),
      )}
      {field(
        "max_adv_percent",
        "Highest share of a normal day's trading (percent)",
        percent(current.maxAdvBp),
      )}
      {field(
        "max_loss_at_stop",
        `Highest loss at the stop (${symbol})`,
        shown(current.maxLossAtStop),
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="rounded border px-4 py-2 text-sm font-medium disabled:opacity-60"
        >
          {pending ? "Saving…" : "Save limits"}
        </button>
        {state !== null && "ok" in state ? (
          <p role="status" className="m-0 text-sm">
            Saved.
          </p>
        ) : null}
        {state !== null && "error" in state ? (
          <p role="alert" className="m-0 text-sm text-red-700">
            {state.message}
          </p>
        ) : null}
      </div>
    </form>
  );
}
