// Engine of the YAML watchdog script (M5 T12, docs/M5_design.md 4.8, D-096 decisions 11, 12, 42;
// NFR-006). scripts/watchdog/run.mjs bundles this file (like the arena CLIs) and calls it, so the
// direct "minimal review" uses the app's own renderer and send core (one renderer, one email key
// `review:<d>`, one idempotency key). Nothing here reads a secret except through `env`; nothing
// prints. Tests inject the database and the mock provider.
import type { Client } from "@libsql/client";
import { scriptDb } from "@/lib/db/scriptClient.mjs";
import { emailKeys, melbourneDate } from "@/lib/email/keys";
import {
  guardRecipient,
  ownerAddress,
  type EmailEnvVars,
  type EmailProvider,
} from "@/lib/email/provider";
import { RESEND_FROM } from "@/lib/email/resend";
import { selectProvider } from "@/lib/email/select";
import { sendEmail, type SendOutcome } from "@/lib/email/send";
import { notifyIncident } from "@/lib/incidents/notify";
import { readEmailSwitch } from "@/lib/email/switch";
import { renderIncident } from "@/lib/email/templates/notices";
import type { ReviewFacts } from "@/lib/email/templates/review";
import { HOME_CURRENCY } from "@/lib/market/homeMarket.mjs";
import { HOME_MARKET } from "@/lib/market/profileCore.mjs";
import { nightGate } from "@/lib/picks/nightGate";
import { familyNames } from "@/lib/review/names";
import {
  HEARTBEAT_EVENING_JOB,
  HEARTBEAT_MORNING_JOB,
  KIND_EVENING_HEARTBEAT_MISSING,
  WORKER_CLOCK_JOB,
} from "@/lib/heartbeat/state";

export { melbourneDate, emailKeys };

export type WatchdogSlot = "2040" | "2150" | "manual";
/** D-1932: the Vercel heartbeats alert too; they depend on neither the Worker nor the database. */
export type DbDownSlot = WatchdogSlot | "morning" | "evening";
export const SLOTS: readonly WatchdogSlot[] = ["2040", "2150", "manual"];

export interface Problem {
  /** Short stable kind; part of the incident email key. */
  kind: string;
  summary: string;
  impact: string;
  fix: string;
}

export function openDb(env: EmailEnvVars): Client {
  return scriptDb({ url: env.TURSO_MAIN_URL ?? "", token: env.TURSO_MAIN_TOKEN }); // D-1123
}

/** True when the database answers a trivial query. */
export async function probeDb(db: Pick<Client, "execute">): Promise<boolean> {
  try {
    await db.execute("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

/**
 * D-1932: why the database does not answer, or null when it does. `blocked` = the provider refuses reads because the
 * plan's monthly allowance is used up (nothing recovers before the reset on the 1st, UTC). Anything else must fail
 * `tries` times in a row before it counts, so one dropped request never pages the Owner.
 */
export async function dbFault(
  db: () => Pick<Client, "execute">,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  tries = 3, // threshold-ok: one dropped request is not an outage
): Promise<"blocked" | "unreachable" | null> {
  for (let i = 1; ; i += 1) {
    try {
      // rows-ok: one key lookup; a bare SELECT 1 reads no row and could pass while reads are blocked
      await db().execute("SELECT value_json FROM worker_state WHERE key = 'dispatch_enabled'");
      return null;
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      if (code === "BLOCKED" || (e instanceof Error && /reads are blocked/i.test(e.message)))
        return "blocked";
      if (i >= tries) return "unreachable";
      await sleep(2_000 * i); // threshold-ok: growing pause between tries
    }
  }
}

/** Status of the email record `review:<d>` (null = no row). Throws on a database error. */
export async function reviewStatus(db: Pick<Client, "execute">, d: string): Promise<string | null> {
  const r = await db.execute({
    sql: "SELECT status FROM email_message WHERE email_key = ?",
    args: [emailKeys.review(d)],
  });
  return r.rows.length ? String(r.rows[0].status) : null;
}

const MICRO_PER_CENT = 10_000;

/**
 * Minimal review facts from the last completed data for d (NFR-006): live E-executions' NAV and
 * the change from their previous NAV row. Best effort: a missing table or row gives an empty list
 * ("No execution data available"); this never throws.
 */
export async function minimalReviewFacts(
  db: Pick<Client, "execute">,
  env: EmailEnvVars,
  d: string,
  reason: string,
  problems: Problem[],
): Promise<Omit<ReviewFacts, "env" | "appUrl">> {
  let executions: ReviewFacts["executions"] = [];
  try {
    const r = await db.execute({
      sql: `SELECT c.execution_id AS id, e.family AS family, e.variant AS variant, n.nav_micro AS nav,
                   (SELECT p.nav_micro FROM nav_daily p
                     WHERE p.cohort_id = n.cohort_id AND p.d < n.d ORDER BY p.d DESC LIMIT 1) AS prev,
                   c.seed_micro AS seed
            FROM nav_daily n JOIN cohort c ON c.id = n.cohort_id JOIN execution e ON e.id = c.execution_id
            WHERE n.d = ? AND c.control_idx IS NULL AND c.live = 1
            ORDER BY c.execution_id`,
      args: [d],
    });
    // D-922: the minimal review names the strategies too (no execution codes on a review)
    const names = await familyNames(db).catch(() => ({}) as Record<string, string>);
    executions = r.rows.map((x) => {
      const nav = Number(x.nav);
      const base = x.prev === null ? Number(x.seed) : Number(x.prev);
      return {
        id: String(x.id),
        label: String(x.id),
        name: names[String(x.family)] ?? undefined,
        variant: String(x.variant) === "L" ? ("L" as const) : ("U" as const),
        currency: HOME_CURRENCY,
        navCents: Math.round(nav / MICRO_PER_CENT),
        dayPlCents: Math.round((nav - base) / MICRO_PER_CENT),
        progressPct: 0,
        distanceToTargetCents: 0,
        realisedCents: 0,
        unrealisedCents: 0,
        costsCents: 0,
        sleevePlCents: 0,
        sleeve: "none" as const,
        path: `/executions/${String(x.id)}`,
      };
    });
  } catch {
    executions = [];
  }
  void env;
  return {
    variant: "minimal",
    date: d,
    minimalReason: reason,
    arenaActive: executions.length > 0,
    executions,
    scorecard: {
      healthyComponents: 0,
      totalComponents: 0,
      attention: problems.map((p) => ({
        name: p.kind,
        status: "attention" as const,
        daysOpen: 0,
        fix: p.fix,
      })),
    },
    orders: [],
    narrative: null,
    stats: null,
    alerts: [],
    breakerHits: [],
    health: [],
    suppressedEmails: 0,
  };
}

export interface FallbackDeps {
  db: Pick<Client, "execute">;
  env: EmailEnvVars;
  now?: () => Date;
  provider?: EmailProvider;
}

/**
 * The direct minimal review: same email key `review:<d>` as the route's, claimed in the database
 * before sending, so a review the route already sent is a `duplicate` and never a second email.
 */
export function sendFallbackReview(
  deps: FallbackDeps,
  d: string,
  reason: string,
  problems: Problem[] = [],
): Promise<SendOutcome> {
  return minimalReviewFacts(deps.db, deps.env, d, reason, problems).then((facts) =>
    sendEmail(
      { db: deps.db, env: deps.env, now: deps.now, provider: deps.provider },
      "review",
      emailKeys.review(d),
      facts,
      { watchdogFallback: true },
    ),
  );
}

const when = new Intl.DateTimeFormat("en-AU", {
  timeZone: "Australia/Melbourne",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZoneName: "short",
});

/** Pre-formatted Melbourne time for an email ("19 Oct, 20:40 AEDT"). */
export const melbourneStamp = (at: Date): string => when.format(at);

/**
 * "Database unreachable" (NFR-006 l.15): at most one email per run and slot, sent straight through
 * the provider because no claim can be made. The Resend Idempotency-Key `<env>:dbdown:<d>:<slot>`
 * is the only de-duplication. Returns "sent" | "skipped" (no recipient, provider or URL) | "failed".
 */
export async function sendDbDown(
  env: EmailEnvVars,
  slot: DbDownSlot,
  now: Date,
  provider?: EmailProvider,
  fault: "blocked" | "unreachable" = "unreachable",
): Promise<"sent" | "skipped" | "failed"> {
  const owner = ownerAddress(env);
  const appUrl = (env.APP_BASE_URL ?? "").trim();
  const inner = provider ?? selectProvider(env);
  if (!owner || !/^https?:\/\//.test(appUrl) || inner.name === "null") return "skipped";
  const d = melbourneDate(now);
  const out = renderIncident({
    env: "production",
    appUrl,
    incidentId: `dbdown:${d}:${slot}`,
    event: "open",
    severity: "S1",
    component: "Database",
    summary:
      fault === "blocked"
        ? "The database refuses reads: the monthly free allowance is used up"
        : "Database unreachable",
    since: melbourneStamp(now),
    impact:
      fault === "blocked"
        ? "Nothing runs: no prices, no signals, no picks and no sign-in until the allowance resets on the 1st (UTC)."
        : "The watchdog could not read the database, so de-duplication and the review check are unavailable. Only heartbeat and watchdog runs alert in this state.",
    fix:
      fault === "blocked"
        ? "Open the Turso dashboard, Usage. Upgrade the plan for this month to start again at once, or wait for the reset."
        : "Check the Turso status page and the database in the Turso dashboard, then re-run the watchdog.",
    fixPath: "/system-health",
  });
  try {
    const res = await guardRecipient(inner, owner).send({
      from: RESEND_FROM,
      to: owner,
      subject: out.subject,
      html: out.html,
      text: out.text,
      idempotencyKey: `production:${emailKeys.dbdown(d, slot)}`,
    });
    return res.outcome === "accepted" ? "sent" : "failed";
  } catch {
    return "failed";
  }
}

/**
 * R3-I3 (D-818): the GitHub watchdog's own "the heartbeat did not run" check, independent of Vercel. At 21:50
 * there must be a finished (`final`) evening record for last night or a finished morning record for today;
 * if there is neither, the Vercel cron has stopped (both heartbeats) and nothing in the app can say so. Opens
 * the same stable kind as the morning look-back (D-802), so the incident is de-duplicated. Armed only once
 * the system has history older than last night (a heartbeat or the Worker clock on an earlier date), so the
 * first day after go-live is silent. Throws on a database error like the other checks.
 */
export async function heartbeatGone(
  db: Pick<Client, "execute">,
  d: string,
): Promise<Problem | null> {
  const prev = new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const recent = await db.execute({
    sql: `SELECT 1 FROM run_record
          WHERE concurrency_key IN (?, ?) AND json_extract(details_json, '$.final') = 1 LIMIT 1`,
    args: [`${HEARTBEAT_EVENING_JOB}:${prev}`, `${HEARTBEAT_MORNING_JOB}:${d}`],
  });
  if (recent.rows.length > 0) return null;
  const history = await db.execute({
    sql: `SELECT 1 FROM run_record
          WHERE (job IN (?, ?) OR job = ?) AND substr(concurrency_key, -10) < ? LIMIT 1`,
    args: [HEARTBEAT_EVENING_JOB, HEARTBEAT_MORNING_JOB, WORKER_CLOCK_JOB, prev],
  });
  if (history.rows.length === 0) return null;
  return {
    kind: KIND_EVENING_HEARTBEAT_MISSING,
    summary: `No heartbeat finished since the evening of ${prev}`,
    impact:
      "Neither the evening heartbeat of last night nor the morning heartbeat of today finished: the Vercel cron may have stopped, so the app's own checks are not running.",
    fix: "Open the Vercel project, Cron Jobs, and check the entries and the last runs; then call the heartbeat route once by hand.",
  };
}

/**
 * D-1915 (key picks_health_gate): the one line about a night that is not verified. Null when the key is off, or the
 * latest night is complete or reduced.
 */
export async function nightNotVerified(
  db: Pick<Client, "execute">,
  now: Date,
): Promise<Problem | null> {
  const night = await nightGate(db, { market: HOME_MARKET, now: now.toISOString() });
  if (night === null || night.state !== "failed") return null;
  return {
    kind: "night_unverified",
    summary: `Tonight's picks are not verified (${night.d}): ${night.reasons.join("; ")}`,
    impact: "No parcels are shown and no pick alert is raised until a complete night.",
    fix: "Open System Health, find the step that failed for that night, and run it again.",
  };
}

/**
 * Checks after the review step. Read-only. `reviewExpected` follows the production switch: a
 * review is expected in `full` mode or on the one-off test date; otherwise its absence is by design.
 * Throws on a database error (the caller treats that as "database unreachable").
 */
export async function runChecks(
  db: Pick<Client, "execute">,
  d: string,
  slot: WatchdogSlot,
  now: Date = new Date(),
): Promise<Problem[]> {
  const problems: Problem[] = [];
  const clock = await db.execute({
    sql: "SELECT 1 FROM run_record WHERE job = ? AND concurrency_key LIKE ? LIMIT 1",
    args: [WORKER_CLOCK_JOB, `%:${d}`],
  });
  if (!clock.rows.length) {
    problems.push({
      kind: "worker_blind",
      summary: "The Worker has not run today",
      impact: "No scheduled work is being dispatched.",
      fix: "Check the Cloudflare Worker and its cron trigger.",
    });
  }
  const sw = await readEmailSwitch(db, d);
  const expected = sw.mode === "full" || sw.reviewTestDate === d;
  if (expected && (await reviewStatus(db, d)) !== "sent") {
    problems.push({
      kind: "review_missing",
      summary: "No Evening Review email was sent",
      impact: "The Owner has no review for today by email.",
      fix: "Open System Health, find the review run and email record, then re-run the watchdog.",
    });
  }
  const night = await nightNotVerified(db, now);
  if (night) problems.push(night);
  if (slot === "2150") {
    const gone = await heartbeatGone(db, d);
    if (gone) problems.push(gone);
    const open = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM incident
            WHERE resolved_at IS NULL AND severity IN ('S1','S2') AND at >= ?`,
      args: [new Date(Date.parse(`${d}T00:00:00Z`) - 12 * 3_600_000).toISOString()],
    });
    if (Number(open.rows[0]?.n ?? 0) > 0) {
      problems.push({
        kind: "incident_open",
        summary: "An incident opened today is still open",
        impact: "NFR-006: the 21:50 run fails while a new incident stays unresolved.",
        fix: "Open System Health, handle the incident and close it.",
      });
    }
  }
  return problems;
}

/**
 * V1-I2 (D-772): a problem goes through the one door every incident writer uses (`notifyIncident`):
 * ONE open incident per stable kind (`worker_blind`, `review_missing`), the same rows the heartbeat
 * opens, so the 20:40 run, the 21:50 run and the heartbeat page the Owner once, and a repeat is a
 * duplicate that sends nothing. `incident_open` ("an incident opened today is still open") is NOT an
 * incident of its own: it only fails the run (NFR-006), so GitHub's failure email is its one alert.
 */
export async function sendProblemEmail(
  deps: FallbackDeps,
  d: string,
  slot: WatchdogSlot,
  p: Problem,
  now: Date,
): Promise<{ status: string }> {
  if (p.kind === "incident_open")
    return { status: "not sent (the open incident is already paged)" };
  const r = await notifyIncident(
    { db: deps.db, env: deps.env, now: () => now, provider: deps.provider },
    p.kind,
    "S2",
    {
      summary: p.summary,
      impact: p.impact,
      fix: p.fix,
      fixPath: "/health",
      component: "Watchdog",
      detail: { source: "watchdog", slot, d },
    },
  );
  return { status: r.email ?? (r.opened ? "recorded" : "already open") };
}
