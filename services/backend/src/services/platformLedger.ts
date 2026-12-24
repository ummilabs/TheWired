/**
 * What platform moderation has done, for the people who run it: who is
 * suspended or shadowed now, which posts are taken down, and every action on
 * record. Reads only (services/platformModeration.ts writes); the same lists
 * back GET /admin/* and the `pnpm reports` CLI.
 *
 * Each list is newest first and paged by the id of its last row, compared in
 * the database: these timestamps are finer than a JS Date.
 */
import { and, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { db } from "../db/connection.js";
import { moderationAuditLog } from "../db/schema/moderation.js";
import type { SuspensionMode } from "./suspensionService.js";

export const LEDGER_PAGE_MAX = 100;
/** How much of a removed post is shown, enough to tell which one it was. */
const EXCERPT_CHARS = 280;

export interface LedgerQuery {
  limit?: number;
  before?: string;
}

const pageSize = (limit?: number) => Math.min(Math.max(limit ?? 50, 1), LEDGER_PAGE_MAX);

function page<T>(rows: T[], limit: number, idOf: (row: T) => string): { items: T[]; nextBefore: string | null } {
  const items = rows.slice(0, limit);
  return { items, nextBefore: rows.length > limit ? idOf(items[items.length - 1]) : null };
}

const iso = (d: Date | string) => new Date(d).toISOString();

export interface SuspensionEntry {
  pubkey: string;
  mode: SuspensionMode;
  reason?: string;
  reportId?: string;
  /** An admin's pubkey, or `cli:<user>`. */
  by: string;
  at: string;
  name?: string;
}

/** Accounts suspended or shadowed right now. */
export async function listSuspensions(q: LedgerQuery & { mode?: SuspensionMode } = {}) {
  const limit = pageSize(q.limit);
  const where: SQL[] = [sql`s.lifted_at IS NULL`];
  if (q.mode) where.push(sql`s.mode = ${q.mode}`);
  if (q.before) {
    where.push(
      sql`(s.suspended_at, s.pubkey) < (SELECT c.suspended_at, c.pubkey FROM relay.suspended_pubkeys c WHERE c.pubkey = ${q.before})`,
    );
  }
  const rows = (await db.execute(
    sql`SELECT s.pubkey, s.mode, s.reason, s.report_id, s.suspended_by, s.suspended_at,
               COALESCE(p.display_name, p.name) AS name
        FROM relay.suspended_pubkeys s
        LEFT JOIN app.cached_profiles p ON p.pubkey = s.pubkey
        WHERE ${sql.join(where, sql` AND `)}
        ORDER BY s.suspended_at DESC, s.pubkey DESC
        LIMIT ${limit + 1}`,
  )) as unknown as Array<{
    pubkey: string;
    mode: string;
    reason: string | null;
    report_id: string | null;
    suspended_by: string;
    suspended_at: Date | string;
    name: string | null;
  }>;
  const { items, nextBefore } = page(rows, limit, (r) => r.pubkey);
  return {
    suspensions: items.map(
      (r): SuspensionEntry => ({
        pubkey: r.pubkey,
        mode: r.mode === "shadowed" ? "shadowed" : "suspended",
        reason: r.reason ?? undefined,
        reportId: r.report_id ?? undefined,
        by: r.suspended_by,
        at: iso(r.suspended_at),
        name: r.name ?? undefined,
      }),
    ),
    nextBefore,
  };
}

export interface RemovalEntry {
  eventId: string;
  pubkey: string;
  kind: number;
  excerpt?: string;
  reason?: string;
  reportId?: string;
  by: string;
  at: string;
  /** A copy was kept, so it can be put back (its files can't). */
  restorable: boolean;
  name?: string;
}

/** Posts taken down and not put back. */
export async function listRemovals(q: LedgerQuery = {}) {
  const limit = pageSize(q.limit);
  const where: SQL[] = [sql`t.restored_at IS NULL`];
  if (q.before) {
    where.push(
      sql`(t.removed_at, t.event_id) < (SELECT c.removed_at, c.event_id FROM relay.tombstones c WHERE c.event_id = ${q.before})`,
    );
  }
  const rows = (await db.execute(
    sql`SELECT t.event_id, t.pubkey, t.kind, t.reason, t.report_id, t.removed_by, t.removed_at,
               t.event IS NOT NULL AS restorable, LEFT(t.event->>'content', ${EXCERPT_CHARS}) AS excerpt,
               COALESCE(p.display_name, p.name) AS name
        FROM relay.tombstones t
        LEFT JOIN app.cached_profiles p ON p.pubkey = t.pubkey
        WHERE ${sql.join(where, sql` AND `)}
        ORDER BY t.removed_at DESC, t.event_id DESC
        LIMIT ${limit + 1}`,
  )) as unknown as Array<{
    event_id: string;
    pubkey: string;
    kind: number;
    reason: string | null;
    report_id: string | null;
    removed_by: string;
    removed_at: Date | string;
    restorable: boolean;
    excerpt: string | null;
    name: string | null;
  }>;
  const { items, nextBefore } = page(rows, limit, (r) => r.event_id);
  return {
    removals: items.map(
      (r): RemovalEntry => ({
        eventId: r.event_id,
        pubkey: r.pubkey,
        kind: r.kind,
        excerpt: r.excerpt || undefined,
        reason: r.reason ?? undefined,
        reportId: r.report_id ?? undefined,
        by: r.removed_by,
        at: iso(r.removed_at),
        restorable: r.restorable,
        name: r.name ?? undefined,
      }),
    ),
    nextBefore,
  };
}

export interface PlatformAuditQuery extends LedgerQuery {
  actions?: string[];
  target?: string;
  actor?: string;
}

/** Every platform-level action on record (`space_id` NULL). What happens
 *  inside a space is that space's own log (services/auditLog.ts). */
export async function listPlatformAudit(q: PlatformAuditQuery = {}) {
  const limit = pageSize(q.limit);
  const rows = await db
    .select()
    .from(moderationAuditLog)
    .where(
      and(
        isNull(moderationAuditLog.spaceId),
        q.actions?.length ? inArray(moderationAuditLog.action, q.actions) : undefined,
        q.target ? eq(moderationAuditLog.targetPubkey, q.target) : undefined,
        q.actor ? eq(moderationAuditLog.actorPubkey, q.actor) : undefined,
        q.before
          ? sql`(${moderationAuditLog.createdAt}, ${moderationAuditLog.id}) < (
              SELECT c.created_at, c.id FROM app.moderation_audit_log c
              WHERE c.id = ${q.before} AND c.space_id IS NULL)`
          : undefined,
      ),
    )
    .orderBy(desc(moderationAuditLog.createdAt), desc(moderationAuditLog.id))
    .limit(limit + 1);
  const { items, nextBefore } = page(rows, limit, (r) => r.id);
  return {
    entries: items.map((r) => ({
      id: r.id,
      action: r.action,
      actorPubkey: r.actorPubkey,
      targetPubkey: r.targetPubkey ?? undefined,
      details: parseDetails(r.details),
      createdAt: r.createdAt ? iso(r.createdAt) : undefined,
    })),
    nextBefore,
  };
}

function parseDetails(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
