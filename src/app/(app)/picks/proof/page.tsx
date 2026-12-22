// D-1919: the status page: what is known about the picks, the record so far, the protections and the break-even arithmetic.
// Server component, shown only while `proof_status_page` is on (else a missing route). Every fixed text is the design's;
// none of it tells anyone to buy, sell or hold.
import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth/guard";
import { ownerToolsVisibleTo } from "@/lib/auth/ownerToolsGuard";
import { getConfig } from "@/lib/config/store";
import { authDb, mainDb } from "@/lib/db/client";
import { ownerTools } from "@/lib/preferences/ownerTools";
import { PROFIT_NOT_PROVEN, PROOF_CLASS_LABELS } from "@/lib/proof/evidence";
import { envFor } from "@/lib/ui/loaders/shell";
import { loadProofStatus, type ProofRecord } from "@/lib/ui/loaders/proofStatus";
import { Card } from "@/components/ui/Card";
import { Banner } from "@/components/ui/States";

export const dynamic = "force-dynamic";

const PERCENT = 100; // threshold-ok: percent base
const PPM = 1_000_000; // threshold-ok: parts per million

const signed = (ppm: number | null): string =>
  ppm === null
    ? "not measured yet"
    : `${ppm > 0 ? "+" : ""}${((ppm / PPM) * PERCENT).toFixed(1)} %`;

const CAREFUL: readonly string[] = [
  "These picks come from a fixed rule that looks for liquid shares in a steady uptrend. The rule runs every night before the market opens and is never changed after the fact. That much is certain.",
  "It is not known whether the rule makes money after costs. Every test run so far that could have shown it either failed or has not finished, and no test can finish before about 2031. The record so far is too short to tell skill from luck.",
  "What can be known for each pick is shown on its card: that it was made correctly, that its price data is clean, what it costs to trade at your amount, what is lost if it is sold at the stop, and how far such a share usually moves. Where a share gaps through its stop, the loss is larger.",
  "A person who treats these picks as untested ideas would expect, on the evidence, a result like the market's for similar shares, less trading costs, with wide swings either way. The app watches the shortlist picks against a random draw from the same shares and hides new parcels if, over a long run, they do clearly worse.",
  "Nothing here is advice. What you buy, how much, and when you stop are your decisions.",
];

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-3">
      <dt className="shrink-0 font-medium sm:w-48">{label}</dt>
      <dd className="m-0 min-w-0 break-words">{children}</dd>
    </div>
  );
}

function RecordSoFar({ record }: { record: ProofRecord | null }) {
  if (record === null) return <p className="m-0">The record could not be read. Try again later.</p>;
  return (
    <>
      <p className="m-0" data-testid="record-counts">
        Picks closed {record.closed} · separate shares {record.shares} · separate 20-session periods{" "}
        {record.periods}
      </p>
      <p className="m-0" data-testid="record-averages">
        Picks {signed(record.pickAvgPpm)} average after costs · Luck twins{" "}
        {signed(record.luckAvgPpm)} · Market {signed(record.marketAvgPpm)}
      </p>
      <p className="m-0">Too few separate periods to tell skill from luck.</p>
    </>
  );
}

export default async function ProofPage() {
  const user = await requireUser("read", "/picks/proof");
  if (Number(await getConfig(mainDb(), "proof_status_page")) !== 1) notFound(); // money-float-ok: a flag
  // the fee arithmetic lives in the Owner-tools section, which is only ever loaded lazily (UX-131)
  const { COST_ALARM_TEXT, CURRENCY_SIGN, PAPER_PARCEL_SENTENCE } =
    await import("@/lib/ownerTools/tradeLog/costReport");
  const { FeeTable } = await import("@/components/ownerTools/CostReport");
  const env = await envFor(user);
  const owner = await ownerToolsVisibleTo(user).catch(() => false);
  const m = await loadProofStatus(mainDb(), env.market, { owner });
  const spread = m.fills?.spread;
  // the Owner's own limits belong to the pick card, so they show only with its key
  const cardOn = Number(await getConfig(mainDb(), "owner_pick_checks_card")) === 1; // money-float-ok: a flag
  const prefs =
    owner && cardOn
      ? await ownerTools({ auth: authDb(), main: mainDb() }, user, process.env).catch(() => null)
      : null;
  const limitLines =
    prefs === null
      ? []
      : await import("@/lib/ownerTools/pickChecks")
          .then((x) => x.loadLimitLines(env, prefs.owner_limits))
          .catch(() => []);

  return (
    <main className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-4 px-4 py-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">What is known</h1>
        <p className="m-0 text-sm font-semibold" data-testid="profit-line">
          {m.proven.length === 0 ? PROFIT_NOT_PROVEN : `Proven: ${m.proven.join(", ")}.`}
        </p>
      </header>

      {m.harm.banner !== null ? (
        <Banner tone="warning" title="Harm alarm">
          {m.harm.banner}
        </Banner>
      ) : null}
      {m.tripwire !== null ? (
        <Banner tone="warning" title="Forward tests affected">
          {m.tripwire}
        </Banner>
      ) : null}

      <div className="flex flex-col gap-1 text-sm">
        <p className="m-0">No Praxis pick rule has passed a test of making money after costs.</p>
        <p className="m-0">
          Earliest honest date for such a result: about 2031, and only for a large edge.
        </p>
        <p className="m-0">
          What would change this: the 52-week-high ordering trial (about 19 years even at a large
          edge) · the announcement study (first look August to September 2027) · the harm alarm (
          {m.harm.line}).
        </p>
      </div>

      <Card title="Status by kind of claim" headingLevel={2}>
        <dl className="m-0 flex flex-col gap-2 text-sm">
          <Line label={PROOF_CLASS_LABELS.certain}>
            Fees, tick size, loss at the stop, pick made before the open
          </Line>
          <Line label={PROOF_CLASS_LABELS.verified}>
            <ul className="m-0 list-none p-0" data-testid="history-lines">
              {m.history.map((h) => (
                <li key={h.name}>
                  {h.name}: {h.status}
                </li>
              ))}
            </ul>
          </Line>
          {m.owner ? (
            <Line label={PROOF_CLASS_LABELS.measured}>
              {m.fills === null || spread === undefined ? (
                "The cost report is not switched on."
              ) : (
                <>
                  <span className="block">{m.fills.match.text}</span>
                  <span className="block">
                    {spread.verdictReady && spread.roundTrip !== null
                      ? `Spread: ${(spread.roundTrip.mean * PERCENT).toFixed(2)} % a round trip on ${spread.all.n} quoted fills.`
                      : `Spread: not yet measured (${spread.all.n} of 20 quoted fills).`}
                  </span>
                  {spread.alarm ? <span className="block">{COST_ALARM_TEXT}</span> : null}
                </>
              )}
            </Line>
          ) : null}
          <Line label={PROOF_CLASS_LABELS.proven}>
            {m.proven.length === 0 ? "Nothing yet" : m.proven.join(", ")}
          </Line>
          <Line label={PROOF_CLASS_LABELS.above_chance}>52-week-high ranking; sector momentum</Line>
          <Line label="Failed">
            <ul className="m-0 list-none p-0">
              {m.failed.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          </Line>
          <Line label="Waiting">
            The 52-week-high ordering trial (about 19 years even at a large edge); the announcement
            study (August to September 2027)
          </Line>
          <Line label="Not yet confirmed">
            A limit entered before the open joins the opening auction · stop orders on ASX shares ·
            behaviour on a gap (each cleared by one tagged real order)
          </Line>
        </dl>
      </Card>

      <Card title="The record so far" headingLevel={2}>
        <div className="flex flex-col gap-1 text-sm">
          <p className="m-0 text-text-muted">
            What happened, not proof; paper parcels and paper fees.
          </p>
          <RecordSoFar record={m.record} />
        </div>
      </Card>

      <Card title="Protections" headingLevel={2}>
        <div className="flex flex-col gap-1 text-sm">
          <p className="m-0" data-testid="harm-line">
            Harm alarm: {m.harm.line}
          </p>
          {limitLines.map((l) => (
            <p key={l} className="m-0" data-testid="limit-line">
              {l}
            </p>
          ))}
        </div>
      </Card>

      <Card title="Break-even" headingLevel={2}>
        <div className="flex flex-col gap-2 text-sm">
          <p className="m-0" data-testid="break-even">
            {m.breakEven
              .map(
                (b) =>
                  `At a parcel of ${CURRENCY_SIGN}${b.parcelAud.toLocaleString("en-AU")} one round trip costs about ${b.pct.toFixed(2)} % in fees.`,
              )
              .join(" ")}{" "}
            A pick must beat the market by more than its costs to pay for itself. Tested evidence
            that picks do: none. If the picks have no edge, the expected result is the market&apos;s
            return on those shares minus about (round trips a year × cost).
          </p>
          <FeeTable />
          <p className="m-0 text-xs text-text-muted">{PAPER_PARCEL_SENTENCE}</p>
        </div>
      </Card>

      <section id="careful" aria-labelledby="careful-h" className="flex flex-col gap-2 text-sm">
        <h2 id="careful-h" className="m-0 text-lg font-semibold">
          What should a careful person take from these picks today?
        </h2>
        {CAREFUL.map((p) => (
          <p key={p} className="m-0">
            {p}
          </p>
        ))}
      </section>
    </main>
  );
}
