import { sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { config } from "../config.js";
import {
  classifyReportOrigin,
  listNamesRelay,
  relayUrlKey,
  FOREIGN_RESOLUTION,
  LOOKUP_FAILED_VERDICT,
  type OriginVerdict,
  type ReportFootprint,
} from "../lib/reports/foreignReport.js";
import type { ReportInput } from "../lib/reports/reportInput.js";
import { getEventByCoordinate, getRelayEvent, getTombstone } from "./platformModeration.js";
import { suspensionService } from "./suspensionService.js";

/**
 * The DB side of foreign-report classification (lib/reports/foreignReport.ts
 * holds the rule). Every lookup is bounded: EXISTS per table, and at most the
 * newest kind 10002 + 10050 of an account.
 */

/**
 * Kinds a person can look at: notes, reposts, chat, pictures, videos, files,
 * polls, comments, voice messages, articles, live streams, music. The question
 * behind them is "is there anything of this account here to judge?", so a list
 * of what counts, not of what doesn't: other Nostr apps leave profiles, follow
 * and relay lists, presence and app data on every relay they reach, and an
 * account with nothing but those has nothing here an operator could act on.
 */
const POST_KINDS = [
  1, 6, 9, 16, 20, 21, 22, 1063, 1068, 1111, 1222, 1244, 30023, 30119, 30311, 31683, 33123, 34235, 34236,
];
const postKindsSql = sql`ARRAY[${sql.join(POST_KINDS.map((k) => sql`${k}`), sql`, `)}]::int[]`;

const HEX64 = /^[0-9a-f]{64}$/;

/** The relay URLs this deployment answers to, as comparison keys. */
export function ownRelayKeys(): Set<string> {
  const keys = new Set<string>();
  for (const raw of [config.relayUrl, config.publicRelayUrl]) {
    const key = raw ? relayUrlKey(raw) : null;
    if (key) keys.add(key);
  }
  return keys;
}

/**
 * Is this account one of the platform's users? Any one of: a nip05 name, a
 * mobile push device, a web push subscription, membership of a backend space,
 * an earlier report filed through the app (NIP-98 at the gateway), settings
 * either app saved here (a kind 30078 named `thewired:…`), or an own kind
 * 10002 / 10050 stored here that names this relay (both apps publish one at
 * first login).
 */
export async function isAppUser(pubkey: string | null): Promise<boolean> {
  if (!pubkey || !HEX64.test(pubkey)) return false;
  const rows = (await db.execute(
    sql`SELECT (
          EXISTS (SELECT 1 FROM app.nip05_identities WHERE pubkey = ${pubkey})
       OR EXISTS (SELECT 1 FROM app.push_devices WHERE pubkey = ${pubkey})
       OR EXISTS (SELECT 1 FROM app.push_subscriptions WHERE pubkey = ${pubkey})
       OR EXISTS (SELECT 1 FROM app.space_members WHERE pubkey = ${pubkey})
       OR EXISTS (SELECT 1 FROM app.reports WHERE source = 'http' AND reporter_pubkey = ${pubkey})
       OR EXISTS (SELECT 1 FROM relay.events
                  WHERE pubkey = ${pubkey} AND kind = 30078 AND d_tag LIKE 'thewired:%')
        ) AS app_user`,
  )) as unknown as Array<{ app_user: boolean }>;
  if (rows[0]?.app_user) return true;
  return ownListNamesRelay(pubkey);
}

/** The account's newest kind 10002 or 10050 here names one of our URLs. */
async function ownListNamesRelay(pubkey: string): Promise<boolean> {
  const own = ownRelayKeys();
  if (own.size === 0) return false;
  const rows = (await db.execute(
    sql`SELECT DISTINCT ON (kind) kind, tags FROM relay.events
        WHERE pubkey = ${pubkey} AND kind IN (10002, 10050)
        ORDER BY kind, created_at DESC`,
  )) as unknown as Array<{ kind: number; tags: unknown }>;
  return rows.some((r) => Array.isArray(r.tags) && listNamesRelay(r.tags as string[][], own));
}

/** The reported event (by id or coordinate) is stored here, or was removed here. */
export async function targetEventHere(input: Pick<ReportInput, "targetEventId" | "targetCoordinate">): Promise<boolean> {
  if (input.targetEventId && HEX64.test(input.targetEventId)) {
    if (await getRelayEvent(input.targetEventId)) return true;
    if (await getTombstone(input.targetEventId)) return true;
  }
  if (input.targetCoordinate && (await getEventByCoordinate(input.targetCoordinate))) return true;
  return false;
}

/** The account has posted something here a person can look at (POST_KINDS). */
export async function hasContentHere(pubkey: string | null): Promise<boolean> {
  if (!pubkey || !HEX64.test(pubkey)) return false;
  const rows = (await db.execute(
    sql`SELECT EXISTS (
          SELECT 1 FROM relay.events WHERE pubkey = ${pubkey} AND kind = ANY(${postKindsSql})
        ) AS present`,
  )) as unknown as Array<{ present: boolean }>;
  return rows[0]?.present === true;
}

/**
 * Has this report already been answered? Its account is suspended or shadowed,
 * and it names nothing that is still stored here, so nothing is left to decide.
 * A message or a voice room is never answered in advance: those would mean the
 * account found a way around it. Nor is a shadowed account someone reports from
 * the apps: it still has voice rooms, so they may have met it here.
 */
export async function alreadyAnswered(input: ReportInput): Promise<boolean> {
  if (!input.targetPubkey || input.targetType === "dm" || input.targetType === "voice") return false;
  const mode = await suspensionService.modeOf(input.targetPubkey);
  if (mode === null || (mode === "shadowed" && input.source === "http")) return false;
  if (input.targetEventId && (await getRelayEvent(input.targetEventId))) return false;
  if (input.targetCoordinate && (await getEventByCoordinate(input.targetCoordinate))) return false;
  return true;
}

/** What this server holds on an account, for whoever judges it: a report about
 *  an account with no posts here is about something that happened elsewhere. */
export interface AccountFootprint {
  appUser: boolean;
  firstSeenAt: Date | null;
  spacesJoined: number;
  /** Counted up to CONTENT_COUNT_CAP. */
  postsHere: number;
}

export async function accountFootprint(pubkey: string): Promise<AccountFootprint> {
  const [appUser, fp] = await Promise.all([isAppUser(pubkey), reporterFootprint(pubkey)]);
  return { appUser, firstSeenAt: fp.firstSeenAt, spacesJoined: fp.spacesJoined, postsHere: fp.contentEventsHere };
}

/** What the reviewer sees about the account that filed a report. */
export interface ReporterFootprint {
  /** Earliest trace of the account here: a space joined, a push device or web
   *  push subscription, a nip05 name, a report filed, or an event on the relay. */
  firstSeenAt: Date | null;
  spacesJoined: number;
  /** Posts by the account on this relay (POST_KINDS), counted up to
   *  CONTENT_COUNT_CAP. */
  contentEventsHere: number;
  /** Every report by the account, the one being viewed included. */
  reportsFiled: number;
  reportsFiledLast24h: number;
  reportsDismissedAsForeign: number;
  reportsActioned: number;
}

/** Where the relay content count stops: past it the number says "a lot". */
export const CONTENT_COUNT_CAP = 1000;

const EMPTY_REPORTER_FOOTPRINT: ReporterFootprint = {
  firstSeenAt: null,
  spacesJoined: 0,
  contentEventsHere: 0,
  reportsFiled: 0,
  reportsFiledLast24h: 0,
  reportsDismissedAsForeign: 0,
  reportsActioned: 0,
};

/**
 * One statement: the earliest trace of the account across the app tables and
 * the relay, plus the counts. app.reports is read through idx_reports_reporter,
 * relay.events through idx_events_pubkey_kind (the content count is LIMITed).
 */
export async function reporterFootprint(pubkey: string): Promise<ReporterFootprint> {
  if (!HEX64.test(pubkey)) return EMPTY_REPORTER_FOOTPRINT;
  const rows = (await db.execute(
    sql`SELECT
          LEAST(
            (SELECT MIN(joined_at)::timestamptz FROM app.space_members WHERE pubkey = ${pubkey}),
            (SELECT MIN(created_at)::timestamptz FROM app.push_devices WHERE pubkey = ${pubkey}),
            (SELECT MIN(created_at)::timestamptz FROM app.push_subscriptions WHERE pubkey = ${pubkey}),
            (SELECT MIN(created_at)::timestamptz FROM app.nip05_identities WHERE pubkey = ${pubkey}),
            (SELECT MIN(created_at) FROM app.reports WHERE reporter_pubkey = ${pubkey}),
            (SELECT to_timestamp(MIN(created_at)) FROM relay.events WHERE pubkey = ${pubkey})
          ) AS first_seen_at,
          (SELECT COUNT(*)::int FROM app.space_members WHERE pubkey = ${pubkey}) AS spaces_joined,
          (SELECT COUNT(*)::int FROM (
             SELECT 1 FROM relay.events WHERE pubkey = ${pubkey} AND kind = ANY(${postKindsSql})
             LIMIT ${CONTENT_COUNT_CAP}) c) AS content_events,
          (SELECT COUNT(*)::int FROM app.reports WHERE reporter_pubkey = ${pubkey}) AS reports_filed,
          (SELECT COUNT(*)::int FROM app.reports
             WHERE reporter_pubkey = ${pubkey} AND created_at >= NOW() - INTERVAL '24 hours') AS reports_24h,
          (SELECT COUNT(*)::int FROM app.reports
             WHERE reporter_pubkey = ${pubkey} AND status = 'dismissed' AND resolution = ${FOREIGN_RESOLUTION}) AS reports_foreign,
          (SELECT COUNT(*)::int FROM app.reports
             WHERE reporter_pubkey = ${pubkey} AND status = 'actioned') AS reports_actioned`,
  )) as unknown as Array<{
    first_seen_at: Date | string | null;
    spaces_joined: number;
    content_events: number;
    reports_filed: number;
    reports_24h: number;
    reports_foreign: number;
    reports_actioned: number;
  }>;
  const r = rows[0];
  if (!r) return EMPTY_REPORTER_FOOTPRINT;
  return {
    firstSeenAt: r.first_seen_at ? new Date(r.first_seen_at) : null,
    spacesJoined: r.spaces_joined,
    contentEventsHere: r.content_events,
    reportsFiled: r.reports_filed,
    reportsFiledLast24h: r.reports_24h,
    reportsDismissedAsForeign: r.reports_foreign,
    reportsActioned: r.reports_actioned,
  };
}

export async function reportFootprint(input: ReportInput): Promise<ReportFootprint> {
  const [reporterIsAppUser, targetIsAppUser, eventHere, contentHere] = await Promise.all([
    isAppUser(input.reporterPubkey),
    isAppUser(input.targetPubkey),
    targetEventHere(input),
    hasContentHere(input.targetPubkey),
  ]);
  return { reporterIsAppUser, targetIsAppUser, targetEventHere: eventHere, targetHasContentHere: contentHere };
}

/**
 * Classify a report's origin. Only the ingest path (kind 1984 from the own
 * relay) and the CLI backfill call this; an HTTP report is local by its door.
 * A failed lookup keeps the report local: see LOOKUP_FAILED_VERDICT.
 */
export async function classifyOrigin(input: ReportInput): Promise<OriginVerdict> {
  if (input.source !== "nostr") return classifyReportOrigin(input, EMPTY_FOOTPRINT);
  try {
    return classifyReportOrigin(input, await reportFootprint(input));
  } catch (err) {
    console.warn("[reports] origin lookup failed, keeping the report:", (err as Error).message);
    return LOOKUP_FAILED_VERDICT;
  }
}

const EMPTY_FOOTPRINT: ReportFootprint = {
  reporterIsAppUser: false,
  targetIsAppUser: false,
  targetEventHere: false,
  targetHasContentHere: false,
};
