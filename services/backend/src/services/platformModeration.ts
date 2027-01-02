import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { moderationAuditLog } from "../db/schema/moderation.js";
import { blobOwners } from "../db/schema/blobs.js";
import { config } from "../config.js";
import { nanoid } from "../lib/id.js";
import { dropEventDoc } from "./eventSearchIndex.js";
import { parseCoordinate } from "../lib/reports/reportInput.js";
import { reportIsAbout, reportIsAboutNobody } from "../lib/reports/reportAbout.js";
import { addressOf } from "./eventAddress.js";
import { holdFiles } from "./heldFiles.js";
import { forgetHiddenContent } from "./hiddenContent.js";
import { musicService } from "./musicService.js";
import { suspensionService, type SuspensionMode } from "./suspensionService.js";
import { voiceModeration } from "./voiceModeration.js";
import { isPlatformAdmin } from "../lib/authz.js";
import { purgeAndDenylistBlobs } from "./blobStore.js";
import { trimTrailing } from "../lib/trimTrailing.js";
import { failureReason } from "../lib/failureReason.js";

/**
 * Operator moderation actions (App Store 1.2), shared by the admin routes and
 * the `pnpm reports:*` CLI. Each is reversible where it can be and each writes
 * `app.moderation_audit_log` (space_id NULL = platform level):
 *
 *   remove_event   tombstone + delete from relay.events + Meilisearch, and
 *                  the own-server blobs its author uploaded for it are deleted
 *                  and denylisted, or set aside as evidence (`keepFiles`).
 *                  Reversible: `restoreEvent` re-publishes the kept copy (the
 *                  blobs are not recoverable).
 *   remove_music   the existing `musicService.deleteMusic` path (blobs, HLS,
 *                  plays, counts) + tombstones. The event is restorable, the
 *                  deleted audio is not.
 *   suspend_pubkey relay.suspended_pubkeys (the relay refuses writes and serves
 *                  what was posted before only to its author) + hidden
 *                  from API responses, refused API writes
 *                  (middleware/suspendedWriteGuard.ts) and taken out of voice.
 *                  Reversible: `liftSuspension`.
 *   shadow_pubkey  the soft tier: the account keeps posting and is not told,
 *                  but only it sees its posts. Reversible the same way.
 *
 * The relay owns relay.tombstones / relay.suspended_pubkeys (relay migration
 * 006) and enforces them on its write path; deploy the relay first.
 */

export { addressOf };

export interface RelayEventRow {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface ActionContext {
  /** Admin pubkey (or "cli:<user>" from the CLI). */
  actor: string;
  reportId?: string;
  note?: string | null;
  /** Keep the files of what is taken down, where nobody can open them, instead
   *  of deleting them (services/heldFiles.ts). */
  keepFiles?: boolean;
}

const MUSIC_KINDS = new Set([31683, 33123]);

/** Write one platform-level audit row. Never throws into the action. */
export async function logPlatformAudit(
  actor: string,
  action: string,
  targetPubkey: string | null,
  details: Record<string, unknown>,
): Promise<void> {
  try {
    await db.insert(moderationAuditLog).values({
      id: nanoid(12),
      spaceId: null,
      actorPubkey: actor,
      action,
      targetPubkey,
      details: JSON.stringify(details),
    });
  } catch (err) {
    console.error("[moderation] audit write failed:", (err as Error).message);
  }
}

export async function getRelayEvent(eventId: string): Promise<RelayEventRow | null> {
  const rows = (await db.execute(
    sql`SELECT id, pubkey, created_at, kind, tags, content, sig FROM relay.events WHERE id = ${eventId} LIMIT 1`,
  )) as unknown as RelayEventRow[];
  return rows[0] ? { ...rows[0], created_at: Number(rows[0].created_at) } : null;
}

/** The current event at an addressable coordinate, if the relay holds one. */
export async function getEventByCoordinate(coordinate: string): Promise<RelayEventRow | null> {
  const c = parseCoordinate(coordinate);
  if (!c) return null;
  const rows = (await db.execute(
    sql`SELECT id, pubkey, created_at, kind, tags, content, sig FROM relay.events
        WHERE kind = ${c.kind} AND pubkey = ${c.pubkey} AND d_tag = ${c.d}
        ORDER BY created_at DESC LIMIT 1`,
  )) as unknown as RelayEventRow[];
  return rows[0] ? { ...rows[0], created_at: Number(rows[0].created_at) } : null;
}

/** A removed event's tombstone (with its kept copy and whose it was), active or restored. */
export async function getTombstone(
  eventId: string,
): Promise<{ event: RelayEventRow | null; restored: boolean; pubkey: string } | null> {
  const rows = (await db.execute(
    sql`SELECT event, restored_at, pubkey FROM relay.tombstones WHERE event_id = ${eventId} LIMIT 1`,
  )) as unknown as Array<{ event: RelayEventRow | null; restored_at: Date | null; pubkey: string }>;
  if (!rows[0]) return null;
  return { event: rows[0].event, restored: rows[0].restored_at !== null, pubkey: rows[0].pubkey };
}

/**
 * Have the relay refuse this event from now on. Delete it afterwards: this
 * waits for a copy the relay is storing right now, so the delete finds it. The
 * lock is the relay's (`event_lock_key` in services/relay/src/db/event_store.rs).
 */
async function tombstone(row: RelayEventRow, ctx: ActionContext): Promise<void> {
  await db.execute(
    sql`INSERT INTO relay.tombstones (event_id, pubkey, kind, event, reason, report_id, removed_by)
        SELECT ${row.id}, ${row.pubkey}, ${row.kind}::int, ${JSON.stringify(row)}::jsonb,
               ${ctx.note ?? null}, ${ctx.reportId ?? null}, ${ctx.actor}
        FROM (SELECT pg_advisory_xact_lock(('x' || left(${row.id}, 16))::bit(64)::bigint)) AS alone
        ON CONFLICT (event_id) DO UPDATE
          SET restored_at = NULL, restored_by = NULL, removed_at = NOW(),
              removed_by = EXCLUDED.removed_by, reason = EXCLUDED.reason,
              report_id = EXCLUDED.report_id, event = COALESCE(EXCLUDED.event, relay.tombstones.event)`,
  );
  forgetHiddenContent();
}

const HEX64_RE = /^[0-9a-f]{64}$/;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Own-server blob shas an event references: imeta `x` and every URL inside an
 * imeta tag, `url` / `image` / `thumb` tags, and `<PUBLIC_URL>/<sha>[.<ext>]`
 * links in the content.
 */
export function referencedOwnBlobShas(event: { tags: string[][]; content: string }): string[] {
  const origin = trimTrailing(config.publicUrl, "/");
  const urlRe = new RegExp(`${escapeRegExp(origin)}/([0-9a-f]{64})(?![0-9a-f])`, "gi");
  const shas = new Set<string>();
  const scan = (text: unknown) => {
    if (typeof text !== "string") return;
    for (const m of text.matchAll(urlRe)) shas.add(m[1].toLowerCase());
  };
  for (const tag of event.tags) {
    if (!Array.isArray(tag)) continue;
    if (tag[0] === "imeta") {
      for (const entry of tag.slice(1)) {
        if (typeof entry !== "string") continue;
        if (entry.startsWith("x ") && HEX64_RE.test(entry.slice(2))) shas.add(entry.slice(2));
        else scan(entry);
      }
    } else if (tag[0] === "url" || tag[0] === "image" || tag[0] === "thumb") {
      scan(tag[1]);
    }
  }
  scan(event.content);
  return [...shas];
}

/** The own-server blobs an event carries that its AUTHOR owns: an event can
 *  point at anyone's blob, and removing it must not take a third party's media
 *  down with it. */
async function ownBlobsOf(row: RelayEventRow): Promise<string[]> {
  const shas = referencedOwnBlobShas(row);
  if (shas.length === 0) return [];
  const owned = await db
    .select({ sha256: blobOwners.sha256 })
    .from(blobOwners)
    .where(and(eq(blobOwners.pubkey, row.pubkey), inArray(blobOwners.sha256, shas)));
  return owned.map((r) => r.sha256);
}

/**
 * Delete and denylist the own-server blobs a removed event carried
 * (docs/MEDIA_STORAGE.md §6), or set them aside. Returns their shas.
 */
async function purgeEventBlobs(row: RelayEventRow, ctx: ActionContext): Promise<string[]> {
  const purged = await ownBlobsOf(row);
  if (purged.length === 0) return [];
  if (ctx.keepFiles) await holdFiles(purged, { eventId: row.id, pubkey: row.pubkey, reportId: ctx.reportId, by: ctx.actor });
  const reason = `removed with event ${row.id}${ctx.reportId ? ` (report ${ctx.reportId})` : ""}`;
  await purgeAndDenylistBlobs(purged, reason);
  return purged;
}

export type RemoveResult =
  | {
      ok: true;
      removed: string[];
      pubkey: string;
      music: boolean;
      /** The address of what was removed, null when it has none. Left out when
       *  nothing was removed now (it was taken down before). */
      coordinate?: string | null;
    }
  | { ok: false; code: "EVENT_NOT_FOUND" | "NOT_MUSIC" };

/**
 * The one post a removal is meant for. A removal starts from a report, and a
 * report's id and address are its reporter's word: it can name one person's
 * event and another's address, and an event with the reported id can be
 * published after somebody looked at the report. So the caller says whose post
 * it is and where it sits, as this server's own record had it (`decide` in
 * reportService.ts), and nothing else is touched.
 */
export interface RemoveTarget {
  eventId?: string | null;
  /** The post's own address, when it has one. */
  coordinate?: string | null;
  /** Whose post it is. Null: this server never had the post, so there is
   *  nothing to remove. Left out only by a caller that names the event itself
   *  and not through a report: the id and the address are then taken as given. */
  author?: string | null;
}

/** May this removal touch that event? */
const meant = (row: RelayEventRow, target: RemoveTarget) =>
  target.author === undefined || isThePost(row, { author: target.author, coordinate: target.coordinate });

/** Is this event the post that is meant, or another version of it? */
export function isThePost(
  row: Pick<RelayEventRow, "kind" | "pubkey" | "tags">,
  post: { author: string | null; coordinate?: string | null },
): boolean {
  return post.author !== null && row.pubkey === post.author && addressOf(row) === (post.coordinate ?? null);
}

const NOT_FOUND = { ok: false, code: "EVENT_NOT_FOUND" } as const;

/**
 * The takedown of this post, when the event with that id was taken down, is
 * still down, and is the post that is meant: not another post of the same
 * author that happens to carry the id a report named. A copy that was kept
 * without its event can't say where it sat, so it counts only for a post that
 * has no address.
 */
export async function takenDown(
  eventId: string | null | undefined,
  post: { author: string | null; coordinate?: string | null },
): Promise<{ event: RelayEventRow | null } | null> {
  const tomb = eventId ? await getTombstone(eventId) : null;
  if (!tomb || tomb.restored || !post.author || tomb.pubkey !== post.author) return null;
  const same = tomb.event ? isThePost(tomb.event, post) : (post.coordinate ?? null) === null;
  return same ? { event: tomb.event } : null;
}

/** Taken down before, and still down: asking again removes nothing and is no
 *  error. Answers whose post it was, null when it wasn't taken down. */
async function removedBefore(target: RemoveTarget): Promise<string | null> {
  if (target.author === undefined) {
    const tomb = target.eventId ? await getTombstone(target.eventId) : null;
    return tomb && !tomb.restored ? tomb.pubkey : null;
  }
  const { author, coordinate } = target;
  return author && (await takenDown(target.eventId, { author, coordinate })) ? author : null;
}

/**
 * Remove one event. A track / album is routed to `removeMusic` so its blobs go
 * too. Idempotent: an event already tombstoned reports ok with nothing removed.
 */
export async function removeEvent(target: RemoveTarget, ctx: ActionContext): Promise<RemoveResult> {
  const { author } = target;
  if (author === null) return NOT_FOUND;
  const byId = target.eventId ? await getRelayEvent(target.eventId) : null;
  let row = byId && meant(byId, target) ? byId : null;
  if (!row && target.coordinate && (author === undefined || parseCoordinate(target.coordinate)?.pubkey === author)) {
    row = await getEventByCoordinate(target.coordinate);
  }
  if (!row) {
    const whose = await removedBefore(target);
    return whose === null ? NOT_FOUND : { ok: true, removed: [], pubkey: whose, music: false };
  }
  if (MUSIC_KINDS.has(row.kind)) return removeMusic({ coordinate: addressOf(row), author: row.pubkey }, ctx);

  // Tombstone first, so the relay refuses a re-publish during the delete.
  await tombstone(row, ctx);
  await db.execute(sql`DELETE FROM relay.events WHERE id = ${row.id}`);
  try {
    await dropEventDoc(row);
  } catch {
    // not indexed
  }
  const blobsPurged = await purgeEventBlobs(row, ctx);
  await logPlatformAudit(ctx.actor, "report_remove_event", row.pubkey, {
    reportId: ctx.reportId,
    eventId: row.id,
    kind: row.kind,
    blobs: blobsPurged.length > 0 ? blobsPurged : undefined,
    filesKept: (ctx.keepFiles && blobsPurged.length > 0) || undefined,
    note: ctx.note ?? undefined,
  });
  return { ok: true, removed: [row.id], pubkey: row.pubkey, music: false, coordinate: addressOf(row) };
}

/**
 * Remove a track / album (every stored version at the coordinate). Like
 * `removeEvent`, the stored event with the given id decides what that is, when
 * it is the post that is meant, and the coordinate only when no such event is
 * here.
 */
export async function removeMusic(target: RemoveTarget, ctx: ActionContext): Promise<RemoveResult> {
  const { author } = target;
  if (author === null) return NOT_FOUND;
  let coordinate: string | null = null;
  if (target.eventId) {
    const row = await getRelayEvent(target.eventId);
    if (row && meant(row, target)) {
      if (!MUSIC_KINDS.has(row.kind)) return { ok: false, code: "NOT_MUSIC" };
      coordinate = addressOf(row);
    }
  }
  coordinate ??= target.coordinate ?? null;
  const c = coordinate ? parseCoordinate(coordinate) : null;
  const goneAlready = async (): Promise<RemoveResult> => {
    const whose = await removedBefore(target);
    return whose === null ? NOT_FOUND : { ok: true, removed: [], pubkey: whose, music: true };
  };
  if (!c || (author !== undefined && c.pubkey !== author)) return goneAlready();
  if (!MUSIC_KINDS.has(c.kind)) return { ok: false, code: "NOT_MUSIC" };

  const rows = (await db.execute(
    // By the column, as everything else finds a release. `tags @> [["d", x]]`
    // compares each tag as a set, so a release named "d" matched them all.
    sql`SELECT id, pubkey, created_at, kind, tags, content, sig FROM relay.events
        WHERE kind = ${c.kind} AND pubkey = ${c.pubkey} AND d_tag = ${c.d}`,
  )) as unknown as RelayEventRow[];
  if (rows.length === 0) return goneAlready();
  for (const row of rows) await tombstone({ ...row, created_at: Number(row.created_at) }, ctx);
  // Its files have to be written down before the release that names them goes.
  const kept: string[] = [];
  if (ctx.keepFiles) {
    for (const row of rows) {
      const files = await ownBlobsOf(row);
      await holdFiles(files, { eventId: row.id, pubkey: row.pubkey, reportId: ctx.reportId, by: ctx.actor });
      kept.push(...files);
    }
  }
  await musicService.deleteMusic(c.kind, c.pubkey, c.d);
  // What is evidence can't be uploaded again either.
  if (kept.length > 0) {
    await purgeAndDenylistBlobs([...new Set(kept)], `removed with ${c.kind}:${c.pubkey}${ctx.reportId ? ` (report ${ctx.reportId})` : ""}`);
  }
  const removed = `${c.kind}:${c.pubkey}:${c.d}`;
  await logPlatformAudit(ctx.actor, "report_remove_music", c.pubkey, {
    reportId: ctx.reportId,
    coordinate: removed,
    eventIds: rows.map((r) => r.id),
    filesKept: kept.length > 0 || undefined,
    note: ctx.note ?? undefined,
  });
  return { ok: true, removed: rows.map((r) => r.id), pubkey: c.pubkey, music: true, coordinate: removed };
}

/**
 * Take down a post this server doesn't have: one that the apps show from
 * another relay. Nothing is deleted here, because nothing is here. Its id is
 * refused from now on and the apps leave it out (services/hiddenContent.ts).
 * The caller has checked the event's signature: that is what says whose it is.
 */
export async function removeElsewhere(row: RelayEventRow, ctx: ActionContext): Promise<void> {
  const { id, pubkey, created_at, kind, tags, content, sig } = row;
  await tombstone({ id, pubkey, created_at, kind, tags, content, sig }, ctx);
  await logPlatformAudit(ctx.actor, MUSIC_KINDS.has(kind) ? "report_remove_music" : "report_remove_event", pubkey, {
    reportId: ctx.reportId,
    eventId: id,
    kind,
    elsewhere: true,
    note: ctx.note ?? undefined,
  });
}

export type SuspendResult = { ok: true; closedReports: number } | { ok: false; code: "TARGET_IS_ADMIN" };

/**
 * Suspend an account: the relay refuses its writes and serves what it posted
 * before only to itself, the API hides it, and the apps leave it out. With
 * `mode = "shadowed"` the relay keeps accepting its writes but serves them
 * only to the author (relay migration 008), and the API hides it the same
 * way — the account is not told. Re-running with the other mode switches
 * tiers in place.
 *
 * Every open report about the account is answered by this, so they close with
 * it. An admin account is refused: one admin must not be able to lock out
 * another (take it off ADMIN_PUBKEYS first).
 */
export async function suspendPubkey(
  pubkey: string,
  ctx: ActionContext,
  mode: SuspensionMode = "suspended",
): Promise<SuspendResult> {
  if (isPlatformAdmin(pubkey)) return { ok: false, code: "TARGET_IS_ADMIN" };
  await db.execute(
    sql`INSERT INTO relay.suspended_pubkeys (pubkey, reason, report_id, suspended_by, mode)
        VALUES (${pubkey}, ${ctx.note ?? null}, ${ctx.reportId ?? null}, ${ctx.actor}, ${mode})
        ON CONFLICT (pubkey) DO UPDATE
          SET lifted_at = NULL, lifted_by = NULL, suspended_at = NOW(),
              suspended_by = EXCLUDED.suspended_by, reason = EXCLUDED.reason,
              report_id = EXCLUDED.report_id, mode = EXCLUDED.mode`,
  );
  suspensionService.invalidate();
  forgetHiddenContent();
  // Not for a shadow: being thrown out of a call would tell them.
  if (mode === "suspended") voiceModeration.removeEverywhere(pubkey);
  await suspensionService.purgeSearchDocs(pubkey);
  const closedReports = await closeOpenReportsAbout(pubkey, mode, ctx);
  await logPlatformAudit(ctx.actor, mode === "shadowed" ? "report_shadow_pubkey" : "report_suspend_pubkey", pubkey, {
    reportId: ctx.reportId,
    note: ctx.note ?? undefined,
    closedReports: closedReports > 0 ? closedReports : undefined,
  });
  return { ok: true, closedReports };
}

/** Close every other open report about an account or anything it posted. */
async function closeOpenReportsAbout(pubkey: string, mode: SuspensionMode, ctx: ActionContext): Promise<number> {
  const closed = (await db.execute(
    sql`UPDATE app.reports
        SET status = 'actioned', resolution = ${mode === "shadowed" ? "shadow_pubkey" : "suspend_pubkey"},
            resolved_by = ${ctx.actor}, resolved_at = NOW(),
            resolution_note = ${ctx.reportId ? `via report ${ctx.reportId}` : "the account was actioned"}
        WHERE status = 'open' AND id <> ${ctx.reportId ?? ""}
          AND (${reportIsAbout(pubkey)}
               OR (${reportIsAboutNobody}
                   AND (split_part(COALESCE(target_coordinate, ''), ':', 2) = ${pubkey}
                        OR target_event_id IN (SELECT id FROM relay.events WHERE pubkey = ${pubkey}))))
        RETURNING id`,
  )) as unknown as unknown[];
  return closed.length;
}

/** Lift a suspension or a shadow. False when the pubkey had neither. */
export async function liftSuspension(pubkey: string, actor: string, note?: string | null): Promise<boolean> {
  const rows = (await db.execute(
    sql`UPDATE relay.suspended_pubkeys SET lifted_at = NOW(), lifted_by = ${actor}
        WHERE pubkey = ${pubkey} AND lifted_at IS NULL RETURNING pubkey`,
  )) as unknown as unknown[];
  if (rows.length === 0) return false;
  suspensionService.invalidate();
  forgetHiddenContent();
  // The lift holds without it.
  await suspensionService.reindexSearchDocs(pubkey).catch((err) => {
    console.error("[suspensions] reindex failed:", failureReason(err));
  });
  await logPlatformAudit(actor, "suspension_lift", pubkey, { note: note ?? undefined });
  return true;
}

/** Send one signed event to the platform relay and wait for its OK. */
export async function publishToRelay(
  event: RelayEventRow,
  url: string = config.relayUrl,
  timeoutMs = 5000,
): Promise<{ ok: boolean; message: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const ws = new WebSocket(url);
    const finish = (r: { ok: boolean; message: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // already closed
      }
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, message: "timeout" }), timeoutMs);
    ws.addEventListener("open", () => ws.send(JSON.stringify(["EVENT", event])));
    ws.addEventListener("message", (ev: MessageEvent) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg[0] === "OK" && msg[1] === event.id) finish({ ok: msg[2] === true, message: String(msg[3] ?? "") });
      } catch {
        // ignore non-JSON frames
      }
    });
    ws.addEventListener("error", () => finish({ ok: false, message: "relay unreachable" }));
  });
}

export type RestoreResult =
  | { ok: true }
  | { ok: false; code: "NOT_REMOVED" | "NO_COPY" }
  | { ok: false; code: "RELAY_REFUSED"; message: string };

/**
 * Undo a removal: clear the tombstone and re-publish the kept copy to the
 * relay (the ingester re-indexes it like any new event). The tombstone has to
 * be cleared first — the relay refuses a tombstoned id — and is put back if
 * the relay does not take the event, so a failed restore leaves the removal in
 * force rather than an event that is neither removed nor back. The relay lets
 * the copy in whatever has become of its author since (muted, banned from the
 * space, suspended), as long as it comes right after this. Deleted audio
 * blobs are not recoverable — a restored track needs its owner to re-upload —
 * and neither are the denylisted blobs a removed event took with it.
 */
export async function restoreEvent(eventId: string, actor: string, note?: string | null): Promise<RestoreResult> {
  const tomb = await getTombstone(eventId);
  if (!tomb || tomb.restored) return { ok: false, code: "NOT_REMOVED" };
  if (!tomb.event) return { ok: false, code: "NO_COPY" };
  await db.execute(
    sql`UPDATE relay.tombstones SET restored_at = NOW(), restored_by = ${actor} WHERE event_id = ${eventId}`,
  );
  forgetHiddenContent();
  const published = await publishToRelay(tomb.event);
  if (!published.ok) {
    await db.execute(
      sql`UPDATE relay.tombstones SET restored_at = NULL, restored_by = NULL WHERE event_id = ${eventId}`,
    );
    forgetHiddenContent();
    return { ok: false, code: "RELAY_REFUSED", message: published.message };
  }
  await logPlatformAudit(actor, "event_restore", tomb.event.pubkey, { eventId, kind: tomb.event.kind, note: note ?? undefined });
  return { ok: true };
}
