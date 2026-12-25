import { and, asc, eq, gt, lte, sql, type SQL } from "drizzle-orm";
import { db } from "../db/connection.js";
import { accountDeletions, type OwnedSpacesMode } from "../db/schema/reports.js";
import { spaces } from "../db/schema/spaces.js";
import { config } from "../config.js";
import { getRedis } from "../lib/redis.js";
import { getMeilisearchClient } from "../lib/meilisearch.js";
import { escapeMsFilter } from "../lib/meiliFilter.js";
import { failureReason } from "../lib/failureReason.js";
import { verifyEvent } from "../lib/nostr/eventVerifier.js";
import { musicService } from "./musicService.js";
import { dropClaim, lockBlob, removeUnclaimed } from "./blobStore.js";
import { cloudflareTunnelService } from "./cloudflareTunnelService.js";
import { suspensionService } from "./suspensionService.js";
import { trimTrailing } from "../lib/trimTrailing.js";

/**
 * Account deletion (App Store 5.1.1(v), NIP-62).
 *
 * Deletes what THIS operator controls: its database, relay, search index and
 * blob store. Copies on other relays are covered only by the user's
 * ALL_RELAYS NIP-62 request to vanish, which is a request and nothing more.
 *
 * Two ways in: DELETE /account, and such a request that our relay took from
 * some other client (relayDeletionRequests.ts).
 *
 * Idempotent: `app.account_deletions` is the tombstone. Every step is a
 * delete-where, so a repeat call (or the boot-time resume) re-runs the whole
 * purge safely; step counts accumulate across runs. Each one takes only what
 * is from before the request (`Bound`): by the time a purge runs again, the
 * account may be in use again.
 *
 * Retained on purpose (and why): the tombstone + kind 62 (proof of the request,
 * blocks re-ingest; the relay has the event of a request that came through it);
 * bans / timed mutes targeting the pubkey (abuse prevention in surviving
 * spaces); what it decided about others as a moderator or admin (`banned_by`,
 * `muted_by`, `resolved_by`, `reviewer_pubkey`), moderation_audit_log,
 * relay.tombstones and relay.suspended_pubkeys (moderation / legal record); the
 * relay's list of deleted events, which keeps them from coming back; reports
 * against the pubkey; aggregate counters. Reports the user FILED keep their row
 * with the reporter nulled (owner decision 2026-09-30).
 */

export const KIND_VANISH = 62;
export const ALL_RELAYS = "ALL_RELAYS";
/** How far the signed kind 62 may be from now. */
export const VANISH_MAX_SKEW_SEC = 600;
/** How long one `resumePending` goes on with requests that came through the
 *  relay. */
const RELAY_PURGES_MS = 3 * 60_000;

export interface VanishEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface Rejection {
  status: number;
  code: string;
  error: string;
}

/** A relay URL the way the relay compares its own: without the scheme, a
 *  default port and trailing slashes. */
function relayAddress(url: string): string {
  const rest = url.trim().toLowerCase().replace(/^[a-z]+:\/\//, "");
  return trimTrailing(rest, "/").replace(/:(?:80|443)$/, "");
}

/** Is the request addressed to this relay, by URL or as one of all? */
function namesUs(ev: Pick<VanishEvent, "tags">, relayUrls: string[] = [config.publicRelayUrl]): boolean {
  const own = relayUrls.map(relayAddress);
  return ev.tags.some(
    ([name, url]) => name === "relay" && typeof url === "string" && (url === ALL_RELAYS || own.includes(relayAddress(url))),
  );
}

/** Pure validation of the second proof of intent (the signed kind 62). */
export function validateVanishEvent(
  ev: VanishEvent,
  authedPubkey: string,
  nowSec: number,
  opts: { relayUrls?: string[]; checkFreshness?: boolean } = {},
): Rejection | null {
  if (!verifyEvent(ev)) {
    return { status: 400, code: "INVALID_EVENT", error: "vanishEvent signature does not verify" };
  }
  if (ev.pubkey !== authedPubkey) {
    return { status: 403, code: "FORBIDDEN", error: "vanishEvent is signed by another key" };
  }
  if (ev.kind !== KIND_VANISH || !namesUs(ev, opts.relayUrls)) {
    return {
      status: 400,
      code: "INVALID_VANISH_TARGET",
      error: "vanishEvent must be kind 62 with a relay tag naming this relay or ALL_RELAYS",
    };
  }
  if ((opts.checkFreshness ?? true) && Math.abs(nowSec - ev.created_at) > VANISH_MAX_SKEW_SEC) {
    return { status: 400, code: "STALE_EVENT", error: "vanishEvent created_at is more than 10 minutes off" };
  }
  return null;
}

/** What counts as from before the request. A row goes by its own time, up to
 *  the moment the request was taken; an event by its date, up to that of the
 *  signed request. */
interface Bound {
  /** For a timestamp column. A row without a time is an old one. */
  before: (column: string) => SQL;
  /** For columns that hold a number, in their unit. */
  ms: number;
  sec: number;
  /** For events, and rows dated like the event they come from. */
  eventSec: number;
}

/** A Date is cut to milliseconds; the rows of the last one count as before. */
const boundMs = (requestedAt: Date) => requestedAt.getTime() + 1;

function boundOf(row: DeletionRow): Bound {
  const ms = boundMs(row.requestedAt);
  const at = new Date(ms).toISOString();
  return {
    before: (column) => sql`(${sql.raw(column)} <= ${at}::timestamptz) IS NOT FALSE`,
    ms,
    sec: Math.floor(ms / 1000),
    eventSec: row.vanishCreatedAt,
  };
}

/** The spaces a purge will meet that nobody has decided on: those the account
 *  created, after `decided` (a request whose choice still waits for its purge)
 *  and up to `until` (a request that is on record already). */
export async function undecidedSpaces(
  pubkey: string,
  { decided, until }: { decided?: Date; until?: Date },
): Promise<Array<{ id: string; name: string }>> {
  return db
    .select({ id: spaces.id, name: spaces.name })
    .from(spaces)
    .where(
      and(
        eq(spaces.creatorPubkey, pubkey),
        decided && gt(spaces.createdAt, boundMs(decided)),
        until && lte(spaces.createdAt, boundMs(until)),
      ),
    )
    .orderBy(spaces.id);
}

/** Rows a data-modifying statement touched, without shipping them back. */
async function affected(statement: SQL, runner: { execute: typeof db.execute } = db): Promise<number> {
  const rows = (await runner.execute(
    sql`WITH d AS (${statement} RETURNING 1) SELECT COUNT(*)::int AS n FROM d`,
  )) as unknown as Array<{ n: number }>;
  return rows[0]?.n ?? 0;
}

async function exists(query: SQL): Promise<boolean> {
  return ((await db.execute(sql`${query} LIMIT 1`)) as unknown as unknown[]).length > 0;
}

async function delRedisPattern(pattern: string, goes: (key: string) => boolean = () => true): Promise<number> {
  const redis = getRedis();
  let cursor = "0";
  let n = 0;
  do {
    const [next, found] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 200);
    cursor = next;
    const keys = found.filter(goes);
    if (keys.length > 0) n += await redis.del(...keys);
  } while (cursor !== "0");
  return n;
}

/** Redis keys kept per release of the account (`<name>:<kind>:<pubkey>:<d>`,
 *  some with a date behind it), except those of releases that are there now. */
async function delReleaseKeys(kind: number, pubkey: string): Promise<number> {
  const current = (await db.execute(
    sql`SELECT d_tag FROM relay.events WHERE pubkey = ${pubkey} AND kind = ${kind} AND d_tag IS NOT NULL`,
  )) as unknown as Array<{ d_tag: string }>;
  const prefix = `:${kind}:${pubkey}:`;
  return delRedisPattern(`*${prefix}*`, (key) => {
    const rest = key.slice(key.indexOf(prefix) + prefix.length);
    return !current.some(({ d_tag }) => rest === d_tag || rest.startsWith(`${d_tag}:`));
  });
}

type StepFn = (pubkey: string, until: Bound) => Promise<number>;
type DeletionRow = typeof accountDeletions.$inferSelect;

/** Files named by what the account has published since the request. */
const filesNamedSince = (pubkey: string, eventSec: number) => sql`
  SELECT found.sha[1] FROM relay.events e
  CROSS JOIN LATERAL regexp_matches(e.tags::text || ' ' || e.content, '[0-9a-f]{64}', 'g') AS found(sha)
  WHERE e.pubkey = ${pubkey} AND e.created_at > ${eventSec}`;

/** Nobody but the account is in the space `s`. */
const nobodyElseIn = (pubkey: string) => sql`(
  NOT EXISTS (SELECT 1 FROM app.space_members m WHERE m.space_id = s.id AND m.pubkey <> ${pubkey})
  AND NOT EXISTS (SELECT 1 FROM relay.group_members g WHERE g.group_id = s.id AND g.pubkey <> ${pubkey}))`;

/** The account has used its space `s` since the request: it has written there
 *  or made an invite. A channel does not say who made it, so a new one counts
 *  where nobody else could have. */
const usedSince = (pubkey: string, { before, eventSec }: Bound) => sql`(
  EXISTS (SELECT 1 FROM relay.events e
          WHERE e.pubkey = ${pubkey} AND e.created_at > ${eventSec} AND e.h_tags @> ARRAY[s.id])
  OR EXISTS (SELECT 1 FROM app.invites i
             WHERE i.space_id = s.id AND i.created_by = ${pubkey} AND NOT ${before("i.created_at")})
  OR (${nobodyElseIn(pubkey)}
      AND EXISTS (SELECT 1 FROM app.space_channels c WHERE c.space_id = s.id AND NOT ${before("c.created_at")})))`;

/** The purge, in the order the spec lists it. */
const STEPS: Array<[string, StepFn]> = [
  // 2. Outbound contact — nothing may reach this person any more.
  [
    "outbound",
    async (pk, { before }) => {
      let n = 0;
      // A phone or browser counts from its last registration, which every app
      // start repeats; settings from their last change.
      n += await affected(sql`DELETE FROM app.push_devices WHERE pubkey = ${pk} AND ${before("last_seen_at")}`);
      n += await affected(sql`DELETE FROM app.push_subscriptions WHERE pubkey = ${pk} AND ${before("created_at")}`);
      n += await affected(sql`DELETE FROM app.notification_queue WHERE pubkey = ${pk} AND ${before("created_at")}`);
      n += await affected(
        sql`DELETE FROM app.notification_preferences WHERE pubkey = ${pk} AND ${before("updated_at")}`,
      );
      n += await affected(
        sql`UPDATE app.notification_preferences SET watched_pubkeys = watched_pubkeys - ${pk}
            WHERE watched_pubkeys ? ${pk} AND ${before("updated_at")}`,
      );
      // The index of those lists: a row that no list backs any more.
      n += await affected(
        sql`DELETE FROM app.watched_by w WHERE (w.author_pubkey = ${pk} OR w.watcher_pubkey = ${pk})
            AND NOT EXISTS (SELECT 1 FROM app.notification_preferences p
                            WHERE p.pubkey = w.watcher_pubkey AND p.watched_pubkeys ? w.author_pubkey)`,
      );
      n += await delRedisPattern(`notif:*:${pk}`);
      n += await delRedisPattern(`notif:*:${pk}:*`);
      return n;
    },
  ],
  // 3. Identity.
  [
    "identity",
    async (pk, { before, eventSec }) => {
      let n = 0;
      n += await affected(sql`DELETE FROM app.nip05_identities WHERE pubkey = ${pk} AND ${before("created_at")}`);
      // A profile's `created_at` is the date of its event.
      n += await affected(sql`DELETE FROM app.cached_profiles WHERE pubkey = ${pk} AND COALESCE(created_at, 0) <= ${eventSec}`);
      n += await affected(sql`DELETE FROM app.account_clients WHERE pubkey = ${pk} AND ${before("last_seen")}`);
      // Reports this person filed stay (moderation record), reporter removed.
      n += await affected(
        sql`UPDATE app.reports SET reporter_pubkey = NULL WHERE reporter_pubkey = ${pk} AND ${before("created_at")}`,
      );
      // Every start of the account's tunnel renews `updated_at`.
      if (await exists(sql`SELECT 1 FROM app.relay_tunnels WHERE owner_pubkey = ${pk} AND ${before("updated_at")}`)) {
        n += await cloudflareTunnelService.deprovision(pk);
      }
      return n;
    },
  ],
  // 4. Owned spaces — per the caller's explicit choice; a request that came
  //    through the relay has none. One the account has used since the request
  //    stays, and stays its own.
  [
    "ownedSpaces",
    async (pk, until) => {
      const [row] = await db
        .select({ choice: accountDeletions.ownedSpaces })
        .from(accountDeletions)
        .where(eq(accountDeletions.pubkey, pk));
      const owned = sql`s.creator_pubkey = ${pk} AND s.created_at <= ${until.ms}`;
      return db.transaction(async (tx) => {
        // Whoever is adding something to one of them, or joining, holds a lock
        // on it: wait for that, and the next statement sees what it was.
        await tx.execute(sql`SELECT 1 FROM app.spaces s WHERE ${owned} ORDER BY s.id FOR UPDATE`);
        const unused = sql`${owned} AND NOT ${usedSince(pk, until)}`;
        if (row?.choice === "delete") {
          // Same as DELETE /spaces/:id: CASCADE clears channels, members, roles, invites, tags.
          return affected(sql`DELETE FROM app.spaces s WHERE ${unused}`, tx);
        }
        // Nobody was asked: a space with no other member goes, for nobody would
        // be left who may remove it. The members of a relay-native space are
        // the relay's to know, so those are not judged here.
        const alone = row?.choice
          ? 0
          : await affected(
              sql`DELETE FROM app.spaces s WHERE ${unused} AND s.space_mode <> 'nip29' AND ${nobodyElseIn(pk)}`,
              tx,
            );
        // Orphan: remaining MANAGE_SPACE holders keep it (authz's legacy fallback).
        return alone + (await affected(sql`UPDATE app.spaces s SET creator_pubkey = NULL WHERE ${unused}`, tx));
      });
    },
  ],
  // 5. Memberships.
  [
    "memberships",
    async (pk, { before, ms, eventSec }) => {
      let n = 0;
      // A space step 4 has left to the account keeps its place in it: the
      // account could not get in without.
      const elsewhere = (space: "space_id" | "group_id") =>
        sql`${sql.raw(space)} NOT IN (SELECT id FROM app.spaces WHERE creator_pubkey = ${pk})`;
      // One statement: the count drops only for membership rows this run
      // actually deleted, so a retry or a concurrent run (the request and the
      // pending-deletion worker) can never decrement twice.
      const left = (await db.execute(
        sql`WITH gone AS (DELETE FROM app.space_members WHERE pubkey = ${pk} AND ${before("joined_at")}
                              AND ${elsewhere("space_id")} RETURNING space_id),
                 dec AS (UPDATE app.spaces SET member_count = GREATEST(member_count - 1, 0)
                         WHERE id IN (SELECT space_id FROM gone) RETURNING 1)
            SELECT COUNT(*)::int AS n FROM gone`,
      )) as unknown as Array<{ n: number }>;
      n += left[0]?.n ?? 0;
      n += await affected(
        sql`DELETE FROM app.member_roles WHERE pubkey = ${pk} AND ${before("assigned_at")} AND ${elsewhere("space_id")}`,
      );
      n += await affected(
        sql`DELETE FROM app.member_onboarding_state WHERE pubkey = ${pk} AND ${before("created_at")} AND ${elsewhere("space_id")}`,
      );
      n += await affected(sql`DELETE FROM app.member_engagement WHERE pubkey = ${pk} AND date <= ${new Date(ms).toISOString().slice(0, 10)}`);
      n += await affected(
        sql`DELETE FROM app.space_feed_sources WHERE pubkey = ${pk} AND ${before("added_at")} AND ${elsewhere("space_id")}`,
      );
      n += await affected(sql`DELETE FROM app.invites WHERE created_by = ${pk} AND ${before("created_at")}`);
      n += await affected(sql`DELETE FROM app.listing_requests WHERE requester_pubkey = ${pk} AND ${before("created_at")}`);
      // A space keeps its relay, not who named it (the column takes no NULL).
      n += await affected(
        sql`UPDATE app.space_relays SET registered_by = '' WHERE registered_by = ${pk} AND ${before("created_at")}`,
      );
      n += await affected(sql`DELETE FROM app.pinned_messages WHERE pinned_by = ${pk} AND ${before("pinned_at")}`);
      n += await affected(sql`DELETE FROM app.scheduled_messages WHERE scheduled_by = ${pk} AND ${before("created_at")}`);
      n += await affected(
        sql`DELETE FROM relay.group_members WHERE pubkey = ${pk} AND ${before("joined_at")} AND ${elsewhere("group_id")}`,
      );
      n += await affected(
        sql`DELETE FROM relay.group_roles WHERE pubkey = ${pk} AND ${before("assigned_at")} AND ${elsewhere("group_id")}`,
      );
      n += await affected(
        sql`DELETE FROM relay.group_member_changes WHERE pubkey = ${pk} AND changed_at <= ${eventSec} AND ${elsewhere("group_id")}`,
      );
      return n;
    },
  ],
  // 6. Music — as an artist through the existing deleteMusic cleanup, then as
  //    a listener.
  [
    "music",
    async (pk, { before, sec, eventSec }) => {
      let n = 0;
      const owned = (await db.execute(
        sql`SELECT DISTINCT kind, d_tag FROM relay.events
            WHERE pubkey = ${pk} AND kind IN (31683, 33123) AND d_tag IS NOT NULL AND created_at <= ${eventSec}`,
      )) as unknown as Array<{ kind: number; d_tag: string }>;
      // Which of their files go is for step 7 to say.
      for (const m of owned) {
        if (await musicService.deleteMusic(m.kind, pk, m.d_tag, { keep: "all", upTo: eventSec })) n += 1;
      }
      // Whatever is kept per release goes by its owner's key: when the relay
      // honoured the request first, the loop above finds no release any more.
      // A release that is there now keeps its own.
      for (const kind of [31683, 33123]) {
        const gone = sql`addressable_id LIKE ${`${kind}:${pk}:%`} AND NOT EXISTS (
          SELECT 1 FROM relay.events e
          WHERE e.pubkey = ${pk} AND e.kind = ${kind} AND addressable_id = ${`${kind}:${pk}:`} || e.d_tag)`;
        n += await affected(sql`DELETE FROM app.music_play_daily WHERE ${gone}`);
        n += await affected(sql`DELETE FROM app.music_play_listeners WHERE ${gone}`);
        n += await affected(sql`DELETE FROM app.saved_album_versions WHERE ${gone}`);
        n += await delReleaseKeys(kind, pk);
      }
      n += await affected(
        sql`DELETE FROM relay.events WHERE pubkey = ${pk} AND kind IN (30119, 31685) AND created_at <= ${eventSec}`,
      );
      n += await affected(sql`DELETE FROM app.music_revisions WHERE pubkey = ${pk} AND created_at <= ${eventSec}`);
      n += await affected(sql`DELETE FROM app.saved_album_versions WHERE pubkey = ${pk} AND ${before("saved_at")}`);
      n += await affected(
        sql`DELETE FROM app.music_proposals WHERE (proposer_pubkey = ${pk} OR owner_pubkey = ${pk}) AND created_at <= ${eventSec}`,
      );
      n += await affected(sql`DELETE FROM app.music_play_listeners WHERE pubkey = ${pk} AND ${before("first_played_at")}`);
      n += await getRedis().zremrangebyscore(`listening_history:${pk}`, "-inf", sec);
      n += await getRedis().del(`plays_today:${pk}`, `listen_request_waits:${pk}`, `personalized:${pk}:feed`);
      return n;
    },
  ],
  // 7. Blobs — the claims on them (blob_scopes rows cascade), then any blob
  //    nobody else owns (file, HLS, cover variants, row). A blob other owners
  //    keep is gated by THEIR states from now on (docs/MEDIA_STORAGE.md §6).
  //    One by one: a run that breaks off leaves the rest for the next.
  [
    "blobs",
    async (pk, { before, sec, eventSec }) => {
      const claimed = (await db.execute(
        sql`SELECT sha256 FROM app.blob_owners WHERE pubkey = ${pk}
            UNION SELECT sha256 FROM app.music_uploads WHERE pubkey = ${pk}`,
      )) as unknown as Array<{ sha256: string }>;
      let n = 0;
      for (const { sha256 } of claimed) {
        const dropped = await db.transaction(async (tx) => {
          await lockBlob(sha256, tx); // an upload of it waits from here on
          // An ownership has no time of its own. It is from before the request
          // when the bytes are, unless the account has uploaded them again
          // since, or has published something that names them.
          const since = (await tx.execute(
            sql`SELECT 1 FROM app.blobs WHERE sha256 = ${sha256} AND uploaded > ${sec}
                UNION ALL
                SELECT 1 FROM app.music_uploads
                WHERE sha256 = ${sha256} AND pubkey = ${pk} AND NOT ${before("created_at")}
                UNION ALL
                SELECT 1 FROM app.blob_scopes WHERE sha256 = ${sha256} AND pubkey = ${pk} AND created_at > ${sec}
                UNION ALL
                SELECT 1 FROM relay.events
                WHERE pubkey = ${pk} AND created_at > ${eventSec} AND strpos(tags::text || ' ' || content, ${sha256}) > 0
                LIMIT 1`,
          )) as unknown as unknown[];
          return since.length === 0 && (await dropClaim(sha256, pk, tx));
        });
        if (!dropped) continue;
        await removeUnclaimed(sha256);
        n += 1;
      }
      // Older upload rows of the files that stay. A release needs its own.
      n += await affected(
        sql`DELETE FROM app.music_uploads WHERE pubkey = ${pk} AND ${before("created_at")}
            AND sha256 NOT IN (${filesNamedSince(pk, eventSec)})`,
      );
      return n;
    },
  ],
  // 8. Relay events, in one transaction: everything authored up to the
  //    vanish, and the gift wraps addressed to the pubkey that were there when
  //    the request came (what is sent later is not part of it). Then the
  //    search documents.
  [
    "relayEvents",
    async (pk, { before, eventSec }) => {
      const n = await db.transaction(async (tx) => {
        // The kind 62 itself stays: it is the request other relays and clients
        // act on, and the proof that this relay honoured it.
        const authored = await affected(
          sql`DELETE FROM relay.events
              WHERE pubkey = ${pk} AND created_at <= ${eventSec} AND kind <> ${KIND_VANISH}`,
          tx,
        );
        // A wrap is dated up to two days before it is sent, so what counts is
        // when it was stored. If the relay has honoured the request already,
        // it took the wraps of that moment and any left has come since.
        // A wrap is signed by a one-time key, so the relay cannot tell from
        // its author that it belonged to this account: each deleted one is
        // recorded by id, in the same statement, and never stored again.
        const [wraps] = (await tx.execute(
          sql`WITH gone AS (DELETE FROM relay.events
                            WHERE kind = 1059 AND p_tags @> ARRAY[${pk}]::text[]
                              AND created_at <= ${eventSec} AND ${before("first_seen")}
                              AND NOT EXISTS (SELECT 1 FROM relay.vanished
                                              WHERE pubkey = ${pk} AND vanished_upto >= ${eventSec})
                            RETURNING id, pubkey),
                   recorded AS (INSERT INTO relay.deleted_events (event_id, pubkey, deleted_by)
                                SELECT id, pubkey, ${pk} FROM gone ON CONFLICT DO NOTHING)
              SELECT COUNT(*)::int AS n FROM gone`,
        )) as unknown as Array<{ n: number }>;
        return authored + (wraps?.n ?? 0);
      });
      const ms = getMeilisearchClient();
      const filter = `pubkey = "${escapeMsFilter(pk)}"`;
      for (const index of ["events", "tracks", "albums"]) {
        await ms.index(index).deleteDocuments({ filter });
      }
      if (!(await exists(sql`SELECT 1 FROM app.cached_profiles WHERE pubkey = ${pk}`))) {
        await ms.index("profiles").deleteDocument(pk);
      }
      // That took every document of the account. What is still there goes back.
      if (!(await suspensionService.isSuspended(pk))) await suspensionService.reindexSearchDocs(pk);
      return n;
    },
  ],
];

export interface DeletionOutcome {
  status: "pending" | "complete";
  requestedAt: string;
  completedAt?: string;
  deleted: Record<string, number>;
}

function outcome(row: DeletionRow): DeletionOutcome {
  const out: DeletionOutcome = {
    status: row.status,
    requestedAt: row.requestedAt.toISOString(),
    deleted: row.steps ?? {},
  };
  if (row.completedAt) out.completedAt = row.completedAt.toISOString();
  return out;
}

/** Deleted accounts: when each asked to vanish, and which of them have
 *  registered a phone or browser for pushes since. */
const deletedCache: { map: Map<string, number>; back: Set<string>; at: number } = { map: new Map(), back: new Set(), at: 0 };
const DELETED_CACHE_TTL_MS = 30_000;

export const accountDeletionService = {
  async get(pubkey: string): Promise<DeletionRow | null> {
    const [row] = await db.select().from(accountDeletions).where(eq(accountDeletions.pubkey, pubkey)).limit(1);
    return row ?? null;
  },

  outcome,

  /** Record the request (first call only) and run the purge. */
  async request(pubkey: string, vanishEvent: VanishEvent, ownedSpaces: OwnedSpacesMode | null): Promise<DeletionOutcome> {
    // Some rows are dated by the database and some by this process: the later
    // clock, so that neither puts what was here a moment ago after the request.
    const requestedAt = sql`GREATEST(now(), ${new Date().toISOString()}::timestamptz)`;
    await db
      .insert(accountDeletions)
      .values({
        pubkey,
        vanishEventId: vanishEvent.id,
        vanishCreatedAt: vanishEvent.created_at,
        vanishEvent: vanishEvent as unknown as Record<string, unknown>,
        ownedSpaces,
        requestedAt,
      })
      .onConflictDoNothing();
    let row = await this.get(pubkey);
    if (!row) throw new Error("account deletion tombstone missing after insert");
    // A repeat request with a NEWER vanish moves the cutoff forward and re-runs
    // the purge: whatever the account made between the two requests
    // (a client still signed in, a retry that re-signed) goes too, and the
    // blank kind 0 the client publishes right after (vanish − 1) falls inside
    // the cutoff, so the ingester does not re-create the profile. The choice
    // for the spaces holds until the purge it was made for is through.
    // The same goes for a request that came through the relay first: now the
    // account asks here, up to this moment, and says what happens to its spaces.
    if (vanishEvent.created_at > row.vanishCreatedAt || row.fromRelay) {
      const newest = vanishEvent.created_at >= row.vanishCreatedAt;
      [row] = await db
        .update(accountDeletions)
        .set({
          vanishEventId: newest ? vanishEvent.id : row.vanishEventId,
          vanishCreatedAt: newest ? vanishEvent.created_at : row.vanishCreatedAt,
          vanishEvent: vanishEvent as unknown as Record<string, unknown>,
          fromRelay: false,
          ownedSpaces: ownedSpaces ?? (row.status === "pending" ? row.ownedSpaces : null),
          status: "pending",
          requestedAt,
          completedAt: null,
        })
        .where(eq(accountDeletions.pubkey, pubkey))
        .returning();
    } else if (ownedSpaces && !row.ownedSpaces && row.status !== "complete") {
      // A retry of a pending deletion that now carries the spaces choice.
      [row] = await db
        .update(accountDeletions)
        .set({ ownedSpaces })
        .where(eq(accountDeletions.pubkey, pubkey))
        .returning();
    }
    this.invalidate();
    if (row.status === "complete") return outcome(row);
    return outcome(await this.run(row));
  },

  /** Run every step; complete only when none failed. */
  async run(row: DeletionRow): Promise<DeletionRow> {
    const steps: Record<string, number> = { ...(row.steps ?? {}) };
    const until = boundOf(row);
    let failed = false;
    for (const [name, step] of STEPS) {
      try {
        steps[name] = (steps[name] ?? 0) + (await step(row.pubkey, until));
      } catch (err) {
        failed = true;
        console.error(`[account-deletion] step ${name} failed for ${row.pubkey.slice(0, 12)}…:`, failureReason(err));
      }
      await db.update(accountDeletions).set({ steps }).where(eq(accountDeletions.pubkey, row.pubkey));
    }
    const [updated] = await db
      .update(accountDeletions)
      .set(failed ? { steps } : { steps, status: "complete", completedAt: new Date() })
      // A newer request recorded meanwhile has its own purge to come.
      .where(
        and(
          eq(accountDeletions.pubkey, row.pubkey),
          eq(accountDeletions.vanishEventId, row.vanishEventId),
          eq(accountDeletions.fromRelay, row.fromRelay),
        ),
      )
      .returning();
    return updated ?? (await this.get(row.pubkey)) ?? row;
  },

  /** Run what is pending: a deletion a crash or a failed step left behind, then
   *  the requests that came through the relay. There can be any number of
   *  those, so they stop after a while: the next pass starts with the first
   *  kind again. */
  async resumePending(): Promise<number> {
    const pending = await db
      .select({ pubkey: accountDeletions.pubkey })
      .from(accountDeletions)
      .where(eq(accountDeletions.status, "pending"))
      .orderBy(asc(accountDeletions.fromRelay), asc(accountDeletions.requestedAt));
    let n = 0;
    let relayStart: number | undefined;
    for (const { pubkey } of pending) {
      // A purge can take minutes: go by the request as it is when its turn comes.
      const row = await this.get(pubkey);
      if (row?.status !== "pending") continue;
      if (row.fromRelay) {
        relayStart ??= Date.now();
        if (Date.now() - relayStart >= RELAY_PURGES_MS) break;
      }
      await this.run(row);
      n += 1;
    }
    return n;
  },

  /** Forget the cached deleted-accounts map. */
  invalidate(): void {
    deletedCache.at = 0;
  },

  /**
   * Deleted pubkey → vanish created_at, cached ≤ 30 s, for the ingester's
   * re-ingest block. Fails open to "none" (a schema hiccup must not stop ingest).
   * Accounts that asked our relay and had nothing here are not in it (no step
   * ever ran for them): there can be any number of those.
   */
  async deletedVanishTimes(): Promise<Map<string, number>> {
    if (Date.now() - deletedCache.at < DELETED_CACHE_TTL_MS) return deletedCache.map;
    try {
      const rows = (await db.execute(
        sql`SELECT a.pubkey, a.vanish_created_at AS at,
                   EXISTS (SELECT 1 FROM app.push_devices d
                           WHERE d.pubkey = a.pubkey AND d.last_seen_at > a.requested_at)
                   OR EXISTS (SELECT 1 FROM app.push_subscriptions s
                              WHERE s.pubkey = a.pubkey AND s.created_at > a.requested_at) AS back
            FROM app.account_deletions a
            WHERE NOT (a.from_relay AND a.status = 'complete' AND a.steps = '{}'::jsonb)`,
      )) as unknown as Array<{ pubkey: string; at: string; back: boolean }>;
      deletedCache.map = new Map(rows.map((r) => [r.pubkey, Number(r.at)]));
      deletedCache.back = new Set(rows.filter((r) => r.back).map((r) => r.pubkey));
    } catch {
      // keep the previous map
    }
    deletedCache.at = Date.now();
    return deletedCache.map;
  },

  /** Is a message to `pubkey` no longer our business? True for a deleted
   *  account until it is back. */
  async takesNoMessages(pubkey: string): Promise<boolean> {
    const deleted = await this.deletedVanishTimes();
    return deleted.has(pubkey) && !deletedCache.back.has(pubkey);
  },
};
