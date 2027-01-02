import { sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { URGENT_CATEGORY, type ReportCategory, type ReportRow } from "../db/schema/reports.js";
import { config } from "../config.js";
import { getRedis } from "../lib/redis.js";
import { enqueueNotification } from "./notificationEnqueue.js";
import { isSpaceReport } from "./reportPlace.js";
import { reportIsAbout } from "../lib/reports/reportAbout.js";

/**
 * Operator notification for every new report — the terms promise a look
 * within 24 hours, which only happens if someone is told.
 *
 *  1. PUSH (primary): one notification per ADMIN_PUBKEYS account through the
 *     ordinary queue → dispatcher → Expo / web-push path, so it reaches every
 *     device the admin registered. Expo and APNs see the payload in plaintext,
 *     so it carries the report id and the category only — never the reporter,
 *     the target or the note. The app fetches the rest over NIP-98
 *     (GET /admin/reports/:id). Data: { type: "report", reportId, recipient }:
 *     `recipient` is the admin account the push is for, so a phone with several
 *     accounts opens the report as the one that may read it.
 *  2. WEBHOOK (backup + written record): REPORT_WEBHOOK_URL, Discord/Slack
 *     compatible ({ content, text }). Ids and counts only — no reporter
 *     identity and no note, since the webhook lands on a third party.
 */

const WEBHOOK_TIMEOUT_MS = 5000;

const TARGET_NOUN: Record<ReportRow["targetType"], string> = {
  event: "a post",
  user: "an account",
  dm: "a private message",
  voice: "a voice room",
  track: "a track",
  album: "an album",
};

/** The reason as the report form words it; nothing for "something else". */
export const REASON: Record<ReportCategory, string | null> = {
  child_safety: "a child's safety",
  spam: "spam",
  harassment: "harassment or hate",
  nudity: "nudity or sexual content",
  illegal: "violence or illegal content",
  impersonation: "impersonation",
  malware: "malware or scam",
  copyright: "copyright",
  other: null,
};

const KIND_CHAT_MESSAGE = 9;

/** What was reported, as the notification names it. */
function targetNoun(row: ReportRow): string {
  if (isSpaceReport(row)) return "a space";
  if (row.targetType === "event" && row.targetKind === KIND_CHAT_MESSAGE) return "a message in a space";
  return TARGET_NOUN[row.targetType];
}

const isUrgent = (row: ReportRow) => row.category === URGENT_CATEGORY;

/** Deep link soot's admin inbox opens. */
export function reportDeepLink(id: string): string {
  return `soot://admin/reports/${id}`;
}

/** The account a report is about: the post's author where this server has it
 *  on record, else the one the reporter named. */
function accountOf(row: ReportRow): string | null {
  return row.authorPubkey ?? row.targetPubkey;
}

async function openCount(row: ReportRow): Promise<number> {
  const account = accountOf(row);
  if (!account) return 1;
  try {
    const [r] = (await db.execute(
      sql`SELECT COUNT(*)::int AS n FROM app.reports WHERE ${reportIsAbout(account)} AND status = 'open'`,
    )) as unknown as Array<{ n: number }>;
    return r?.n ?? 1;
  } catch {
    return 1;
  }
}

/** The webhook text: what was reported and where to look, nothing personal. */
export async function webhookMessage(row: ReportRow): Promise<string> {
  const lines = [`**${isUrgent(row) ? "URGENT report" : "new report"}** \`${row.id}\` — ${row.category} · ${targetNoun(row)} (${row.source})`];
  if (row.targetEventId && row.targetType !== "dm") lines.push(`event: \`${row.targetEventId}\``);
  if (row.targetType === "dm" && row.targetEventId) lines.push(`gift wrap: \`${row.targetEventId}\` (unreadable — judge the pattern)`);
  // The coordinate's `d` part is the reporter's text: no backticks or line
  // breaks, so it stays inside its code span.
  if (row.targetCoordinate) lines.push(`coordinate: \`${row.targetCoordinate.replace(/[`\r\n]/g, "?")}\``);
  const account = accountOf(row);
  if (account) lines.push(`account: \`${account}\` · open reports on it: ${await openCount(row)}`);
  lines.push(`review: \`pnpm reports:show ${row.id}\``);
  return lines.join("\n");
}

/** A report flood (fresh keys are free) must not get the webhook revoked by
 *  Discord/Slack rate limits: at most this many posts per window, then one
 *  "more are arriving" line. Every report is still in app.reports and the
 *  admin pushes collapse on their own. */
export const WEBHOOK_BURST = 20;
export const WEBHOOK_WINDOW_SEC = 600;
const WEBHOOK_WINDOW_KEY = "reports:webhook:window";

/** Urgent ones are counted apart: a flood of the others must not hold them back. */
const URGENT_WINDOW_KEY = "reports:webhook:window:urgent";

async function send(content: string): Promise<void> {
  const res = await fetch(config.reportWebhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // Discord reads `content`, Slack reads `text`; each ignores the other.
    // No @everyone / @here / role pings from report text (Discord honours
    // allowed_mentions; Slack ignores it).
    body: JSON.stringify({ content, text: content, allowed_mentions: { parse: [] } }),
    redirect: "error",
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`report webhook answered ${res.status}`);
}

async function postWebhook(row: ReportRow): Promise<void> {
  if (!config.reportWebhookUrl) return;
  const redis = getRedis();
  // Create the window WITH its TTL in one command, then count: an INCR-then-
  // EXPIRE pair could leave a key without a TTL and mute the webhook for good.
  const window = isUrgent(row) ? URGENT_WINDOW_KEY : WEBHOOK_WINDOW_KEY;
  await redis.set(window, "0", "EX", WEBHOOK_WINDOW_SEC, "NX");
  const n = await redis.incr(window);
  if (n > WEBHOOK_BURST) {
    if (n === WEBHOOK_BURST + 1) {
      await send(
        `**reports are arriving faster than ${WEBHOOK_BURST} per ${WEBHOOK_WINDOW_SEC / 60} minutes** — ` +
          "the rest of this window is not posted here; review with `pnpm reports:list`",
      );
    }
    return;
  }
  await send(await webhookMessage(row));
}

async function pushAdmins(row: ReportRow): Promise<void> {
  for (const admin of config.adminPubkeys) {
    await enqueueNotification({
      pubkey: admin,
      type: "report",
      title: isUrgent(row) ? "urgent report" : "new report",
      body: [REASON[row.category], targetNoun(row)].filter(Boolean).join(" · "),
      url: reportDeepLink(row.id),
      // Not replaced on the phone by the next ordinary one.
      collapseKey: isUrgent(row) ? "report-urgent" : "report",
      data: { reportId: row.id, recipient: admin },
    });
  }
}

/** Both channels; one failing never stops the other. */
export async function notifyNewReport(row: ReportRow): Promise<void> {
  const results = await Promise.allSettled([pushAdmins(row), postWebhook(row)]);
  for (const r of results) {
    if (r.status === "rejected") console.error("[reports] notification failed:", (r.reason as Error)?.message ?? r.reason);
  }
}
