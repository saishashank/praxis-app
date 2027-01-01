// @vitest-environment node
// D-1901: a night whose Cortex stage failed (no Cortex night saved) fails the signals job: exit 1 and a
// `failed (cortex stage …)` line, while batch 3 still runs after it. A night without the flag exits 0.
import { createClient, type Client } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadMigrations, migrateUp } from "@/lib/db/migrate-core.mjs";
import { signalsMain } from "@/lib/arena/cli";
import { cleanupTempDbs, MIGRATIONS, tempDbUrl, track } from "../db/helpers";

const zeroStats = {
  cohorts: 0,
  signals: 0,
  orders: 0,
  rejected: 0,
  exits: 0,
  stopLevels: 0,
  controls: 0,
  skips: 0,
  ledger: null,
  statRows: 0,
  invariantViolations: 0,
  killLooks: 0,
  killTriggered: 0,
  evidenceRows: 0,
};

const state = { cortexFailed: false, reviewed: 0 };

vi.mock("@/lib/agents/batch2b", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agents/batch2b")>()),
  signalsDay: vi.fn(async (_db: Client, o: { d: string }) => ({
    market: "AU",
    d: o.d,
    status: state.cortexFailed ? "degraded" : "success",
    reason: state.cortexFailed ? "cortex_failed" : null,
    partial: false,
    stats: zeroStats,
    ...(state.cortexFailed
      ? { cortexFailed: true, cortexNote: "TypeError(fetch failed)[ECONNRESET]" }
      : {}),
  })),
}));

vi.mock("@/lib/agents/batch3", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agents/batch3")>()),
  reviewDay: vi.fn(async (_db: Client, o: { d: string }) => {
    state.reviewed += 1;
    return { market: "AU", d: o.d, status: "success", reason: null, stats: zeroStats };
  }),
}));

afterEach(cleanupTempDbs);

const NOW = Date.parse("2026-10-20T08:00:00.000Z");
const D = "2026-10-20";

async function run(cortexFailed: boolean): Promise<{ code: number; lines: string[] }> {
  state.cortexFailed = cortexFailed;
  state.reviewed = 0;
  const url = tempDbUrl();
  const db = track(createClient({ url }));
  await migrateUp(db, await loadMigrations(MIGRATIONS("main")));
  await db.execute("UPDATE market SET mode = 'data_only' WHERE code = 'AU'");
  const lines: string[] = [];
  const code = await signalsMain(
    ["--date", D, "--phase", "core"],
    { TURSO_MAIN_URL: url },
    {
      nowMs: () => NOW,
      out: (s) => lines.push(s),
      sleep: async () => {},
      openDb: (u) => createClient({ url: u, intMode: "bigint" }),
    },
  );
  return { code, lines };
}

describe("a failed Cortex stage fails the signals job (D-1901)", () => {
  it("exits 1 with a failed line, and batch 3 still runs", async () => {
    const r = await run(true);
    expect(r.code).toBe(1);
    expect(r.lines).toContain(
      "arena-2b AU 2026-10-20: failed (cortex stage: no Cortex night saved) error=TypeError(fetch failed)[ECONNRESET]",
    );
    expect(state.reviewed).toBe(1);
  });

  it("a night with its Cortex night saved exits 0", async () => {
    const r = await run(false);
    expect(r.code).toBe(0);
    expect(r.lines.some((l) => l.includes("cortex stage: no Cortex night saved"))).toBe(false);
  });
});
