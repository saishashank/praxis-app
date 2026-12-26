// D-1914: with proof_wording_ledger_only on, the nightly luck comparison changes no wording and no chance of gain.
import { cleanup, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanupTempDbs } from "../db/helpers";
import { envOf, fullWorld, D, type World } from "../loaders/world";
import type { LoaderEnv } from "@/lib/ui/loaders/shell";
import { setConfig } from "@/lib/config/store";
import PicksPage from "@/app/(app)/picks/page";
import WhyPage from "@/app/(app)/picks/[id]/page";
import { SuccessStrip } from "@/app/(app)/picks/SuccessStrip";
import { honestyLine } from "@/app/(app)/picks/text";
import { chanceDisplay, type ChanceInput } from "@/lib/picks/chance";
import { ledgerProves, ledgerWordingOn } from "@/lib/picks/proofWording";
import { successLine, type ModelSuccess } from "@/lib/picks/success";
import { loadPicks, loadTrackRecord } from "@/lib/ui/loaders/picks";
import { loadReviewPage } from "@/lib/ui/loaders/reviews";
import { PROFIT_NOT_PROVEN, type ProvenEntry } from "@/lib/proof/evidence";

let current: LoaderEnv;
vi.mock("@/lib/auth/guard", () => ({ requireUser: vi.fn(async () => ({ id: 1, role: "owner" })) }));
vi.mock("@/lib/auth/ownerToolsGuard", () => ({ ownerToolsVisibleTo: vi.fn(async () => false) }));
vi.mock("next/navigation", () => ({ notFound: () => {} }));
vi.mock("@/lib/ui/loaders/shell", async (orig) => ({
  ...(await orig<typeof import("@/lib/ui/loaders/shell")>()),
  envFor: async () => current,
}));

afterAll(cleanupTempDbs);
afterEach(cleanup);

const entry = (scope: string): ProvenEntry => ({
  id: "T-1",
  scope,
  preregSha256: "a".repeat(64),
  provenOn: "2027-01-01",
});

const beating: ModelSuccess = {
  profile: "balanced",
  measured: true,
  confidencePct: 90,
  minN: 30,
  closed: 41,
  open: 0,
  missed: 0,
  wins: 35,
  winPct: 85,
  lowerPct: 75,
  upperPct: 92,
  luckClosed: 41,
  luckWins: 20,
  luckPct: 49,
  insidePct: 80,
  since: "2026-10-01",
  beatsLuck: true,
};

describe("the ledger alone removes the not-proven wording (D-1914)", () => {
  it("needs a Proven entry for every pick on view", () => {
    const one = { family: "F1", ruleVersion: "x.v1" };
    const two = { family: "F2", ruleVersion: "y.v1" };
    expect(ledgerProves([], [entry("F1")])).toBe(false);
    expect(ledgerProves([one], [])).toBe(false);
    expect(ledgerProves([one], [entry("F1")])).toBe(true);
    expect(ledgerProves([one], [entry("x.v1")])).toBe(true);
    expect(ledgerProves([one, two], [entry("F1")])).toBe(false);
    expect(ledgerProves([one])).toBe(false); // the committed ledger holds no entry
  });

  it("pins the chance of gain to no history for a family without an entry", () => {
    const x: ChanceInput = {
      status: "live-tested",
      p: 0.6,
      lo: 0.5,
      hi: 0.7,
      nEff: 40,
      slopeUb: 1.2,
      hideBelow: 1,
    };
    expect(chanceDisplay(x).kind).toBe("chance");
    expect(chanceDisplay({ ...x, ledgerFamily: "F1" }).kind).toBe("no_history");
    expect(chanceDisplay({ ...x, ledgerFamily: "F1" }, [entry("F2")]).kind).toBe("no_history");
    expect(chanceDisplay({ ...x, ledgerFamily: "F1" }, [entry("F1")]).kind).toBe("chance");
  });

  it("words the line as 'Profit: not proven.' with the key on, and as before with it off", () => {
    expect(honestyLine(false)).toBe(
      "Personal use only · Not financial advice · Model not proven yet",
    );
    expect(honestyLine(false, true)).toBe(
      `Personal use only · Not financial advice · ${PROFIT_NOT_PROVEN}`,
    );
    expect(honestyLine(true, true)).toBe("Personal use only · Not financial advice");
    render(
      <SuccessStrip
        success={{
          ...beating,
          beatsLuck: false,
          ledgerWording: true,
          line: successLine(beating),
        }}
        profile="balanced"
      />,
    );
    expect(screen.getByText(PROFIT_NOT_PROVEN)).toBeInTheDocument();
    expect(screen.queryByText("Model: not proven yet")).toBeNull();
  });
});

describe("pages and the review with the key off and on", () => {
  let w: World;
  beforeAll(async () => {
    w = await fullWorld();
    current = envOf(w, "owner");
  });

  it("key off: nothing carries the ledger wording", async () => {
    await setConfig(w.main, {
      key: "proof_wording_ledger_only",
      value: 0,
      userId: null,
      now: "2026-12-21T00:00:00.000Z",
    });
    expect(await ledgerWordingOn(w.main)).toBe(false);
    const m = await loadPicks(current, { profile: "balanced" });
    expect(m.success).not.toHaveProperty("ledgerWording");
    const { container } = render(await PicksPage({ searchParams: Promise.resolve({}) }));
    expect(container.textContent).not.toContain(PROFIT_NOT_PROVEN);
    expect((await loadReviewPage(current, D))?.newPicks?.honesty).toBe(
      "Personal use only · Not financial advice · Model not proven yet",
    );
  });

  it("key on: list, detail, track record and review say 'Profit: not proven.'", async () => {
    await setConfig(w.main, {
      key: "proof_wording_ledger_only",
      value: 1,
      userId: null,
      now: "2026-12-22T00:00:00.000Z",
    });
    const m = await loadPicks(current, { profile: "balanced" });
    expect(m.success).toMatchObject({ beatsLuck: false, ledgerWording: true });
    const track = await loadTrackRecord(current, { profile: "balanced" });
    expect(track.success).toMatchObject({ beatsLuck: false, ledgerWording: true });
    const list = render(await PicksPage({ searchParams: Promise.resolve({}) }));
    expect(list.container.textContent).toContain(PROFIT_NOT_PROVEN);
    expect(list.container.textContent).not.toContain("Model not proven yet");
    cleanup();
    render(await WhyPage({ params: Promise.resolve({ id: `${D}.balanced.1` }) }));
    expect(screen.getByTestId("honesty-line").textContent).toContain(PROFIT_NOT_PROVEN);
    expect((await loadReviewPage(current, D))?.newPicks?.honesty).toBe(
      `Personal use only · Not financial advice · ${PROFIT_NOT_PROVEN}`,
    );
  });
});
