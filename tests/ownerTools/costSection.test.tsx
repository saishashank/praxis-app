// D-1920: the cost section of /trades from a real temporary database: hidden with the key off (the page as before), shown
// with it on; the report reads the logged fills, their notes and the opening prices. Synthetic data only.
import { cleanup, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanupTempDbs } from "../db/helpers";
import { ENV } from "../auth/helpers";
import { envOf, fullWorld, type World } from "../loaders/world";
import type { LoaderEnv } from "@/lib/ui/loaders/shell";
import { setConfig } from "@/lib/config/store";
import { invalidateConfigCache } from "@/lib/config/runtime";
import { loadCostReport } from "@/lib/ownerTools/tradeLog/costReport";
import { appendTrades } from "@/lib/ownerTools/tradeLog/store";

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

import TradesPage from "@/app/(app)/(owner-tools)/trades/page";

const NOW = "2026-10-01T00:00:00.000Z";
const key = async (name: string, value: unknown) => {
  await setConfig(world.main, { key: name, value, userId: null, reason: "test", now: NOW });
  invalidateConfigCache();
};

beforeAll(async () => {
  Object.assign(process.env, ENV, { OWNER_EMAIL: "owner@example.test" });
  world = await fullWorld();
  owner.id = world.ids.owner;
  env = envOf(world, "owner");
  await key("owner_real_money_tools", "on");
  for (const [d, o] of [
    ["2026-10-19", 9.8],
    ["2026-10-20", 10.1],
    ["2026-10-21", 10.3],
  ] as const) {
    await world.main.execute({
      sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
            VALUES ('AU', 'ZZQQ', ?, ?, 11, 9, 10, 1000, 'test', ?, ?)`,
      args: [d, o, NOW, NOW],
    });
  }
  const buy = {
    market: "AU",
    code: "ZZQQ",
    side: "buy" as const,
    d: "2026-10-20",
    qty: 100,
    priceMicro: 10_100_000n,
    feesMicro: 1_000_000n,
    note: "#open bid=10.09 ask=10.11",
  };
  await appendTrades(world.main, [buy], "typed", "owner@example.test", new Date(NOW), null);
}, 60_000);
afterAll(cleanupTempDbs);
afterEach(cleanup);

describe("cost report", () => {
  it("is absent while the key is off", async () => {
    await key("owner_cost_report", 0);
    render(await TradesPage());
    expect(screen.queryByTestId("cost-section")).toBeNull();
  });

  it("shows the fee table and what the fills show, never that cost is measured", async () => {
    await key("owner_cost_report", 1);
    render(await TradesPage());
    expect(screen.getByTestId("fee-table")).toHaveTextContent("A$500");
    expect(screen.getByTestId("cost-fees")).toHaveTextContent("1 of 1");
    expect(screen.getByTestId("cost-match")).toHaveTextContent("Calculated, not yet measured.");
    expect(screen.getByTestId("cost-spread")).toHaveTextContent("1 of 20 quoted fills");
    expect(document.body.textContent!.toLowerCase()).not.toContain("cost measured");
  });

  it("counts tagged buys from the pre-registration date and reads the neighbouring opens", async () => {
    const r = await loadCostReport(world.main, "AU", "2026-10-01");
    expect([r.match.n, r.match.matched, r.match.placeboMax]).toEqual([1, 1, 0]);
    expect((await loadCostReport(world.main, "AU", null)).match.n).toBe(0);
  });
});
