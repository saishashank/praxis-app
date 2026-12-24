// D-1917, D-1918 (tasks 6, 7): the recommendations page with the pick card on; with every key 0 it is as before. Also the
// banned words of the new strings.
import fs from "node:fs";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanupTempDbs } from "../db/helpers";
import { ENV } from "../auth/helpers";
import { envOf, type World } from "../loaders/world";
import type { LoaderEnv } from "@/lib/ui/loaders/shell";
import { updatePreferences, getPreferences } from "@/lib/preferences/service";
import { NO_LIMITS } from "@/lib/preferences/ownerLimits";
import { checksWorld, setKey } from "./checksWorld";

let world: World;
let env: LoaderEnv;
const owner = { id: 0, email: "owner@example.test", name: null, role: "owner" as const };
vi.mock("@/lib/auth/ownerToolsGuard", () => ({
  requireOwnerTools: vi.fn(async () => owner),
  ownerToolsVisibleTo: vi.fn(async () => true),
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
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

import RecommendationsPage from "@/app/(app)/(owner-tools)/recommendations/page";
import { saveLimitsAction } from "@/app/(app)/(owner-tools)/recommendations/actions";

afterAll(cleanupTempDbs);
afterEach(cleanup);

beforeAll(async () => {
  Object.assign(process.env, ENV, { OWNER_EMAIL: "owner@example.test" });
  world = await checksWorld();
  owner.id = world.ids.owner;
  env = envOf(world, "owner");
  await setKey(world, "owner_real_money_tools", "on");
  const r = await updatePreferences(
    world.auth,
    process.env,
    undefined,
    { id: world.ids.owner, pinnedOwner: true },
    { real_capital: 10_000 },
  );
  expect(r.ok).toBe(true);
}, 90_000);

const page = async (view?: string) =>
  render(await RecommendationsPage({ searchParams: Promise.resolve(view ? { view } : {}) }));

describe("with every D-1913 key at 0", () => {
  it("renders today's page: no card, no limits form, no gate, no view link", async () => {
    await page("passed");
    expect(screen.getAllByTestId("rec-row")).toHaveLength(2);
    expect(screen.getAllByTestId("parcel")).toHaveLength(2);
    for (const id of ["pick-card", "limits-form", "checks-view", "held-back", "hidden-parcel"]) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    expect(screen.queryByText("Your limits")).toBeNull();
    expect(screen.queryByText(/not verified/)).toBeNull();
  });

  it("with only the health gate on and no night view, hides parcels and order lines", async () => {
    await setKey(world, "picks_health_gate", 1);
    await page();
    expect(screen.getByRole("alert").textContent).toContain("Tonight's picks are not verified");
    expect(screen.queryAllByTestId("parcel")).toHaveLength(0);
    expect(screen.queryByText(/Buy up to/)).toBeNull();
    expect(screen.getAllByTestId("hidden-parcel")).toHaveLength(2);
    await setKey(world, "picks_health_gate", 0);
  });
});

describe("with the pick card on", () => {
  it("shows cards whose first body line is 'Profit: not proven.', the view link and the limits form", async () => {
    await setKey(world, "owner_pick_checks_card", 1);
    await setKey(world, "owner_checks_passed_view", 1);
    await page();
    const items = screen.getAllByTestId("pick-card");
    expect(items).toHaveLength(2);
    for (const li of items) {
      expect(within(li).getByTestId("card-profit").textContent).toBe("Profit: not proven.");
      expect(li.children[1]).toBe(within(li).getByTestId("card-profit"));
      expect(within(li).getAllByTestId("check-row")).toHaveLength(4);
      expect(within(li).getByText(/What is not known/)).toBeInTheDocument();
      expect(within(li).getByRole("link", { name: /Record of all picks/ })).toBeInTheDocument();
    }
    expect(screen.getByTestId("limits-form")).toBeInTheDocument();
    expect(screen.getByTestId("checks-view").textContent).toContain("all checks passed");
    expect(screen.queryByTestId("rec-row")).toBeNull();
    expect(document.querySelector("input[type=password]")).toBeNull();
  });

  it("saves the Owner's limits, and the passed view only hides cards", async () => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({
      max_open_positions: "",
      loss_brake_amount: "",
      loss_brake_from: "",
      max_round_trip_percent: "1",
      max_adv_percent: "1",
      max_loss_at_stop: "500",
    }))
      fd.set(k, v);
    expect(await saveLimitsAction(fd)).toEqual({ ok: true });
    expect((await getPreferences(world.auth, world.ids.owner)).owner_limits).toEqual({
      ...NO_LIMITS,
      maxRoundTripBp: 100,
      maxAdvBp: 100,
      maxLossAtStop: 500,
    });
    const bad = new FormData();
    expect(await saveLimitsAction(bad)).toMatchObject({ error: "invalid" });
    await page("passed");
    expect(screen.getByTestId("checks-view").textContent).toBe("Show all ideas");
    // the night view is not wired here, so the card gate counts it as not verified: nothing passes
    expect(screen.queryAllByTestId("pick-card")).toHaveLength(0);
  });
});

it("no new string uses a banned word", () => {
  const files = [
    "src/lib/ownerTools/preTrade.ts",
    "src/lib/ownerTools/pickCard.ts",
    "src/lib/ownerTools/pickChecks.ts",
    "src/lib/ownerTools/limits.ts",
    "src/lib/preferences/ownerLimits.ts",
    "src/components/ownerTools/PickCheckCard.tsx",
    "src/components/ownerTools/LimitsForm.tsx",
  ];
  const banned =
    /confidence|\bsafe\b|\bstrong\b|guarantee|likely to|should buy|should sell|agreed picks|\bquality\b/i;
  for (const f of files) {
    const code = fs
      .readFileSync(f, "utf8")
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");
    expect(code, f).not.toMatch(banned);
  }
});
