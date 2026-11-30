// D-1873: the opt-in pre-open e-mail. OFF for everyone until the user turns `preopen_digest` on in Settings >
// Alerts. On a trading day of an active market, run from the 08:00 Melbourne `morning` slot, it sends each opted-in
// user at most ONE mail (key `pickdg:pre<userId>:<d>` on the pick-digest kind, so it is claimed once per user per day):
//   - the picks still waiting to be bought (published an evening before, valid today, not withdrawn);
//   - for the user's watch list (`user_watchlist`; the app keeps no holdings), the price-sensitive announcements
//     published after the decision cut-off (config `decision_cutoff`, 18:10) of the last trading day up to 08:00.
// Nothing to say = nothing sent (no slot used). It goes through the one sender, so the production switch, the
// mock provider, the single recipient, the daily and monthly caps, the pick cap and the pool slot all apply.
// Reads per run: 1 user read and at most 1 watch-list read on the auth DB; per active market 1 picks read and
// 1 announcements read, each bounded.
import type { Client } from "@libsql/client";
import { loadCalendar } from "@/lib/arena/closeBooks";
import { addDays, isTradingDay, localToUtc } from "@/lib/data/calendar";
import { getConfig } from "@/lib/config/store";
import { enabledMarkets } from "@/lib/market/profile";
import { HOME_CUTOFF } from "@/lib/market/homeMarket.mjs";
import { OWNER_TZ } from "@/lib/market/profileCore.mjs";
import { displayName } from "@/lib/view/format";
import { recordRow } from "./caps";
import { emailKeys, melbourneDate } from "./keys";
import { pickCapRemaining, priceText } from "./pickMail";
import { emailEnvName, sendEmail, type SendContext } from "./send";
import type { PreopenAnnouncement, PreopenPick } from "./templates/preopenDigest";

type Exec = Pick<Client, "execute">;

export type PreopenCtx = SendContext & { db: Client; auth?: Exec };

export type PreopenResult =
  | { status: "skipped"; reason: "no_auth" | "not_active" | "non_trading" | "no_users" }
  | {
      status: "done";
      users: number;
      sent: number;
      duplicate: number;
      suppressed: number;
      empty: number;
      pending: number;
    };

/** Fallback of the config `decision_cutoff` (the evening cut-off the picks are frozen at, Melbourne wall clock). */
export const CUT_OFF_TIME: string = HOME_CUTOFF;
const MAX_USERS = 200; // threshold-ok: bound of one read, also the IN-list chunk size
const MAX_PICKS = 30; // threshold-ok: bound of the picks read
const MAX_ANNOUNCEMENTS = 300; // threshold-ok: bound of the announcements read
const LOOK_BACK_DAYS = 10; // threshold-ok: longest run of closed days looked back over
const HHMM = new Intl.DateTimeFormat("en-GB", {
  timeZone: OWNER_TZ,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const DAY = new Intl.DateTimeFormat("en-AU", {
  timeZone: OWNER_TZ,
  weekday: "short",
  day: "numeric",
  month: "short",
});

const label = (name: string): string =>
  name.length === 0 ? name : name.charAt(0).toUpperCase() + name.slice(1).replace(/_/g, " ");

const dayLabel = (d: string): string => DAY.format(new Date(`${d}T12:00:00Z`)).replace(/,/g, "");

type WatchedAnn = PreopenAnnouncement & { market: string };

async function waitingPicks(db: Exec, market: string, d: string): Promise<PreopenPick[]> {
  const r = await db.execute({
    sql: `SELECT p.profile, p.code, p.buy_max_micro, p.stop_micro, i.name
          FROM pick p
            JOIN pick_outcome o ON o.market = p.market AND o.d = p.d AND o.profile = p.profile
              AND o.rank = p.rank AND o.kind = 'pick'
            LEFT JOIN instrument i ON i.market = p.market AND i.code = p.code
          WHERE p.market = ? AND o.state = 'waiting' AND p.d < ? AND p.valid_until_d >= ?
            AND NOT EXISTS (SELECT 1 FROM pick_check c WHERE c.market = p.market AND c.d = p.d
              AND c.profile = p.profile AND c.rank = p.rank AND c.valid = 0)
          ORDER BY p.d DESC, p.profile, p.rank LIMIT ?`,
    args: [market, d, d, MAX_PICKS],
  });
  return r.rows.map((x) => ({
    code: String(x.code),
    name: x.name === null ? "" : displayName(String(x.name)),
    profile: label(String(x.profile)),
    buyUpTo: priceText(BigInt(String(x.buy_max_micro))),
    stop: priceText(BigInt(String(x.stop_micro))),
  }));
}

async function priceSensitive(
  db: Exec,
  market: string,
  fromIso: string,
  toIso: string,
): Promise<WatchedAnn[]> {
  const r = await db.execute({
    sql: `SELECT code, title, published_at FROM announcement
          WHERE market = ? AND price_sensitive = 1 AND published_at >= ? AND published_at < ?
          ORDER BY published_at, code LIMIT ?`,
    args: [market, fromIso, toIso, MAX_ANNOUNCEMENTS],
  });
  return r.rows.map((x) => ({
    market,
    code: String(x.code),
    title: String(x.title),
    time: HHMM.format(new Date(String(x.published_at))),
  }));
}

/** Runs the pre-open e-mails of Melbourne date `dOverride` (default: today). Never throws on a decided outcome. */
export async function runPreopenDigest(
  ctx: PreopenCtx,
  dOverride?: string,
): Promise<PreopenResult> {
  const { db, auth } = ctx;
  if (!auth) return { status: "skipped", reason: "no_auth" };
  const now = (ctx.now ?? (() => new Date()))();
  const d = dOverride ?? melbourneDate(now);

  // Active markets that trade on D (as the Morning Brief decides it).
  const active: string[] = [];
  let anyActive = false;
  const cals = new Map<string, Awaited<ReturnType<typeof loadCalendar>>>();
  for (const market of await enabledMarkets(db)) {
    const m = await db.execute({ sql: "SELECT mode FROM market WHERE code = ?", args: [market] });
    if (!m.rows.length || String(m.rows[0]!.mode) !== "full") continue;
    anyActive = true;
    const cal = await loadCalendar(db, market);
    cals.set(market, cal);
    if (isTradingDay(d, cal)) active.push(market);
  }
  if (!anyActive) return { status: "skipped", reason: "not_active" };
  if (active.length === 0) return { status: "skipped", reason: "non_trading" };

  const users = await auth.execute({
    sql: `SELECT p.user_id AS id FROM user_preference p JOIN app_user u ON u.id = p.user_id
          WHERE u.status = 'active' AND json_extract(p.prefs_json, '$.preopen_digest') = 'on'
          ORDER BY p.user_id LIMIT ?`,
    args: [MAX_USERS],
  });
  if (users.rows.length === 0) return { status: "skipped", reason: "no_users" };
  const ids = users.rows.map((x) => Number(x.id));

  const picks: PreopenPick[] = [];
  const anns: WatchedAnn[] = [];
  const to = localToUtc(d, "08:00", OWNER_TZ).toISOString();
  const cfgCut = String(await getConfig(db, "decision_cutoff" as never));
  const cutoff = /^d{2}:d{2}$/.test(cfgCut) ? cfgCut : CUT_OFF_TIME;
  for (const market of active) {
    picks.push(...(await waitingPicks(db, market, d)));
    const cal = cals.get(market)!;
    let prev = addDays(d, -1);
    for (let i = 0; i < LOOK_BACK_DAYS && !isTradingDay(prev, cal); i += 1) {
      prev = addDays(prev, -1);
    }
    const from = localToUtc(prev, cutoff, OWNER_TZ).toISOString();
    anns.push(...(await priceSensitive(db, market, from, to)));
  }
  const watch = new Map<number, Set<string>>();
  if (anns.length > 0) {
    const w = await auth.execute({
      sql: `SELECT user_id, market, code FROM user_watchlist
            WHERE user_id IN (${ids.map(() => "?").join(", ")})`,
      args: ids,
    });
    for (const x of w.rows) {
      const set = watch.get(Number(x.user_id)) ?? new Set<string>();
      set.add(`${String(x.market)}:${String(x.code)}`);
      watch.set(Number(x.user_id), set);
    }
  }

  const env = emailEnvName(ctx.env);
  const at = now.toISOString();
  const own = Number(await getConfig(db, "pick_alert_emails_per_day" as never));
  const out = { users: ids.length, sent: 0, duplicate: 0, suppressed: 0, empty: 0, pending: 0 };
  for (const id of ids) {
    const mine = anns
      .filter((a) => watch.get(id)?.has(`${a.market}:${a.code}`))
      .map(({ code, title, time }) => ({ code, title, time }));
    if (picks.length === 0 && mine.length === 0) {
      out.empty += 1;
      continue;
    }
    const key = emailKeys.pickDigest(`pre${id}`, d);
    if ((await pickCapRemaining(db, env, d)) < 1) {
      await recordRow(db, {
        key,
        kind: "pick_digest",
        env,
        d,
        slot: "pool",
        status: "suppressed_cap",
        nowIso: at,
      });
      out.suppressed += 1;
      continue;
    }
    const s = (
      await sendEmail(
        ctx,
        "pick_digest",
        key,
        { preopen: true, dayLabel: dayLabel(d), picks, announcements: mine },
        { pickCap: { own } },
      )
    ).status;
    if (s === "sent") out.sent += 1;
    else if (s === "duplicate") out.duplicate += 1;
    else if (s === "pending") out.pending += 1;
    else out.suppressed += 1;
  }
  return { status: "done", ...out };
}
