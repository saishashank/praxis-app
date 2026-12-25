// D-1919: the status page, the tested-for words and the menu link: hidden with the key off, the fixed texts with it on,
// counts before averages and no interval or significance word. Synthetic data only.
import { cleanup, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanupTempDbs } from "../db/helpers";
import { ENV } from "../auth/helpers";
import { envOf, fullWorld, type World } from "../loaders/world";
import type { LoaderEnv } from "@/lib/ui/loaders/shell";
import { setConfig } from "@/lib/config/store";
import { invalidateConfigCache } from "@/lib/config/runtime";
import {
  buildRecord,
  EARLIER_FAILED,
  historyLine,
  HISTORY_TESTS,
  loadProofStatus,
} from "@/lib/ui/loaders/proofStatus";
import { evidenceSentence, testedForText } from "@/lib/ui/loaders/testedFor";
import { loadCortex } from "@/lib/ui/loaders/cortex";
import { setLatch } from "@/lib/proof/latch";
import type { EvidenceRow } from "@/lib/proof/evidence";
import { GearMenu } from "@/components/shell/GearMenu";

let world: World;
let env: LoaderEnv;
let ownerSees = true;
const owner = { id: 0, email: "owner@example.test", name: null, role: "owner" as const };
vi.mock("@/lib/auth/guard", () => ({ requireUser: vi.fn(async () => owner) }));
vi.mock("@/lib/auth/ownerToolsGuard", () => ({
  ownerToolsVisibleTo: vi.fn(async () => ownerSees),
}));
vi.mock("@/lib/db/client", () => ({ mainDb: () => world.main, authDb: () => world.auth }));
vi.mock("@/lib/ui/loaders/shell", async (orig) => ({
  ...(await orig<typeof import("@/lib/ui/loaders/shell")>()),
  envFor: async () => env,
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  usePathname: () => "/picks/proof",
}));

import ProofPage from "@/app/(app)/picks/proof/page";

const NOW = "2026-10-01T00:00:00.000Z";
const key = async (name: string, value: unknown) => {
  await setConfig(world.main, { key: name, value, userId: null, reason: "test", now: NOW });
  invalidateConfigCache();
};
const row = (over: Partial<EvidenceRow>): EvidenceRow => ({
  test: "T2",
  measure: "A-D4-08",
  claim: "volatility",
  preregSha256: "0".repeat(64),
  window: "2022-01-03 to 2026-05-19",
  verdict: "PASS",
  lookedOn: "2026-12-30",
  ...over,
});

beforeAll(async () => {
  Object.assign(process.env, ENV, { OWNER_EMAIL: "owner@example.test" });
  world = await fullWorld();
  owner.id = world.ids.owner;
  env = envOf(world, "owner");
}, 60_000);
afterAll(cleanupTempDbs);
afterEach(cleanup);

describe("the record", () => {
  const r = (kind: string, d: string, code: string, netPpm: number, market: number | null) => ({
    kind,
    d,
    code,
    netPpm,
    marketRetPpm: market,
  });
  it("counts one share on one night once and separate 20-session periods", () => {
    const rec = buildRecord(
      [
        r("pick", "2030-01-02", "A", 100, 10),
        r("pick", "2030-01-02", "A", 900, 10),
        r("pick", "2030-01-03", "B", 300, null),
        r("pick", "2030-03-01", "A", 500, 30),
        r("luck", "2030-01-02", "A", -100, null),
      ],
      [],
    );
    expect(rec).toEqual({
      closed: 3,
      shares: 2,
      periods: 2,
      pickAvgPpm: 300,
      luckAvgPpm: -100,
      marketAvgPpm: 20,
    });
    expect(buildRecord([], []).pickAvgPpm).toBeNull();
  });
});

describe("history lines", () => {
  it("says passed, failed, not tested or withdrawn", () => {
    const t = HISTORY_TESTS[0]!;
    expect(historyLine(t, [], new Set()).status).toBe("not tested");
    expect(historyLine(t, [row({})], new Set()).status).toBe("passed 30 Dec 2026");
    expect(historyLine(t, [row({ verdict: "HARM" })], new Set()).status).toContain("failed");
    expect(historyLine(t, [row({ verdict: "INCONCLUSIVE" })], new Set()).status).toContain(
      "no verdict",
    );
    expect(historyLine(t, [row({})], new Set(["risk-range"])).status).toContain("withdrawn");
  });
});

describe("the committed look (D-1925)", () => {
  it("lists what passed, had no verdict and failed, second-tier failures included", async () => {
    const m = await loadProofStatus(world.main, "AU", { owner: false, lockD: null });
    expect(m.history.map((h) => h.status)).toEqual([
      "passed 24 Dec 2026",
      "failed 24 Dec 2026",
      "no verdict 24 Dec 2026",
      "passed 24 Dec 2026",
      "passed 24 Dec 2026",
    ]);
    expect(m.failed.slice(EARLIER_FAILED.length)).toEqual([
      "Tonight's five together (history test)",
      "Link and industry concentration of the night's picks (history test)",
    ]);
    expect(m.proven).toEqual([]);
  });
});

describe("tested-for words", () => {
  it("names the claim and the window, never profit", () => {
    expect(testedForText("A-D4-08", [row({})])).toBe(
      "Tested for: volatility (history 2022 to 2026), passed. Not tested for profit.",
    );
    expect(testedForText("A-D1-01", [row({})])).toBe("Not tested.");
    expect(testedForText("A-D4-08", [row({ claim: "return", window: "old" })])).toBe(
      "Tested for: return (history), passed.",
    );
    expect(evidenceSentence([row({}), row({ measure: null })], [])).toBe(
      "Angles verified on history for risk or liquidity: 1. Angles proven for profit: 0.",
    );
    expect(
      evidenceSentence([], [{ id: "x", scope: "A-D1-02", preregSha256: "", provenOn: "" }]),
    ).toContain("proven for profit: 1");
  });

  it("is added to the Cortex model only while the status page is on", async () => {
    const deps = { mainDb: world.main, authDb: world.auth, user: env.user };
    await key("proof_status_page", 0);
    const off = await loadCortex(deps);
    expect(off.data.passports.evidenceLine).toBeUndefined();
    await key("proof_status_page", 1);
    const on = await loadCortex(deps);
    expect(on.data.passports.evidenceLine).toContain("Angles proven for profit: 0.");
    await key("proof_status_page", 0);
  });
});

describe("/picks/proof", () => {
  it("is a missing route while the key is off", async () => {
    await key("proof_status_page", 0);
    await expect(ProofPage()).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("shows the fixed texts, counts first, no interval or significance word", async () => {
    await key("proof_status_page", 1);
    await key("owner_cost_report", 1);
    render(await ProofPage());
    expect(screen.getByTestId("profit-line")).toHaveTextContent("Profit: not proven.");
    expect(screen.getByTestId("harm-line")).toHaveTextContent("not started yet");
    expect(screen.getByTestId("break-even")).toHaveTextContent("A$2,000");
    expect(screen.getByTestId("history-lines")).toHaveTextContent("Usual 20-session swing");
    const text = document.body.textContent!;
    expect(text.indexOf("Picks closed")).toBeLessThan(text.indexOf("average after costs"));
    expect(text).toContain("What should a careful person take from these picks today?");
    expect(text).toContain("Calculated, not yet measured.");
    for (const word of [
      /interval/i,
      /significan/i,
      /p-value/i,
      /beats luck/i,
      /confidence/i,
      /\bsafe\b/i,
      /strong/i,
      /guarantee/i,
      /likely to/i,
      /should buy/i,
      /should sell/i,
      /agreed picks/i,
      /quality/i,
    ]) {
      expect(text).not.toMatch(word);
    }
  });

  it("hides the Owner's fills from others, and says when the alarm fired", async () => {
    ownerSees = false;
    await setLatch(world.main, {
      market: "AU",
      id: "harm-alarm",
      d: "2027-03-01",
      now: NOW,
      h: 21,
    });
    await key("picks_harm_alarm_gate", 1);
    render(await ProofPage());
    expect(document.body.textContent).not.toContain("Measured on your fills");
    expect(screen.getByTestId("harm-line")).toHaveTextContent("fired on 1 Mar 2027");
    expect(screen.getByRole("main")).toHaveTextContent("New parcels are hidden.");
    const m = await loadProofStatus(world.main, "AU", { owner: false, lockD: "2027-01-04" });
    expect(m.fills).toBeNull();
    ownerSees = true;
  });
});

describe("the account menu", () => {
  it("links the status page only when told to", async () => {
    const signOut = async () => {};
    const off = render(<GearMenu role="owner" signOut={signOut} />);
    expect(off.container.innerHTML).not.toContain("/picks/proof");
    cleanup();
    const on = render(<GearMenu role="owner" signOut={signOut} statusLink />);
    screen.getByRole("button", { name: "Account and settings menu" }).click();
    expect(await screen.findByRole("link", { name: "What is known" })).toBeInTheDocument();
    on.unmount();
  });
});
