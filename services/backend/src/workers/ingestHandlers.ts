import { config } from "../config.js";
import { db } from "../db/connection.js";
import { profileCacheService } from "../services/profileCacheService.js";
import { spaceMembers } from "../db/schema/members.js";
import { spaces } from "../db/schema/spaces.js";
import { spaceActivityDaily, memberEngagement } from "../db/schema/analytics.js";
import { getRedis } from "../lib/redis.js";
import { getMeilisearchClient } from "../lib/meilisearch.js";
import { verifyEvent } from "../lib/nostr/eventVerifier.js";
import { enqueueNotification } from "../services/notificationEnqueue.js";
import { permissionService } from "../services/permissionService.js";
import { pushService } from "../services/pushService.js";
import { whoMuted } from "../services/muteListService.js";
import {
  EVERYONE_RE,
  isSilentWrap,
  KIND_GIFT_WRAP,
  REPOST_KINDS,
  isChatEdit,
  planNotifications,
  RELEASE_KINDS,
  releaseUrl,
  threadParentId,
  type PlanDeps,
} from "../lib/notifications/planNotifications.js";
import { capLine, mentionedInContent, UNKNOWN_NAME } from "../lib/notifications/notePreview.js";
import { watchedBy } from "../db/schema/notifications.js";
import { musicService } from "../services/musicService.js";
import { revisionService } from "../services/revisionService.js";
import { proposalService } from "../services/proposalService.js";
import { savedVersionService, addressableIdOf as savedVersionAddress } from "../services/savedVersionService.js";
import { eq, and, sql } from "drizzle-orm";
import { buildMusicSearchDoc, chipGenre, chipHashtags } from "../lib/musicSearchDoc.js";
import { escapeMsFilter } from "../lib/meiliFilter.js";
import { isIndexableMusic, isListedPublicMusic } from "../lib/musicListing.js";
import { SEARCHABLE_ADDRESS_KINDS, SEARCHABLE_KINDS } from "../lib/eventSearchDoc.js";
import { KIND_REPORT, parseReportEvent } from "../lib/reports/reportInput.js";
import { reportService } from "../services/reportService.js";
import { spaceReportService } from "../services/spaceReportService.js";
import { classifyOrigin } from "../services/reportFootprint.js";
import { contentService } from "../services/contentService.js";
import { addressDocsOf, indexEvent, syncAddressDocs } from "../services/eventSearchIndex.js";
import { feedService } from "../services/feedService.js";
import { suspensionService } from "../services/suspensionService.js";
import { accountDeletionService } from "../services/accountDeletionService.js";
import { addMember, leaveSpace } from "../services/membershipService.js";
import { memberMayView } from "../services/musicVisibility.js";
import { notBanned } from "../services/spaceStanding.js";
import { logSpaceAudit } from "../services/auditLog.js";
import { channelTagOf, defaultChatChannelId, openToAllMembers } from "../services/channelAccess.js";
import { ingestEventsRejected, recordIngestedEvent, recordIngestError } from "../lib/metrics/index.js";

/**
 * Per-event ingestion context (Decentralized Spaces, M3). The multi-relay
 * manager builds one per connection so handlers know how much to trust the source.
 */
export interface IngestContext {
  relayUrl: string;
  /** Whether this is our own platform relay (config.relayUrl). */
  isOwnRelay: boolean;
  /** Space ids this relay is allowed to affect; null = all (own relay only). */
  allowedSpaceIds: Set<string> | null;
  /** The relay's NIP-11 signing key (external relays) — required to trust 39000/39002. */
  relayPubkey?: string;
}

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

const redis = getRedis();

function getTagValue(event: NostrEvent, name: string): string | undefined {
  const tag = event.tags.find((t) => t[0] === name);
  return tag?.[1];
}

/**
 * Protected shape (docs/MUSIC_VISIBILITY.md): ANY valued `visibility` tag or
 * ANY valued `h` tag. Mirrors the relay's `visibility IS NOT NULL OR h_tag IS
 * NOT NULL` columns and services/musicVisibility.ts, so an unknown visibility
 * value hides rather than exposes and a value-less leading ["h"] cannot mask a
 * later real one.
 */
function isNonPublicEvent(event: Pick<NostrEvent, "tags">): boolean {
  return event.tags.some((t) => (t[0] === "visibility" || t[0] === "h") && !!t[1]);
}

function today(): string {
  return new Date().toISOString().split("T")[0];
}

/** Is a space id (from an h or d tag) one this relay may affect? */
function scopeAllows(ctx: IngestContext, spaceId: string | undefined): boolean {
  if (ctx.allowedSpaceIds === null) return true; // own relay: all spaces
  return spaceId != null && ctx.allowedSpaceIds.has(spaceId);
}

/** Trust 39000/39002 only from the relay's own signing key (NIP-29 authority). */
function metadataAuthored(ctx: IngestContext, event: NostrEvent): boolean {
  if (ctx.isOwnRelay) return true;
  return !!ctx.relayPubkey && event.pubkey === ctx.relayPubkey;
}

/** Which indexer (if any) an event maps to under a trust context. */
export type IngestAction =
  | "profile"
  | "reaction"
  | "chat"
  | "join"
  | "leave"
  | "groupMetadata"
  | "groupMembers"
  | "musicTrack"
  | "musicAlbum"
  | "proposal"
  | "deletion"
  | "moderatorDelete"
  | "giftWrap"
  | "report"
  | null;

export interface IngestPlan {
  action: IngestAction;
  /** Whether to add the event to the Meilisearch `events` index. */
  indexSearch: boolean;
}

/** NIP-29 "delete event": a moderator removing messages of a group. */
const KIND_MODERATOR_DELETE = 9005;

/**
 * PURE trust + routing decision — no side effects, so the security gates (own-relay
 * gate, allowedSpaceIds anti-poisoning, relay-key metadata authority) are
 * exhaustively unit-testable. `processEvent` dispatches on the result.
 */
export function planIngest(event: NostrEvent, ctx: IngestContext): IngestPlan {
  const action = decideAction(event, ctx);

  // The `events` search index backs the unauthenticated GET /search, so only
  // PUBLIC content may enter it: a space-scoped (h) or private/unlisted event
  // is member-/grantee-only on the relay and must not be searchable by anyone.
  // Own relay indexes every public searchable kind; an external relay could
  // only ever contribute h-tagged chat, which is never public, so it indexes
  // nothing.
  const indexSearch =
    SEARCHABLE_KINDS.includes(event.kind) && ctx.isOwnRelay && !isNonPublicEvent(event);

  return { action, indexSearch };
}

function decideAction(event: NostrEvent, ctx: IngestContext): IngestAction {
  switch (event.kind) {
    // Global kinds — own relay ONLY (a foreign relay must not be able to poison
    // the global profile / music / deletion paths).
    case 0:
      return ctx.isOwnRelay ? "profile" : null;
    case 31683:
      return ctx.isOwnRelay ? "musicTrack" : null;
    case 33123:
      return ctx.isOwnRelay ? "musicAlbum" : null;
    case 31685:
      return ctx.isOwnRelay ? "proposal" : null;
    case 5:
      return ctx.isOwnRelay ? "deletion" : null;
    // NIP-29 moderator delete → the space's audit log. Our relay stores one
    // only after checking the sender's authority; nobody else's word counts.
    case KIND_MODERATOR_DELETE:
      return ctx.isOwnRelay ? "moderatorDelete" : null;
    // NIP-59 gift wrap: opaque content, ephemeral author — the only thing we
    // learn is who it is FOR, and the only thing we do is plan a content-free
    // dm push (emitNotifications). Own relay only; never indexed.
    case KIND_GIFT_WRAP:
      return ctx.isOwnRelay ? "giftWrap" : null;
    // NIP-56 report → the moderation queue (app.reports). Own relay only: a
    // foreign relay must not be able to flood the operator's queue.
    case KIND_REPORT:
      return ctx.isOwnRelay ? "report" : null;

    // Space-scoped kinds — gated by allowedSpaceIds.
    case 7:
      return scopeAllows(ctx, getTagValue(event, "h")) ? "reaction" : null;
    case 9:
      return scopeAllows(ctx, getTagValue(event, "h")) ? "chat" : null;

    // Membership writes to app.space_members — own relay ONLY (a foreign relay's
    // 9021/9022 must not forge platform/A-lite membership).
    case 9021:
      return ctx.isOwnRelay && scopeAllows(ctx, getTagValue(event, "h")) ? "join" : null;
    case 9022:
      return ctx.isOwnRelay && scopeAllows(ctx, getTagValue(event, "h")) ? "leave" : null;

    // Relay-signed group state — trusted only from the relay's own key.
    case 39000:
      return scopeAllows(ctx, getTagValue(event, "d")) && metadataAuthored(ctx, event)
        ? "groupMetadata"
        : null;
    case 39002:
      return scopeAllows(ctx, getTagValue(event, "d")) && metadataAuthored(ctx, event)
        ? "groupMembers"
        : null;

    default:
      return null;
  }
}

/** The shape every check below relies on. An external relay's frame is only
 *  known to be JSON. */
function isEventShaped(event: NostrEvent): boolean {
  return (
    typeof event === "object" &&
    event !== null &&
    typeof event.id === "string" &&
    typeof event.pubkey === "string" &&
    typeof event.sig === "string" &&
    typeof event.content === "string" &&
    Number.isInteger(event.kind) &&
    Number.isInteger(event.created_at) &&
    Array.isArray(event.tags) &&
    event.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === "string"))
  );
}

/** Is this a version of something the search index holds by its address? Then
 *  the index has to follow it even when it is not public: an article made
 *  private takes its public version out of search. */
function replacesSearchDoc(event: NostrEvent, ctx: IngestContext): boolean {
  return ctx.isOwnRelay && SEARCHABLE_ADDRESS_KINDS.includes(event.kind);
}

/** Would anything be done with this event? Decided from its kind, tags and
 *  source alone, so a relay cannot make us check signatures on events we
 *  would then ignore. */
function isWanted(event: NostrEvent, ctx: IngestContext): boolean {
  const { action, indexSearch } = planIngest(event, ctx);
  return (
    action !== null ||
    indexSearch ||
    replacesSearchDoc(event, ctx) ||
    (ctx.isOwnRelay && NOTIFYING_KINDS.has(event.kind))
  );
}

/**
 * Route an event to the right indexer, applying the trust context computed by
 * {@link planIngest}. Nothing acts on it before its signature is verified.
 */
export async function processEvent(event: NostrEvent, ctx: IngestContext): Promise<void> {
  if (!isEventShaped(event)) {
    ingestEventsRejected.inc({ reason: "malformed" });
    return;
  }
  if (!isWanted(event, ctx)) {
    ingestEventsRejected.inc({ reason: "unwanted" });
    return;
  }
  if (!verifyEvent(event)) {
    ingestEventsRejected.inc({ reason: "invalid_signature" });
    return;
  }
  if (await authorBlocked(event)) {
    ingestEventsRejected.inc({ reason: "author_blocked" });
    return;
  }
  recordIngestedEvent(event.kind, event.created_at, ctx.isOwnRelay);

  try {
    await dispatchEvent(event, ctx);
  } catch (err) {
    recordIngestError(event.kind, "process");
    throw err;
  }
}

async function dispatchEvent(event: NostrEvent, ctx: IngestContext): Promise<void> {
  const { action, indexSearch } = planIngest(event, ctx);

  switch (action) {
    case "profile":
      await indexProfile(event);
      break;
    case "musicTrack":
      await indexMusicRelease(event, 31683);
      break;
    case "musicAlbum":
      await indexMusicRelease(event, 33123);
      break;
    case "proposal":
      await indexProposal(event);
      break;
    case "deletion":
      await processDeletion(event);
      break;
    case "moderatorDelete":
      await auditModeratorDelete(event);
      break;
    case "reaction":
      await indexReaction(event);
      break;
    case "chat":
      await indexChatMessage(event);
      break;
    case "join":
      await indexJoin(event);
      break;
    case "leave":
      await indexLeave(event);
      break;
    case "groupMetadata":
      await indexGroupMetadata(event);
      break;
    case "groupMembers":
      await indexGroupMembers(event);
      break;
    case "giftWrap":
      // Notification-only (see emitNotifications). The timestamp is what
      // GET /push/devices shows as ingestLastWrapAt: proof the gated wraps
      // REQ is live.
      await pushService.recordWrapIngested();
      break;
    case "report":
      await indexReport(event);
      break;
    case null:
      break;
  }

  if (indexSearch || replacesSearchDoc(event, ctx)) {
    try {
      await indexEvent(event);
    } catch (err) {
      // The sweep adds what is missing. A search engine that is away is no
      // reason to leave out the pushes below.
      console.error("[ingester] Failed to index an event for search:", (err as Error).message);
      recordIngestError(event.kind, "search_index");
    }
  }

  await emitNotifications(event, ctx);
}

/**
 * Events the platform no longer indexes or pushes for:
 *  - a suspended author's (the relay refuses their new writes; an external
 *    relay or a backfill can still replay old ones) or a shadowed author's
 *    (the relay keeps storing those, so they arrive here on every post) —
 *    except kind 5, so the account's own deletions still clean up search, and
 *    kind 9005: what a shadowed moderator deletes is gone for everyone, so it
 *    belongs in the space's log;
 *  - a deleted account's events dated at or before its vanish, and gift wraps
 *    addressed to it unless the account is back (the re-ingest block of the
 *    account-deletion tombstone).
 */
export async function authorBlocked(event: NostrEvent): Promise<boolean> {
  const kept = event.kind === 5 || event.kind === KIND_MODERATOR_DELETE;
  if (!kept && (await suspensionService.isSuspended(event.pubkey))) return true;
  const deleted = await accountDeletionService.deletedVanishTimes();
  if (deleted.size === 0) return false;
  const vanishAt = deleted.get(event.pubkey);
  if (vanishAt !== undefined && event.created_at <= vanishAt) return true;
  if (event.kind === KIND_GIFT_WRAP) {
    const recipient = getTagValue(event, "p");
    if (recipient && (await accountDeletionService.takesNoMessages(recipient))) return true;
  }
  return false;
}

async function indexReport(event: NostrEvent) {
  const input = parseReportEvent(event);
  if (!input) return;
  // Clients publish a kind 1984 to every relay they know: a report by an
  // outside account about content that is not here is stored closed
  // (lib/reports/foreignReport.ts) so the queue holds only what an operator
  // can act on.
  await reportService.file(input, { origin: await classifyOrigin(input) });
}

/**
 * Record a kind 9005 in its space's audit log, and close the reports it answers
 * there. One entry per author whose messages went: who removed them, whose they
 * were, and their ids (never the text). The authors come from the relay's own
 * deletion record, written before the 9005 is served, so an entry says only
 * what the relay actually did. The entry's id is derived from the event, so a
 * replay adds nothing.
 */
async function auditModeratorDelete(event: NostrEvent) {
  const spaceId = getTagValue(event, "h");
  const targets = [...new Set(event.tags.filter((t) => t[0] === "e" && t[1]).map((t) => t[1]))].slice(0, 100);
  if (!spaceId || targets.length === 0) return;
  // A relay-native group has no backend space, so no log to write to.
  const [space] = await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.id, spaceId)).limit(1);
  if (!space) return;

  const rows = (await db.execute(
    sql`SELECT event_id, pubkey FROM relay.deleted_events
        WHERE deleted_by = ${event.pubkey} AND event_id IN (${sql.join(targets.map((id) => sql`${id}`), sql`, `)})`,
  )) as unknown as Array<{ event_id: string; pubkey: string }>;
  const byAuthor = new Map<string, string[]>();
  for (const r of rows) {
    // Taking back their own message is not moderation.
    if (r.pubkey === event.pubkey) continue;
    byAuthor.set(r.pubkey, [...(byAuthor.get(r.pubkey) ?? []), r.event_id]);
  }

  let written = false;
  for (const [author, eventIds] of byAuthor) {
    const isNew = await logSpaceAudit({
      id: `del-${event.id.slice(0, 32)}-${author.slice(0, 16)}`,
      spaceId,
      actor: event.pubkey,
      action: "message_delete",
      target: author,
      details: { count: eventIds.length, eventIds },
    });
    written ||= isNew;
  }
  const settled = await spaceReportService.settleDeleted(spaceId, [...byAuthor.values()].flat(), event.pubkey);
  if (written || settled) {
    // Dynamic import: spaceSignalService → relayConnectionManager → this file.
    const { notifySpaceChanged } = await import("../services/spaceSignalService.js");
    notifySpaceChanged(spaceId, "moderation");
  }
}

// ─── Push notifications ──────────────────────────────────────────────
/** An `@everyone` reaches at most this many members with a device. */
export const EVERYONE_FANOUT_MAX = 2000;

// The kinds that can produce a push (lib/notifications/planNotifications).
// Own relay only — planNotifications re-checks, this just skips the lookups.
export const NOTIFYING_KINDS = new Set([1, 7, 9735, 9, KIND_GIFT_WRAP, ...REPOST_KINDS, ...RELEASE_KINDS]);

interface RelayEventRow {
  pubkey: string;
  kind: number;
  content: string;
  tags: string[][];
  is_public: boolean;
}

async function relayEvent(id: string): Promise<RelayEventRow | undefined> {
  try {
    // is_public gates what may reach a push BODY: an h-tagged (space-scoped)
    // event's content must never leak to a recipient who may not be a member.
    // The author is still returned so reply detection works for space notes.
    // tags: `imeta` says what a media URL without a file extension is.
    const rows = (await db.execute(
      sql`SELECT pubkey, kind, content, tags, (h_tag IS NULL) AS is_public FROM relay.events WHERE id = ${id} LIMIT 1`,
    )) as unknown as Array<{ pubkey: string; kind: number; content: string; tags: unknown; is_public: boolean }>;
    const row = rows[0];
    if (!row) return undefined;
    let tags: unknown = row.tags;
    if (typeof tags === "string") {
      try {
        tags = JSON.parse(tags);
      } catch {
        tags = [];
      }
    }
    const tagList = Array.isArray(tags) ? (tags.filter((t) => Array.isArray(t)) as string[][]) : [];
    return {
      pubkey: row.pubkey,
      kind: Number(row.kind),
      content: row.content,
      is_public: row.is_public && PREVIEW_KINDS.has(Number(row.kind)) && !isNonPublicEvent({ tags: tagList }),
      tags: tagList,
    };
  } catch {
    return undefined; // relay schema unavailable → degrade (mention, no preview)
  }
}

/** Kinds whose content is text (or a caption) somebody wrote to be read:
 *  notes, comments, polls, picture and video posts, articles. The words of
 *  anything else (a DM's ciphertext, a private track) stay out of a push. */
const PREVIEW_KINDS = new Set([1, 20, 21, 22, 1068, 1111, 30023, 34235, 34236]);

/** Names a push may show for one event, at most. */
const PLAN_NAMES_MAX = 12;
/** A name in a push title is cut here. A profile's name is whatever its
 *  owner typed: one of a few thousand characters makes the whole push too
 *  big for Expo, and with it everyone else's rows folded behind it. */
const PUSH_NAME_MAX = 60;

/** Gather everything the pure planner needs, each lookup best-effort. */
async function collectPlanDeps(event: NostrEvent): Promise<PlanDeps> {
  const lastE = [...event.tags].reverse().find((t) => t[0] === "e")?.[1];
  // The note this event points at: a reply's parent, or the note a like, a
  // repost or a zap is about (its words or its media go in the push).
  const referencedId =
    event.kind === 1
      ? threadParentId(event)
      : event.kind === 7 || REPOST_KINDS.has(event.kind)
        ? lastE
        : event.kind === 9735
          ? getTagValue(event, "e")
          : undefined;
  const referenced = referencedId ? await relayEvent(referencedId) : undefined;

  // Everyone the push may name: the author, and the people mentioned in the
  // text it previews (its own for a note, the liked note's for a like) —
  // "cc @mention" used to stand in for all of them.
  const namePubkeys = new Set<string>([event.pubkey]);
  // A space note's text never goes in its push (planNotifications), so
  // nobody it mentions needs a name.
  if (event.kind === 1 && !getTagValue(event, "h")) {
    for (const pk of mentionedInContent(event.content, event.tags)) namePubkeys.add(pk);
  }
  if (referenced?.is_public) {
    for (const pk of mentionedInContent(referenced.content, referenced.tags)) namePubkeys.add(pk);
  }
  if (event.kind === 9735) {
    // Prefetched unconditionally; the planner only USES it after verifying
    // the embedded 9734's signature.
    const description = getTagValue(event, "description");
    if (description) {
      try {
        const req = JSON.parse(description) as { pubkey?: string; content?: string };
        if (typeof req.pubkey === "string") namePubkeys.add(req.pubkey);
        if (typeof req.content === "string") for (const pk of mentionedInContent(req.content)) namePubkeys.add(pk);
      } catch {
        // malformed — planner drops the receipt
      }
    }
  }
  const names = new Map<string, string>();
  try {
    for (const p of await profileCacheService.getBatchProfiles([...namePubkeys].slice(0, PLAN_NAMES_MAX))) {
      const name = p.displayName?.trim() || p.name?.trim();
      if (name) names.set(p.pubkey, capLine(name, PUSH_NAME_MAX));
    }
  } catch {
    // no names → "someone"
  }

  let spaceName: string | undefined;
  // Space mentions (kind:9) and chat reactions (h-tagged kind:7) name the space.
  const spaceId = event.kind === 9 || event.kind === 7 ? getTagValue(event, "h") : undefined;
  if (spaceId) {
    try {
      const [row] = await db.select({ name: spaces.name }).from(spaces).where(eq(spaces.id, spaceId)).limit(1);
      spaceName = row?.name ? capLine(row.name, PUSH_NAME_MAX) : undefined;
    } catch {
      // unknown space → planner's fallback
    }
  }

  // `@everyone` in space chat: only when the author holds MENTION_EVERYONE
  // in that space (and channel) — it is a role permission, off for ordinary
  // members — and only the members who have somewhere to push to.
  let everyone: string[] = [];
  if (event.kind === 9 && spaceId && !isChatEdit(event) && EVERYONE_RE.test(event.content)) {
    try {
      // An untagged message sits in the default chat channel, and so do that
      // channel's overrides: leaving the tag out must not lift a denial.
      const channelId = channelTagOf(event.tags) ?? (await defaultChatChannelId(spaceId));
      const may = await permissionService.check(spaceId, event.pubkey, "MENTION_EVERYONE", channelId);
      if (may.allowed) {
        const rows = (await db.execute(sql`
          SELECT m.pubkey FROM app.space_members m
          WHERE m.space_id = ${spaceId}
            AND ${notBanned(sql`m.space_id`, sql`m.pubkey`)}
            AND (EXISTS (SELECT 1 FROM app.push_devices d WHERE d.pubkey = m.pubkey AND d.provider = 'expo')
              OR EXISTS (SELECT 1 FROM app.push_subscriptions s WHERE s.pubkey = m.pubkey))
          LIMIT ${EVERYONE_FANOUT_MAX}
        `)) as unknown as Array<{ pubkey: string }>;
        everyone = rows.map((r) => r.pubkey);
      }
    } catch {
      everyone = []; // unknown space or a lookup failure → no fan-out
    }
  }

  let watchers: string[] = [];
  const fansOut = RELEASE_KINDS.has(event.kind) || (event.kind === 1 && !threadParentId(event));
  if (fansOut) {
    try {
      const rows = await db
        .select({ watcher: watchedBy.watcherPubkey })
        .from(watchedBy)
        .where(eq(watchedBy.authorPubkey, event.pubkey));
      watchers = rows.map((r) => r.watcher);
    } catch {
      watchers = [];
    }
  }

  // A reaction to a space message opens its channel at the message: the
  // message's own `channel` tag, or the space's default chat channel when it
  // has none (where clients show it). Only a chat message of the space the
  // reaction names.
  let chatChannel: string | undefined;
  if (event.kind === 7 && spaceId && referenced?.kind === 9 && referenced.tags.some((t) => t[0] === "h" && t[1] === spaceId)) {
    try {
      chatChannel = channelTagOf(referenced.tags) ?? (await defaultChatChannelId(spaceId));
    } catch {
      chatChannel = undefined; // unknown → the push opens the space
    }
  }

  return {
    publicRelayUrl: config.publicRelayUrl,
    parentAuthorOf: (id) => (id === referencedId ? referenced?.pubkey : undefined),
    kindOf: (id) => (id === referencedId ? referenced?.kind : undefined),
    chatChannelOf: (id, space) => (id === referencedId && space === spaceId ? chatChannel : undefined),
    notePreviewOf: (id) => (id === referencedId && referenced?.is_public ? referenced.content : undefined),
    noteTagsOf: (id) => (id === referencedId && referenced?.is_public ? referenced.tags : undefined),
    // Never a hex stub: a person the profile cache has no name for is
    // "someone" (the app shows who once it is opened).
    displayName: (pk) => names.get(pk) ?? UNKNOWN_NAME,
    spaceName: () => spaceName,
    watchersOf: () => watchers,
    everyoneRecipients: (id) => (id === spaceId ? everyone : []),
  };
}

/** Was this gift wrap published by its own recipient (the sender's self-wrap)?
 *  The relay records it at ingest from the NIP-42 identity of the publishing
 *  socket (docs/DM_WIRE_CONTRACT.md §7.3) — replaces the client-declared
 *  POST /push/suppress, which taught the server per-message authorship.
 *  Degrades to "not self" so a schema hiccup means one extra push, never a
 *  missed one. */
export async function isSelfPublishedWrap(eventId: string): Promise<boolean> {
  try {
    const rows = (await db.execute(
      sql`SELECT self_published FROM relay.events WHERE id = ${eventId} LIMIT 1`,
    )) as unknown as Array<{ self_published: boolean | null }>;
    return rows[0]?.self_published === true;
  } catch {
    return false;
  }
}

/** The event whose channel a push is about: the target of a reaction or a
 *  repost (looked up in the relay's store), anything else itself. One whose target isn't
 *  stored is judged on its own tags. */
async function channelSourceOf(
  event: NostrEvent,
  targetEventId: unknown,
): Promise<{ kind: number; tags: string[][] }> {
  if ((event.kind !== 7 && !REPOST_KINDS.has(event.kind)) || typeof targetEventId !== "string") return event;
  const rows = (await db.execute(
    sql`SELECT kind, tags FROM relay.events WHERE id = ${targetEventId} LIMIT 1`,
  )) as unknown as Array<{ kind: number; tags: string[][] }>;
  return rows[0] ?? event;
}

/** Space pushes go only to people who may be shown the event they are about:
 *  members (never someone who left, or was removed or banned, however many
 *  messages still mention them) with its channel open to them
 *  (musicVisibility.ts `memberMayView`, the relay's read gate). An intent
 *  names its space, or the event's `h` tags do. A
 *  lookup that fails drops the push: a missed push beats telling someone
 *  about a channel hidden from them. */
async function viewableSpaceIntents<I extends { recipient: string; data?: Record<string, unknown> }>(
  event: NostrEvent,
  intents: I[],
): Promise<I[]> {
  const out: I[] = [];
  let source: { kind: number; tags: string[][] } | undefined;
  // An `@everyone` names every member of the space. Asking about each one
  // costs several queries, up to EVERYONE_FANOUT_MAX times, and in a channel
  // hidden from nobody the answer is the same for all of them: ask once.
  let openToMembers: boolean | undefined;
  for (const intent of intents) {
    try {
      if (intent.data?.everyone === true && typeof intent.data.spaceId === "string") {
        openToMembers ??= await openToAllMembers(intent.data.spaceId, event);
        if (openToMembers) {
          out.push(intent);
          continue;
        }
      }
      source ??= await channelSourceOf(event, intent.data?.targetEventId);
      const named = intent.data?.spaceId;
      const spaceIds =
        typeof named === "string"
          ? [named]
          : [...new Set(source.tags.filter((t) => t[0] === "h" && typeof t[1] === "string").map((t) => t[1]))];
      if (spaceIds.length === 0 || (await memberMayView(source, spaceIds, intent.recipient))) out.push(intent);
    } catch {
      // dropped, see above
    }
  }
  return out;
}

/** Did an operator take this event down and put it back? The relay refuses a
 *  removed id, so one that arrives with a tombstone was restored: it is
 *  published again, and was announced when it was new. */
async function wasPutBack(id: string): Promise<boolean> {
  try {
    const rows = (await db.execute(
      sql`SELECT 1 FROM relay.tombstones WHERE event_id = ${id} LIMIT 1`,
    )) as unknown as unknown[];
    return rows.length > 0;
  } catch {
    return false; // relay schema unavailable → a second push beats none
  }
}

/** Kinds whose own text a muted word or hashtag is looked for in. */
const MUTABLE_TEXT_KINDS = new Set([1, 9]);

/** What somebody wrote in the event, for the word check. A zap receipt is
 *  written by the wallet; the payer's comment is in the request it carries
 *  (the planner has checked that one's signature, or there is no intent). */
function writtenText(event: NostrEvent): string {
  if (event.kind !== 9735) return MUTABLE_TEXT_KINDS.has(event.kind) ? event.content : "";
  try {
    const { content } = JSON.parse(getTagValue(event, "description") ?? "") as { content?: unknown };
    return typeof content === "string" ? content : "";
  } catch {
    return "";
  }
}

/** Drops what a recipient's mute list covers (muteListService). A dm names no
 *  actor (nobody here knows who sent it), so it is never asked about: the
 *  phone drops a muted sender's message after decrypting it. */
async function unmutedIntents<I extends { recipient: string; data?: Record<string, unknown> }>(
  event: NostrEvent,
  intents: I[],
): Promise<I[]> {
  // One event, one actor: a zap's is the payer its verified request names.
  const actor = intents[0]?.data?.actor;
  if (typeof actor !== "string") return intents;
  const values = (name: string) => event.tags.filter((t) => t[0] === name && t[1]).map((t) => t[1]);
  const muted = await whoMuted(
    intents.map((i) => i.recipient),
    {
      actor,
      // A chat reply and a quote name their note in `q`, not `e`.
      threadIds: [...values("e"), ...values("q")],
      hashtags: MUTABLE_TEXT_KINDS.has(event.kind) ? values("t") : [],
      text: writtenText(event),
    },
  );
  return muted.size === 0 ? intents : intents.filter((i) => !muted.has(i.recipient));
}

/** Plan + enqueue pushes for one ingested event. Never throws into ingest. */
export async function emitNotifications(event: NostrEvent, ctx: IngestContext): Promise<void> {
  if (!ctx.isOwnRelay || !NOTIFYING_KINDS.has(event.kind)) return;
  try {
    if (event.kind === KIND_GIFT_WRAP) {
      if (await isSelfPublishedWrap(event.id)) return;
      // A typing wrap, or one its sender marked quiet (a receipt, an edit, a
      // delete), never pushes (planNotifications agrees); say so for the
      // recipient's diagnostics and skip the plan lookups.
      const recipient = getTagValue(event, "p");
      if (recipient && isSilentWrap(event, Math.floor(Date.now() / 1000))) {
        await pushService.recordDmOutcome(recipient, "signal");
        return;
      }
    }
    const deps = await collectPlanDeps(event);
    const planned = await unmutedIntents(event, planNotifications(event, ctx, deps));
    const intents = await viewableSpaceIntents(event, planned);
    if (intents.length === 0 || (await wasPutBack(event.id))) return;
    for (const intent of intents) {
      await enqueueNotification({
        pubkey: intent.recipient,
        type: intent.type,
        title: intent.title,
        body: intent.body,
        url: intent.url,
        collapseKey: intent.collapseKey,
        data: intent.data,
      });
    }
  } catch (err) {
    console.error("[notifications] emit failed:", (err as Error).message);
    recordIngestError(event.kind, "notifications");
  }
}

async function indexProfile(event: NostrEvent) {
  const result = await profileCacheService.upsert({
    pubkey: event.pubkey,
    createdAt: event.created_at,
    content: event.content,
  });
  if (!result || !result.applied) return;

  const { profile } = result;
  const ms = getMeilisearchClient();
  // updateDocuments (partial merge), NOT addDocuments (full replace): note_count
  // is owned by profileStatsComputer, and a replace would wipe it on every
  // kind:0 edit, silently collapsing the people ranking to zero.
  await ms.index("profiles").updateDocuments([
    {
      pubkey: event.pubkey,
      name: profile.name,
      display_name: profile.displayName,
      about: profile.about,
      nip05: profile.nip05,
      picture: profile.picture,
      has_nip05: !!profile.nip05,
    },
  ]);
}

async function indexChatMessage(event: NostrEvent) {
  const spaceId = getTagValue(event, "h");
  if (!spaceId) return;

  const date = today();

  await db
    .insert(spaceActivityDaily)
    .values({ spaceId, date, messageCount: 1, uniqueAuthors: 1, newMembers: 0, leftMembers: 0 })
    .onConflictDoUpdate({
      target: [spaceActivityDaily.spaceId, spaceActivityDaily.date],
      set: { messageCount: sql`${spaceActivityDaily.messageCount} + 1` },
    });

  await db
    .insert(memberEngagement)
    .values({ spaceId, pubkey: event.pubkey, date, messageCount: 1, reactionsGiven: 0, reactionsReceived: 0 })
    .onConflictDoUpdate({
      target: [memberEngagement.spaceId, memberEngagement.pubkey, memberEngagement.date],
      set: { messageCount: sql`${memberEngagement.messageCount} + 1` },
    });

}

/**
 * Live per-member reaction counters.
 *
 * Both columns written here are *provisional*: the daily rollup
 * (analyticsAggregator.runDailyAggregation) recomputes messageCount,
 * reactionsGiven and reactionsReceived wholesale from relay.events and is the
 * authority for the day. These increments only keep the current day's row
 * roughly live between rollups.
 */
async function indexReaction(event: NostrEvent) {
  const targetEventId = getTagValue(event, "e");
  if (!targetEventId) return;

  const spaceId = getTagValue(event, "h");
  if (!spaceId) return;

  const date = today();
  const targetPubkey = getTagValue(event, "p");

  await db
    .insert(memberEngagement)
    .values({ spaceId, pubkey: event.pubkey, date, messageCount: 0, reactionsGiven: 1, reactionsReceived: 0 })
    .onConflictDoUpdate({
      target: [memberEngagement.spaceId, memberEngagement.pubkey, memberEngagement.date],
      set: { reactionsGiven: sql`${memberEngagement.reactionsGiven} + 1` },
    });

  if (targetPubkey) {
    await db
      .insert(memberEngagement)
      .values({ spaceId, pubkey: targetPubkey, date, messageCount: 0, reactionsGiven: 0, reactionsReceived: 1 })
      .onConflictDoUpdate({
        target: [memberEngagement.spaceId, memberEngagement.pubkey, memberEngagement.date],
        set: { reactionsReceived: sql`${memberEngagement.reactionsReceived} + 1` },
      });
  }
}

/** The backend's mode for a space, or null when the backend doesn't know it. */
async function spaceModeOf(spaceId: string): Promise<string | null> {
  const [space] = await db
    .select({ spaceMode: spaces.spaceMode })
    .from(spaces)
    .where(eq(spaces.id, spaceId))
    .limit(1);
  return space?.spaceMode ?? null;
}

/** Is this person in the relay's own group right now? */
async function inRelayGroup(groupId: string, pubkey: string): Promise<boolean> {
  const rows = (await db.execute(
    sql`SELECT 1 FROM relay.group_members WHERE group_id = ${groupId} AND pubkey = ${pubkey}`,
  )) as unknown as unknown[];
  return rows.length > 0;
}

/** Did this person join the space after the relay took their leave request?
 *  Both times are the server's own, so nobody's clock matters. */
async function joinedSince(request: NostrEvent, spaceId: string): Promise<boolean> {
  const rows = (await db.execute(
    sql`SELECT 1 FROM app.space_members m JOIN relay.events e ON e.id = ${request.id}
         WHERE m.space_id = ${spaceId} AND m.pubkey = ${request.pubkey} AND m.joined_at > e.first_seen`,
  )) as unknown as unknown[];
  return rows.length > 0;
}

// The ingester reads events again after a restart, from its last cursor or,
// without one, from the beginning. A join or a leave that comes back must not
// undo what the person did since, so both handlers ask how things stand now.

async function indexJoin(event: NostrEvent) {
  const spaceId = getTagValue(event, "h");
  if (!spaceId) return;

  // Backend-owned membership (platform, A-lite) is granted only through the
  // REST join paths, which check listing, invites and bans; a relay join
  // request never adds it. Spaces the backend doesn't know have nothing to
  // mirror into.
  if ((await spaceModeOf(spaceId)) !== "nip29") return;
  // The relay decides: in a closed group a request waits for an admin.
  if (!(await inRelayGroup(spaceId, event.pubkey))) return;
  // It refuses these from someone banned; one from before the ban may still be
  // replayed, and ends here.
  await db.transaction((tx) => addMember(tx, spaceId, event.pubkey));
}

async function indexLeave(event: NostrEvent) {
  const spaceId = getTagValue(event, "h");
  if (!spaceId) return;

  const mode = await spaceModeOf(spaceId);
  if (mode === null) return;
  if (mode !== "nip29") {
    if (await joinedSince(event, spaceId)) return;
    // Same rules as DELETE /spaces/:id/members/me: the last admin stays,
    // a departing creator hands over ownership, the counter is recounted.
    const result = await leaveSpace(spaceId, event.pubkey);
    if (result === "left") {
      // Dynamic import: spaceSignalService → relayConnectionManager → this file.
      const { notifySpaceChanged } = await import("../services/spaceSignalService.js");
      notifySpaceChanged(spaceId, "members");
    }
    return;
  }

  if (await inRelayGroup(spaceId, event.pubkey)) return;
  await db
    .delete(spaceMembers)
    .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.pubkey, event.pubkey)));
}

async function indexGroupMetadata(event: NostrEvent) {
  const groupId = getTagValue(event, "d");
  if (!groupId) return;

  // Prefer tags (NIP-29), fall back to a JSON content blob.
  let meta: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(event.content);
    if (parsed && typeof parsed === "object") meta = parsed as Record<string, unknown>;
  } catch {
    // not JSON
  }
  const field = (name: string): string | undefined => {
    const value = getTagValue(event, name) ?? meta[name];
    return typeof value === "string" ? value : undefined;
  };

  // Only what the event states. A 39000 lists the fields its relay knows, and
  // one it leaves out says nothing about the value stored here; an empty
  // picture or about is a statement, and clears it. A name is never cleared.
  const name = field("name");
  const picture = field("picture");
  const about = field("about");
  const changes: { name?: string; picture?: string | null; about?: string | null } = {};
  if (name) changes.name = name;
  if (picture !== undefined) changes.picture = picture || null;
  if (about !== undefined) changes.about = about || null;
  if (Object.keys(changes).length === 0) return;

  await db.update(spaces).set(changes).where(eq(spaces.id, groupId));
}

/**
 * Mirror a NIP-29 group's member count (kind:39002 p-tags) into
 * `mirrored_member_count` — kept SEPARATE from app.space_members so foreign
 * 39002 data never affects the Rust relay's membership gating.
 */
async function indexGroupMembers(event: NostrEvent) {
  const groupId = getTagValue(event, "d");
  if (!groupId) return;
  const count = event.tags.filter((t) => t[0] === "p" && t[1]).length;
  await db.update(spaces).set({ mirroredMemberCount: count }).where(eq(spaces.id, groupId));
}

type MusicIndex = "tracks" | "albums";
type MusicDoc = Record<string, unknown>;

/**
 * processEvent is fire-and-forget per relay message, and every reconnect
 * replays the whole music backfill, so two versions of one release can be in
 * flight at once. Replacing an address's search doc is read-then-write against
 * Meilisearch, so work for one address runs strictly in arrival order. The
 * ingester runs in one process, so an in-process chain is enough.
 */
const musicAddressChains = new Map<string, Promise<unknown>>();

function inAddressOrder<T>(addr: string, work: () => Promise<T>): Promise<T> {
  const run = (musicAddressChains.get(addr) ?? Promise.resolve()).then(work);
  const settled = run.catch(() => undefined);
  musicAddressChains.set(addr, settled);
  void settled.then(() => {
    if (musicAddressChains.get(addr) === settled) musicAddressChains.delete(addr);
  });
  return run;
}

/**
 * Every search doc for one release address. Filters on the address itself
 * rather than scanning the author's first page of docs; a d-tag that
 * escapeMsFilter would alter falls back to the author filter, so the exact
 * compare still finds it.
 */
async function findAddressDocs(index: MusicIndex, addr: string, pubkey: string): Promise<MusicDoc[]> {
  const exact = escapeMsFilter(addr) === addr;
  const results = await getMeilisearchClient()
    .index(index)
    .search("", {
      filter: exact ? `addressable_id = "${addr}"` : `pubkey = "${escapeMsFilter(pubkey)}"`,
      limit: 1000,
    });
  return results.hits.filter((h: MusicDoc) => h.addressable_id === addr);
}

/**
 * Delete search docs and undo the genre/tag counts of the ones that were
 * counted (an unlisted track's doc never was). Safe to repeat: the SREM gate
 * means a doc found twice is only uncounted once.
 */
async function dropMusicDocs(index: MusicIndex, docs: MusicDoc[]) {
  if (docs.length === 0) return;
  await getMeilisearchClient()
    .index(index)
    .deleteDocuments(docs.map((h) => h.id as string));
  for (const h of docs) {
    const wasCounted = await redis.srem("music:counted_events", h.id as string);
    if (!wasCounted) continue;
    const hGenre = h.genre as string;
    const hTags = (h.hashtags as string[]) ?? [];
    if (hGenre) await redis.zincrby("music:genre_counts", -1, hGenre);
    for (const t of hTags) await redis.zincrby("music:tag_counts", -1, t);
  }
  await redis.zremrangebyscore("music:genre_counts", "-inf", "0");
  await redis.zremrangebyscore("music:tag_counts", "-inf", "0");
}

/**
 * Keep exactly one search doc per release address: its newest indexable
 * version. Docs are keyed by event id, so a newer version (an edit, a shared
 * project's owner-set change, a re-sign, a privatize, a moved stub) must drop
 * every older version's doc and undo its counts. Otherwise each public
 * republish leaves another hit behind and counts its genre again. An older
 * version that arrives late changes nothing.
 */
async function syncMusicSearchDocs(event: NostrEvent, kind: 31683 | 33123) {
  const index: MusicIndex = kind === 31683 ? "tracks" : "albums";
  const addr = `${kind}:${event.pubkey}:${getTagValue(event, "d") ?? ""}`;

  await inAddressOrder(addr, async () => {
    try {
      const others = (await findAddressDocs(index, addr, event.pubkey)).filter((h) => h.id !== event.id);
      if (others.some((h) => (h.created_at as number) > event.created_at)) return;
      await dropMusicDocs(index, others);
    } catch (err) {
      console.error(`[ingester] Failed to remove superseded ${index} docs:`, (err as Error).message);
      recordIngestError(event.kind, "search_index");
    }

    if (!isIndexableMusic(event.tags)) return;

    // Every public track is indexed (the doc carries `unlisted`, so browse/search
    // filter it while insights still enumerate it)...
    const ms = getMeilisearchClient();
    const write = ms.index(index).addDocuments([buildMusicSearchDoc(event, kind)]);
    await write;
    try {
      // ...and applied before the next version of this address looks for it.
      await write.waitTask({ timeout: 10_000 });
    } catch (err) {
      console.error(`[ingester] ${index} write still pending:`, (err as Error).message);
      recordIngestError(event.kind, "search_index");
    }

    // Only LISTED versions feed the genre/tag chip counts, so the counts match
    // what /music/browse returns. Albums never carry catalog:none.
    const listed = kind === 33123 || isListedPublicMusic(event.tags);
    if (!listed || !(await redis.sadd("music:counted_events", event.id))) return;
    // Each value is a member of a permanent sorted set: keep them chip-sized,
    // exactly as the search doc stores them (dropMusicDocs undoes from that).
    const genre = chipGenre(event.tags);
    const hashtags = chipHashtags(event.tags);
    const pipeline = redis.pipeline();
    if (genre) pipeline.zincrby("music:genre_counts", 1, genre);
    for (const tag of hashtags) pipeline.zincrby("music:tag_counts", 1, tag);
    if (genre || hashtags.length > 0) await pipeline.exec();
  });
}

/**
 * Flag fans whose saved version of this track/project is older than `event`.
 * Runs for public AND non-public events: a private project still
 * updates for the collaborators it is addressed to — but only for them, since
 * nobody else can fetch it. Never throws; a flagging failure must not stop
 * indexing.
 */
async function flagSavedVersions(event: NostrEvent) {
  try {
    const audience = isNonPublicEvent(event)
      ? event.tags.filter((t) => t[0] === "p" && t[1]).map((t) => t[1])
      : null;
    const flagged = await savedVersionService.flagUpdates(event, audience);
    await pushSavedVersionUpdates(event, flagged);
  } catch (err) {
    console.error("[ingester] Failed to flag saved versions:", (err as Error).message);
  }
}

/**
 * One `music_update` push per fan whose saved row was just flagged.
 * Only ever reached from the own relay (decideAction gates 31683/33123), and
 * only for rows flagUpdates actually moved — a backfill re-ingest flags
 * nobody, so it pushes to nobody. The author never gets one for their own
 * edit. Body carries the public title only; a non-public event reaches only
 * the fans it is addressed to (the audience flagUpdates was given).
 */
async function pushSavedVersionUpdates(event: NostrEvent, fans: string[]) {
  // A shared project is signed by its project key and names its
  // human holders ["p", x, "", "owner"]; they edited it, so they are not
  // fans to notify. Excluding is safe even when the tag is spoofed: naming
  // someone `owner` only mutes pushes about THIS event for them.
  const owners = new Set(
    event.tags.filter((t) => t[0] === "p" && t[1] && t[3] === "owner").map((t) => t[1]),
  );
  const saved = fans.filter((p) => p !== event.pubkey && !owners.has(p));
  const muted = await whoMuted(saved, { actor: event.pubkey });
  const recipients = saved.filter((p) => !muted.has(p));
  if (recipients.length === 0) return;
  const address = savedVersionAddress(event);
  if (!address) return;
  const noun = event.kind === 33123 ? "project" : "track";
  // A title is a name, not a note: capped, never rewritten.
  const title = capLine(getTagValue(event, "title") ?? "", 80);
  let actorName: string | undefined;
  try {
    const [p] = await profileCacheService.getBatchProfiles([event.pubkey]);
    actorName = p?.displayName?.trim() || p?.name?.trim() || undefined;
  } catch {
    // no name → tags
  }
  // No kind 0 (a project key has none unless the project is public): the
  // artist credit, then the release title, never a hex stub — and never the
  // word "untitled": a release without a title is "updated track".
  const artist = getTagValue(event, "artist")?.trim();
  for (const recipient of recipients) {
    await enqueueNotification({
      pubkey: recipient,
      type: "music_update",
      title: actorName ?? (artist ? capLine(artist, 80) : title || "soot"),
      body: title ? `updated ${noun}: ${title}` : `updated ${noun}`,
      url: releaseUrl(noun, address),
      collapseKey: `music_update:${recipient}`,
      data: { address, actor: event.pubkey, kind: event.kind, eventId: event.id },
    });
  }
}

async function indexMusicRelease(event: NostrEvent, kind: 31683 | 33123) {
  await flagSavedVersions(event);
  await syncMusicSearchDocs(event, kind);
  if (isNonPublicEvent(event)) return;

  const dTag = getTagValue(event, "d") ?? "";
  try {
    await revisionService.captureRevision(`${kind}:${event.pubkey}:${dTag}`, event);
  } catch (err) {
    const noun = kind === 31683 ? "track" : "album";
    console.error(`[ingester] Failed to capture ${noun} revision:`, (err as Error).message);
    recordIngestError(event.kind, "revision");
  }
}

async function indexProposal(event: NostrEvent) {
  try {
    await proposalService.indexProposal(event);
  } catch (err) {
    console.error("[ingester] Failed to index proposal:", (err as Error).message);
    recordIngestError(event.kind, "proposal");
  }
}

/**
 * The author of a kind 5's `e` target, from the two places that can still
 * say. The relay hard-deletes the target before it broadcasts the kind 5, so
 * relay.events usually no longer has the row; a public event's search doc
 * carries its author too. Undefined when neither knows the event.
 */
async function deletionTargetAuthor(targetId: string): Promise<string | undefined> {
  try {
    const rows = (await db.execute(
      sql`SELECT pubkey FROM relay.events WHERE id = ${targetId} LIMIT 1`,
    )) as unknown as { pubkey: string }[];
    if (rows[0]?.pubkey) return rows[0].pubkey;
  } catch {
    // relay schema unavailable: the search doc may still know
  }
  try {
    const doc = await getMeilisearchClient().index("events").getDocument<{ pubkey?: string }>(targetId);
    return doc?.pubkey;
  } catch {
    return undefined; // no such doc
  }
}

/**
 * Did the relay record `targetId` as deleted by `sender`? It does so for the
 * sender's own events and for ids it does not hold, never for an event it
 * holds from someone else. So for whatever our relay held this proves the
 * author (a space message is in no search index, and this is the only trace
 * left of one); for an event that lives on another relay it proves nothing.
 */
async function relayRecordedDeletion(targetId: string, sender: string): Promise<boolean> {
  try {
    const rows = (await db.execute(
      sql`SELECT 1 FROM relay.deleted_events WHERE event_id = ${targetId} AND pubkey = ${sender} LIMIT 1`,
    )) as unknown as unknown[];
    return rows.length > 0;
  } catch {
    return false; // relay schema unavailable
  }
}

/** Could this kind 5 name an article, a playlist or a video that is searchable
 *  by its address? One that lists the kinds it deletes says so; most take back
 *  a like, and are not worth a search. */
function mayNameSearchAddress(deletion: NostrEvent): boolean {
  const kinds = deletion.tags.filter((t) => t[0] === "k").map((t) => Number(t[1]));
  return kinds.length === 0 || kinds.some((k) => SEARCHABLE_ADDRESS_KINDS.includes(k));
}

/**
 * Take deleted events out of the stores that list events by id: pinned
 * messages, the trending snapshots and every cached personalized feed. Each
 * is attempted even when another fails; none may stop the deletion.
 *
 * `recorded` ids rest on relayRecordedDeletion alone. Trending and the feeds
 * list only what our relay held; a pin can also be of a message on a space's
 * own relay, so those ids are unpinned only in spaces our relay hosts.
 */
async function clearDeletedEventReferences(deletion: NostrEvent, proven: string[], recorded: string[]) {
  const all = [...proven, ...recorded];
  if (all.length === 0) return;
  const results = await Promise.allSettled([
    contentService.unpinEvents(proven),
    contentService.unpinEventsOnOwnRelay(recorded),
    feedService.removeFromTrending(all),
    feedService.removeFromPersonalizedFeeds(all),
  ]);
  for (const result of results) {
    if (result.status === "fulfilled") continue;
    console.error("[ingester] Failed to clear a deleted event's references:", (result.reason as Error).message);
    recordIngestError(deletion.kind, "deletion");
  }
}

/**
 * What is stored under a deleted release's address goes with it. When the
 * release was published again after this deletion, its address is in use: then
 * only what dates from before the deletion goes. An old kind 5 can arrive again
 * at any time, and must not take the new release's history with it.
 */
async function forgetDeletedRelease(kind: number, pubkey: string, dTag: string, deletedAt: number) {
  const addr = `${kind}:${pubkey}:${dTag}`;
  const live = (await db.execute(
    sql`SELECT 1 FROM relay.events
        WHERE kind = ${kind} AND pubkey = ${pubkey}
          AND tags @> ${JSON.stringify([["d", dTag]])}::jsonb
        LIMIT 1`,
  )) as unknown[];
  if (live.length === 0) return musicService.forgetRelease(addr);
  await revisionService.deleteRevisions(addr, deletedAt);
  await savedVersionService.releaseDeleted(addr, deletedAt);
}

/**
 * A release that its author now keeps on another relay gets no newer version
 * here that would replace its search doc: the kind 5 names the old version by
 * its event id. Returns the ids that were the sender's.
 */
async function dropMusicVersions(deletion: NostrEvent, ids: string[]): Promise<string[]> {
  // Most kind 5s take back a like, and say which kinds they delete.
  const kinds = deletion.tags.filter((t) => t[0] === "k").map((t) => t[1]);
  const dropped: string[] = [];
  for (const [kind, index] of [["31683", "tracks"], ["33123", "albums"]] as const) {
    if (kinds.length > 0 && !kinds.includes(kind)) continue;
    for (const id of ids) {
      try {
        const doc = await getMeilisearchClient().index(index).getDocument<MusicDoc>(id);
        if (doc.pubkey !== deletion.pubkey) continue;
        await inAddressOrder(doc.addressable_id as string, () => dropMusicDocs(index, [doc]));
        dropped.push(id);
      } catch (err) {
        // No such document, or no release of this kind yet.
        if (/_not_found$/.test((err as { cause?: { code?: string } }).cause?.code ?? "")) continue;
        console.error(`[ingester] Failed to delete a version from ${index}:`, (err as Error).message);
        recordIngestError(deletion.kind, "search_index");
      }
    }
  }
  return dropped;
}

async function processDeletion(event: NostrEvent) {
  const ms = getMeilisearchClient();

  const dedupeKey = `ingester:deletion:${event.id}`;
  const alreadyProcessed = await redis.get(dedupeKey);
  if (alreadyProcessed) return;
  await redis.set(dedupeKey, "1", "EX", 604800);

  // Event ids this deletion has shown to be its sender's own: by address for
  // an `a` tag, by deletionTargetAuthor for an `e` tag. Their references are
  // cleared once, after every tag is read.
  const deletedIds = new Set<string>();
  const recordedIds = new Set<string>();
  // The deleted addresses that are keys of the `events` index, and the `e`
  // targets nobody knows any more: one of those can be a version of such an
  // address, whose document is not keyed by the version's id.
  const searchableAddresses = new Set<string>();
  const unknownIds = new Set<string>();
  const proposalAddresses: string[] = [];

  // A kind 5 may name many targets; each costs database and search calls,
  // so only the first MAX_DELETION_TARGETS of each sort are acted on. Only
  // the author's own addresses count toward it, so an album's kind 5 (the
  // album plus every track) isn't cut short by foreign tags.
  const ownAddressTags = event.tags.filter(
    (t) => t[0] === "a" && typeof t[1] === "string" && t[1].split(":")[1] === event.pubkey,
  );
  for (const tag of ownAddressTags.slice(0, MAX_DELETION_TARGETS)) {
    const addr = tag[1];
    const [kindStr, addrPubkey, ...dParts] = addr.split(":");
    const dTag = dParts.join(":");
    if (addrPubkey !== event.pubkey) continue;
    const kind = parseInt(kindStr, 10);

    if (kind === 31683 || kind === 33123) {
      const index = kind === 31683 ? "tracks" : "albums";
      try {
        await db.execute(
          sql`DELETE FROM relay.events
              WHERE kind = ${kind}
                AND pubkey = ${addrPubkey}
                AND tags @> ${JSON.stringify([["d", dTag]])}::jsonb
                AND created_at <= ${event.created_at}`,
        );
      } catch (err) {
        console.error(`[ingester] Failed to delete ${index} from relay DB:`, err);
        recordIngestError(event.kind, "deletion");
      }
      try {
        await inAddressOrder(addr, async () => {
          const docs = await findAddressDocs(index, addr, addrPubkey);
          const gone = docs.filter((h) => (h.created_at as number) <= event.created_at);
          for (const h of gone) deletedIds.add(h.id as string);
          await dropMusicDocs(index, gone);
        });
      } catch (err) {
        console.error(`[ingester] Failed to delete ${index} from Meilisearch:`, err);
        recordIngestError(event.kind, "search_index");
      }
      try {
        await forgetDeletedRelease(kind, addrPubkey, dTag, event.created_at);
      } catch (err) {
        console.error("[ingester] Failed to clear a deleted release's data:", (err as Error).message);
        recordIngestError(event.kind, "deletion");
      }
    } else if (kind === 31685) {
      proposalAddresses.push(addr);
    } else if (SEARCHABLE_ADDRESS_KINDS.includes(kind)) {
      searchableAddresses.add(`${kind}:${addrPubkey}:${dTag}`);
    }
  }

  const eventTargets = event.tags
    .filter((t) => t[0] === "e" && HEX64_RE.test(t[1] ?? ""))
    .slice(0, MAX_DELETION_TARGETS);

  try {
    await proposalService.withdraw(
      event.pubkey,
      { addresses: proposalAddresses, eventIds: eventTargets.map((t) => t[1]) },
      event.created_at,
    );
  } catch (err) {
    console.error("[ingester] Failed to withdraw deleted proposals:", (err as Error).message);
    recordIngestError(event.kind, "proposal");
  }

  for (const tag of eventTargets) {
    const author = await deletionTargetAuthor(tag[1]);
    if (author === undefined) {
      unknownIds.add(tag[1]);
      if (await relayRecordedDeletion(tag[1], event.pubkey)) recordedIds.add(tag[1]);
    }
    if (author !== event.pubkey) continue;
    deletedIds.add(tag[1]);
    try {
      await ms.index("events").deleteDocument(tag[1]);
    } catch {
      // doc may not exist
    }
  }
  for (const id of await dropMusicVersions(event, eventTargets.map((t) => t[1]))) deletedIds.add(id);

  if (searchableAddresses.size > 0 || (unknownIds.size > 0 && mayNameSearchAddress(event))) {
    try {
      // One search answers for every target: only the sender's own documents.
      for (const doc of await addressDocsOf(event.pubkey)) {
        if (!doc.address) continue;
        const byAddress = searchableAddresses.has(doc.address) && doc.created_at <= event.created_at;
        if (!byAddress && !unknownIds.has(doc.event_id)) continue;
        deletedIds.add(doc.event_id);
        searchableAddresses.add(doc.address);
      }
      await syncAddressDocs([...searchableAddresses]);
    } catch (err) {
      console.error("[ingester] Failed to take deleted addresses out of search:", (err as Error).message);
      recordIngestError(event.kind, "search_index");
    }
  }

  await clearDeletedEventReferences(event, [...deletedIds], [...recordedIds]);
}

const HEX64_RE = /^[0-9a-f]{64}$/;
/** Most `a` and most `e` targets acted on per kind 5. */
const MAX_DELETION_TARGETS = 100;
