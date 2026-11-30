// @vitest-environment node
// D-1873: the opt-in pre-open e-mail. Off by default per user; when on, ONE mail per user per day listing the picks
// still waiting to be bought and, for the watch list, price-sensitive announcements after the cut-off; it goes through
// the one sender, so the production switch, the mock provider and the caps apply. Synthetic data, mock provider only.
import type { Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runPreopenDigest } from "@/lib/email/preopenDigest";
import { createMockProvider, type MockProvider } from "@/lib/email/mock";
import { setConfig } from "@/lib/config/store";
import { cleanupTempDbs, freshDb } from "../db/helpers";

afterEach(cleanupTempDbs);

const ENV = {
  EMAIL_PROVIDER: "mock",
  OWNER_EMAIL: "owner@example.test",
  APP_BASE_URL: "https://praxis.example.test",
  PII_HASH_KEY: "k".repeat(64),
  PRAXIS_ENV: "production",
} as Record<string, string | undefined>;
const PUB = "2026-11-11"; // Wed: the evening the picks were published
const THU = "2026-11-12"; // Thu: a trading day
const SAT = "2026-11-14";
const SHA = "a".repeat(64);

let db: Client;
let auth: Client;
let mock: MockProvider;

const run = (d = THU) =>
  runPreopenDigest(
    {
      db,
      auth,
      env: ENV,
      provider: mock,
      now: () => new Date(`${d}T21:00:00Z`),
      sleep: async () => {},
    },
    d,
  );

const user = async (id: number, pref: "on" | "off" | null) => {
  await auth.execute({
    sql: "INSERT INTO app_user (id, email, role, status, created_at, updated_at) VALUES (?, ?, 'viewer', 'active', 't', 't')",
    args: [id, `u${id}@example.test`],
  });
  if (pref !== null) {
    await auth.execute({
      sql: "INSERT INTO user_preference (user_id, prefs_json, updated_at) VALUES (?, ?, 't')",
      args: [id, JSON.stringify({ preopen_digest: pref })],
    });
  }
};
const pick = async (rank: number, code: string, state: string, withdrawn = false) => {
  await db.execute({
    sql: `INSERT INTO pick (market, d, profile, rank, code, family, tier, rule_version, signal_id, label,
            reference_micro, buy_max_micro, valid_until_d, stop_micro, aim_micro, n_similar, size_micro,
            risk_micro, factors_json, based_on_json, pick_sha, created_at)
          VALUES ('AU', ?, 'balanced', ?, ?, 'F1', 'U1', 'F1.v1', ?, 'UNVALIDATED', 10000000, 10050000, '2026-11-20',
            9200000, 11000000, 50, 2000000000, 100000000, '[]', '[]', ?, ?)`,
    args: [PUB, rank, code, `sig-${code}`, SHA, `${PUB}T07:10:00.000Z`],
  });
  await db.execute({
    sql: `INSERT INTO pick_outcome (market, d, profile, rank, kind, code, published_sha, state, updated_d)
          VALUES ('AU', ?, 'balanced', ?, 'pick', ?, ?, 'waiting', ?)`,
    args: [PUB, rank, code, SHA, PUB],
  });
  if (state === "bought") {
    await db.execute({
      sql: `UPDATE pick_outcome SET state = 'bought', entry_d = ?, entry_micro = 10000000, updated_d = ?
            WHERE rank = ? AND kind = 'pick'`,
      args: [THU, THU, rank],
    });
  }
  if (withdrawn) {
    await db.execute({
      sql: `INSERT INTO pick_check (market, d, profile, rank, night_d, valid, reason, checked_at)
            VALUES ('AU', ?, 'balanced', ?, ?, 0, 'regime', ?)`,
      args: [PUB, rank, THU, `${PUB}T10:00:00.000Z`],
    });
  }
};
const announce = (id: string, code: string, at: string, title: string, sensitive: 0 | 1) =>
  db.execute({
    sql: `INSERT INTO announcement (market, code, ann_id, published_at, ingested_at, price_sensitive, title, source)
          VALUES ('AU', ?, ?, ?, ?, ?, ?, 'asx_test')`,
    args: [code, id, at, at, sensitive, title],
  });
const watch = (userId: number, code: string) =>
  auth.execute({
    sql: "INSERT INTO user_watchlist (user_id, market, code, added_at) VALUES (?, 'AU', ?, 't')",
    args: [userId, code],
  });
const emailMode = (m: string) =>
  db.execute({
    sql: `INSERT INTO worker_state (key, value_json, updated_at) VALUES ('email_mode', ?, 't')
          ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`,
    args: [JSON.stringify(m)],
  });

beforeEach(async () => {
  db = await freshDb("main");
  auth = await freshDb("auth");
  mock = createMockProvider();
  await db.execute("UPDATE market SET mode = 'full' WHERE code = 'AU'");
  await emailMode("full");
  await pick(1, "ZZWAIT", "waiting");
});

describe("D-1873 pre-open e-mail", () => {
  it("is off by default: a user with no choice, or an explicit off, gets nothing", async () => {
    await user(1, null);
    await user(2, "off");
    expect(await run()).toEqual({ status: "skipped", reason: "no_users" });
    expect(mock.outbox).toHaveLength(0);
  });

  it("when on: one mail with the waiting pick, once per user per day", async () => {
    await user(1, "on");
    expect(await run()).toMatchObject({ status: "done", users: 1, sent: 1 });
    expect(mock.outbox).toHaveLength(1);
    const m = mock.outbox[0]!;
    expect(m.subject).toContain("Before the open");
    expect(m.subject).toContain("1 pick waiting to be bought");
    expect(m.text).toContain("ZZWAIT");
    expect(m.text).toContain("A$10.050");
    // a second run of the same morning claims nothing new
    expect(await run()).toMatchObject({ status: "done", sent: 0, duplicate: 1 });
    expect(mock.outbox).toHaveLength(1);
    const rows = await db.execute("SELECT email_key, kind, slot FROM email_message");
    expect(rows.rows.map((r) => [r.email_key, r.kind, r.slot])).toEqual([
      ["pickdg:pre1:2026-11-12", "pick_digest", "pool"],
    ]);
  });

  it("lists only picks still waiting: a bought or withdrawn pick is left out", async () => {
    await pick(2, "ZZBOUGHT", "bought");
    await pick(3, "ZZGONE", "waiting", true);
    await user(1, "on");
    await run();
    const t = mock.outbox[0]!.text;
    expect(t).toContain("ZZWAIT");
    expect(t).not.toContain("ZZBOUGHT");
    expect(t).not.toContain("ZZGONE");
  });

  it("adds price-sensitive announcements after the cut-off, on the watch list only", async () => {
    await user(1, "on");
    await user(2, "on");
    await watch(1, "ZZA");
    await announce("1", "ZZA", "2026-11-11T09:00:00Z", "ZZA trading halt", 1); // 20:00 Wed, after the cut-off
    await announce("2", "ZZA", "2026-11-11T05:00:00Z", "ZZA before the cut-off", 1); // 16:00 Wed
    await announce("3", "ZZA", "2026-11-11T09:30:00Z", "ZZA routine notice", 0);
    await announce("4", "ZZB", "2026-11-11T09:00:00Z", "ZZB not watched", 1);
    expect(await run()).toMatchObject({ status: "done", users: 2, sent: 2 });
    const [one, two] = mock.outbox;
    expect(one!.text).toContain("ZZA trading halt");
    expect(one!.text).not.toContain("before the cut-off");
    expect(one!.text).not.toContain("routine notice");
    expect(one!.text).not.toContain("ZZB");
    expect(two!.text).not.toContain("ZZA trading halt"); // user 2 watches nothing
  });

  it("sends nothing when there is nothing to say", async () => {
    await db.execute("UPDATE pick_outcome SET state = 'missed'");
    await user(1, "on");
    expect(await run()).toMatchObject({ status: "done", sent: 0, empty: 1 });
    expect(mock.outbox).toHaveLength(0);
  });

  it("skips a non-trading day and a data-only market", async () => {
    await user(1, "on");
    expect(await run(SAT)).toEqual({ status: "skipped", reason: "non_trading" });
    await db.execute("UPDATE market SET mode = 'data_only' WHERE code = 'AU'");
    expect(await run()).toEqual({ status: "skipped", reason: "not_active" });
    expect(mock.outbox).toHaveLength(0);
  });

  it("respects the production switch (email_mode off) and a missing auth database", async () => {
    await user(1, "on");
    await emailMode("off");
    expect(await run()).toMatchObject({ status: "done", sent: 0, suppressed: 1 });
    expect(mock.outbox).toHaveLength(0);
    expect(
      await runPreopenDigest({ db, env: ENV, provider: mock, now: () => new Date() }, THU),
    ).toEqual({ status: "skipped", reason: "no_auth" });
  });

  it("respects the pick e-mail cap: at the cap the mail is recorded as capped, not sent", async () => {
    await user(1, "on");
    await setConfig(db, {
      key: "pick_alert_emails_per_day",
      value: 0,
      userId: null,
      now: "2026-11-01T00:00:00.000Z",
    });
    expect(await run()).toMatchObject({ status: "done", sent: 0, suppressed: 1 });
    expect(mock.outbox).toHaveLength(0);
    const r = await db.execute(
      "SELECT status FROM email_message WHERE email_key LIKE 'pickdg:pre1:%'",
    );
    expect(r.rows.map((x) => x.status)).toEqual(["suppressed_cap"]);
  });

  it("a revoked user gets nothing even with the switch on", async () => {
    await user(1, "on");
    await auth.execute("UPDATE app_user SET status = 'revoked', revoked_at = 't' WHERE id = 1");
    expect(await run()).toEqual({ status: "skipped", reason: "no_users" });
  });
});
