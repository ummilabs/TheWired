/**
 * The space audit log (`app.moderation_audit_log`, `space_id` set): who did
 * what to whom, for the people who moderate a space. Platform-level rows
 * (`space_id` NULL) are written by services/platformModeration.ts.
 *
 * An entry holds ids and what a moderator typed as a reason, never the text of
 * a message.
 */
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { moderationAuditLog } from "../db/schema/moderation.js";
import { nanoid } from "../lib/id.js";
import type { Executor } from "./membershipService.js";
import { outranks, outranksHeld } from "./spaceRank.js";

export const SPACE_AUDIT_ACTIONS = [
  "ban",
  "unban",
  "mute",
  "unmute",
  "kick",
  "message_delete",
  "voice_kick",
  "voice_mute",
  "report_settle",
  "role_create",
  "role_update",
  "role_delete",
  "role_assign",
  "role_remove",
] as const;
export type SpaceAuditAction = (typeof SPACE_AUDIT_ACTIONS)[number];

export interface SpaceAuditEntry {
  spaceId: string;
  actor: string;
  action: SpaceAuditAction;
  target?: string | null;
  details?: Record<string, unknown>;
  /** A stable id for an entry made from an event that may be replayed. */
  id?: string;
}

/**
 * Write one entry; whether it is new. Inside a transaction (`exec`) it commits
 * or fails with the action; on its own it never fails the caller, whose action
 * already happened, but the loss is logged.
 */
export async function logSpaceAudit(entry: SpaceAuditEntry, exec?: Executor): Promise<boolean> {
  // Keys without a value drop out; with nothing left there are no details.
  const details = JSON.stringify(entry.details ?? {});
  const row = {
    id: entry.id ?? nanoid(12),
    spaceId: entry.spaceId,
    actorPubkey: entry.actor,
    action: entry.action,
    targetPubkey: entry.target ?? null,
    details: details === "{}" ? null : details,
  };
  const write = async (on: Executor) =>
    (await on.insert(moderationAuditLog).values(row).onConflictDoNothing().returning({ id: moderationAuditLog.id }))
      .length > 0;
  if (exec) return write(exec);
  try {
    return await write(db);
  } catch (err) {
    console.error("[audit] write failed:", (err as Error).message);
    return false;
  }
}

export interface SpaceAuditQuery {
  /** Who is reading. */
  viewer: string;
  limit?: number;
  /** The id of the last entry already shown; older ones follow. */
  before?: string;
  actions?: SpaceAuditAction[];
  target?: string;
  actor?: string;
}

export const AUDIT_PAGE_MAX = 100;

/** Newest first. `nextBefore` is null on the last page. A settled report shows
 *  only to those who could have seen it open: nobody learns here that they, or
 *  someone who ranks with them or above, had been reported.
 *
 *  Their rank is taken twice: as it is today, and as the entry kept it
 *  (`details.targetRank`). Today's alone would show a report about a moderator
 *  to every other moderator once the first one is banned, because a ban takes
 *  the roles the comparison goes by. */
export async function listSpaceAudit(spaceId: string, query: SpaceAuditQuery) {
  const limit = Math.min(Math.max(query.limit ?? 50, 1), AUDIT_PAGE_MAX);
  // Read as JSON for these entries only: the others need not be an object.
  const rankThen = sql`(CASE WHEN ${moderationAuditLog.action} = 'report_settle'
    THEN ${moderationAuditLog.details}::jsonb -> 'targetRank' END)`;
  const rows = await db
    .select()
    .from(moderationAuditLog)
    .where(
      and(
        eq(moderationAuditLog.spaceId, spaceId),
        query.actions?.length ? inArray(moderationAuditLog.action, query.actions) : undefined,
        query.target ? eq(moderationAuditLog.targetPubkey, query.target) : undefined,
        query.actor ? eq(moderationAuditLog.actorPubkey, query.actor) : undefined,
        or(
          ne(moderationAuditLog.action, "report_settle"),
          isNull(moderationAuditLog.targetPubkey),
          and(
            outranks(spaceId, query.viewer, moderationAuditLog.targetPubkey),
            outranksHeld(spaceId, query.viewer, rankThen),
          ),
        ),
        // Compared in the database: created_at is finer than a JS Date, and
        // entries written together share it. An id of another space's entry
        // matches nothing.
        query.before
          ? sql`(${moderationAuditLog.createdAt}, ${moderationAuditLog.id}) < (
              SELECT c.created_at, c.id FROM app.moderation_audit_log c
              WHERE c.id = ${query.before} AND c.space_id = ${spaceId})`
          : undefined,
      ),
    )
    .orderBy(desc(moderationAuditLog.createdAt), desc(moderationAuditLog.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return { entries: page, nextBefore: rows.length > limit ? page[page.length - 1].id : null };
}
