// D-1927 (design acceptance 16): the proven-angles pages at phone width, on a complete night (a parcel shows) and then on a
// deliberately broken one (stale company list, partial signals). The gates are the main product: the red banner shows on every pick outlet and
// no parcel is shown. Lane: rich with E2E_STATES="all,owner-tools-on". Synthetic data only.
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { axeViolations, expectNoHorizontalScroll, signIn } from "./helpers";
import { openLocalDb } from "./localDb";
import { addDays, isWeekend } from "../src/lib/data/calendar";
import { readNightHealth } from "../src/lib/picks/nightHealth";
import { requireScenario } from "./support/requireScenario";

requireScenario(
  "rich",
  'run it in the rich lane: E2E_SCENARIO=rich E2E_STATES="all,owner-tools-on"',
);

const KEYS = [
  "proof_wording_ledger_only",
  "picks_health_gate",
  "owner_pick_checks_card",
  "proof_status_page",
  "owner_cost_report",
  "picks_risk_range_show",
  "picks_liquidity_fit_show",
  "picks_regime_text_show",
];
const SHOTS = process.env.PA_SHOTS_DIR;

test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
test.describe.configure({ mode: "serial" });

const mainDb = () => openLocalDb(process.env.TURSO_MAIN_URL!);

async function setKeys(value: number): Promise<void> {
  const db = await mainDb();
  for (const key of KEYS)
    await db.execute({
      sql: `INSERT INTO config_version (key, scope, value_json, previous_json, changed_by_user_id, changed_at, reason)
            VALUES (?, 'global', ?, NULL, NULL, ?, 'e2e broken night')`,
      args: [key, String(value), new Date().toISOString()],
    });
  db.close();
}

/** Stores the health and the second calculation of the last ten calendar days, so the closed session is always covered. */
async function storeNights(codes: readonly string[]): Promise<void> {
  const db = await mainDb();
  await db.execute("DELETE FROM run_record WHERE job IN ('picks-health', 'picks-parity')");
  for (let back = 0; back < 10; back++) {
    const now = new Date(Date.now() - back * 86_400_000).toISOString();
    const d = now.slice(0, 10);
    const state = codes.length === 0 ? "complete" : "failed";
    for (const [job, details] of [
      ["picks-health", { d, state, codes, bars: 450 }],
      ["picks-parity", { d, ok: true, checked: 5, mismatched: 0 }],
    ] as const)
      await db.execute({
        sql: `INSERT INTO run_record (job, market, concurrency_key, scheduled_for, started_at, ended_at, status, items_processed, details_json)
              VALUES (?, 'AU', ?, ?, ?, ?, 'success', 1, ?)`,
        args: [job, `${job}:AU:${d}`, d, now, now, JSON.stringify(details)],
      });
  }
  db.close();
}

const CODE = "ZZPA";

/**
 * One pick on the last closed session with 90 weekdays of prices and a universe row, and no later pick: the night a parcel
 * must show on, so its absence on the broken night means something. Runs last in its lane: the later picks are removed.
 */
async function plantPick(): Promise<void> {
  const db = await mainDb();
  const now = new Date().toISOString();
  const { d } = await readNightHealth(db, { market: "AU", now });
  const t = await db.execute(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'pick' AND sql LIKE '%DELETE%'",
  );
  for (const x of t.rows) await db.execute(`DROP TRIGGER ${String(x.name)}`);
  await db.execute({ sql: "DELETE FROM pick WHERE market = 'AU' AND d >= ?", args: [d] });
  await db.execute({
    sql: `INSERT INTO instrument (market, code, name, listed_on, last_price, last_price_d)
          VALUES ('AU', ?, 'ZZ Proven Angles Ltd', '2020-01-02', 10, ?)`,
    args: [CODE, d],
  });
  for (let i = 0, day = d; i < 90; day = addDays(day, -1)) {
    if (isWeekend(day)) continue;
    const c = i % 2 === 0 ? 10 : 10.2;
    await db.execute({
      sql: `INSERT INTO price_bar (market, code, d, o, h, l, c, volume, source, published_at, ingested_at)
            VALUES ('AU', ?, ?, ?, ?, ?, ?, 500000, 'test', ?, ?)`,
      args: [CODE, day, c, c, c, c, `${day}T06:00:00.000Z`, `${day}T06:05:00.000Z`],
    });
    i += 1;
  }
  await db.execute({
    sql: `INSERT INTO universe_snapshot (market, d, code, status, tier, adv, halted)
          VALUES ('AU', ?, ?, 'active', 'U1', 5000000, 0)`,
    args: [d, CODE],
  });
  await db.execute({
    sql: `INSERT INTO pick (market, d, profile, rank, code, family, tier, rule_version, signal_id, label,
            reference_micro, buy_max_micro, valid_until_d, stop_micro, aim_micro, n_similar, bad_ppm, typical_ppm,
            good_ppm, time_frame_sessions, size_micro, risk_micro, factors_json, based_on_json, pick_sha, created_at)
          VALUES ('AU', ?, 'balanced', 1, ?, 'F1', 'U1', 'F1.v1', 'e2e-pa-signal', 'UNVALIDATED', 10000000,
            10050000, ?, 9200000, 11000000, 50, -60000, 20000, 110000, 10, 1000000000, 100000000, '[]', '[]', ?, ?)`,
    args: [d, CODE, addDays(d, 3), "b".repeat(64), now],
  });
  db.close();
}

/** Form controls whose right edge is off the screen; the page itself does not scroll sideways, so that check misses them. */
const clipped = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("input, select, textarea, button")]
      .filter((e) => {
        if (e.getBoundingClientRect().right <= window.innerWidth + 1) return false;
        for (let p = e.parentElement; p; p = p.parentElement)
          if (/auto|scroll/.test(getComputedStyle(p).overflowX)) return false;
        return true;
      })
      .map((e) => e.getAttribute("name") ?? e.textContent),
  );

async function shot(page: Page, name: string): Promise<void> {
  await expectNoHorizontalScroll(page);
  expect(await clipped(page), name).toEqual([]);
  expect(await axeViolations(page), name).toEqual([]);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

test.beforeAll(async () => {
  await plantPick();
  await setKeys(1);
});
test.afterAll(async () => {
  await setKeys(0);
  const db = await mainDb();
  await db.execute("DELETE FROM run_record WHERE job IN ('picks-health', 'picks-parity')");
  db.close();
});

test("a complete night: no red banner, every card starts with the profit line", async ({
  context,
  page,
}) => {
  await storeNights([]);
  await signIn(context, "owner");
  await page.goto("/picks");
  await expect(page.getByText(/^Night: .* complete/)).toBeVisible();
  await shot(page, "complete-night-picks");
  await page.goto("/recommendations");
  await expect(page.getByText("Tonight's picks are not verified")).toHaveCount(0);
  await page.locator('input[name="real_capital"]').fill("10000");
  await page.getByRole("button", { name: "Save amount" }).click();
  await expect(page.getByTestId("card-profit")).toHaveText("Profit: not proven.");
  await expect(page.getByTestId("buy-block")).toContainText("99 shares = A$994.95");
  await shot(page, "complete-night-recommendations");
});

test("a broken night: the red banner on both pick pages, and no parcel", async ({
  context,
  page,
}) => {
  await storeNights(["universe_missing", "signals_partial"]);
  await signIn(context, "owner");
  const banner =
    "Tonight's picks are not verified: the company list was not updated; strategies missing; shortlist only. No parcels are shown.";
  await page.goto("/picks");
  await expect(page.getByText(banner)).toBeVisible();
  await shot(page, "broken-night-picks");
  await page.goto("/recommendations");
  await expect(page.getByText(banner)).toBeVisible();
  await expect(page.getByTestId("pick-card")).toHaveCount(1);
  await expect(page.getByTestId("parcel")).toHaveCount(0);
  await expect(page.getByTestId("buy-block")).toHaveCount(0);
  await shot(page, "broken-night-recommendations");
});

test("the status page: what passed and what failed", async ({ context, page }) => {
  await signIn(context, "owner");
  await page.goto("/picks/proof");
  await expect(page.getByTestId("profit-line")).toHaveText("Profit: not proven.");
  await expect(page.getByTestId("history-lines")).toContainText("Usual 20-session swing: passed");
  await expect(page.getByText("Dividend-month timing on Australian history")).toBeVisible();
  await shot(page, "status-page");
  await page.goto("/trades");
  await shot(page, "trades");
});
