/**
 * A space's own copy of the reports about what happened in it
 * (docs/MODERATION.md § Reports in a space). Its moderators see what was
 * reported, why and by how many people; never by whom, nor the note. What they
 * decide closes it for the space alone: the platform admins' copy
 * (reportService.ts) stays open until one of them closes it, and the other way
 * round.
 *
 * A report reaches a space when the reporter is a member of it and the post was
 * sent there, or a person or voice room was reported from there. It never does
 * when it is about whoever runs the space, or the space itself.
 */
import { eq, inArray, sql, type SQL } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/connection.js";
import { spaceChannels } from "../db/schema/channels.js";
import { spaces } from "../db/schema/spaces.js";
import type { ReportCategory, ReportRow, ReportTargetType, SpaceReportOutcome } from "../db/schema/reports.js";
import type { ReportInput } from "../lib/reports/reportInput.js";
import { logSpaceAudit } from "./auditLog.js";
import {
  can,
  channelTagOf,
  defaultChatChannelId,
  loadOneSpaceAccess,
  UNTAGGED_CHAT_KINDS,
  VIEW_CHANNEL,
  type SpaceAccess,
} from "./channelAccess.js";
import type { Executor } from "./membershipService.js";
import { spacesMemberOf } from "./musicVisibility.js";
import { getEventByCoordinate, getRelayEvent, type RelayEventRow } from "./platformModeration.js";
import { isSpaceReport } from "./reportPlace.js";
import { outranks, rankHeld, type RankHeld } from "./spaceRank.js";
import { activeMutesOf, covering } from "./spaceStanding.js";
import { suspensionService } from "./suspensionService.js";

const MANAGE_MESSAGES = "MANAGE_MESSAGES";
/** Any one of these makes someone a moderator here, as being an admin or the
 *  creator does. */
const POWERS = [MANAGE_MESSAGES, "MUTE_MEMBERS", "MANAGE_MEMBERS", "BAN_MEMBERS"];

/** Most accounts one report is pushed to, highest rank first. */
const MAX_REVIEWERS_TOLD = 20;
/** How many of them to look at to find those: a few may be muted, or kept out
 *  of the channel. */
const MAX_REVIEWERS_ASKED = 60;

const values = (list: readonly string[]) => sql.join(list.map((v) => sql`${v}`), sql`, `);

// ─── Filing ──────────────────────────────────────────────────────────

/** What a report is about, as one space files it. */
interface Thing {
  spaceId: string;
  /** The same for every report of one thing. */
  key: string;
  /** Whose it is, by this server's record where it has one. */
  pubkey: string | null;
  channelId: string | null;
  /** A post stays what it is; a person or a room may give new cause. */
  isPost: boolean;
  /** This relay has the post, or had it. */
  held: boolean;
  /** The stored event's, when there is one. */
  kind: number | null;
}

/** A copy that is the first open one about its thing. */
export interface SpaceReportNews {
  spaceId: string;
  spaceName: string;
  reportId: string;
  targetType: ReportTargetType;
  kind: number | null;
  hasPerson: boolean;
  category: ReportCategory;
}

type Post = Pick<ReportRow | ReportInput, "targetEventId" | "targetCoordinate">;

/** The reported post, while this relay holds it. */
async function storedPost(post: Post): Promise<RelayEventRow | null> {
  const byId = post.targetEventId ? await getRelayEvent(post.targetEventId) : null;
  return byId ?? (post.targetCoordinate ? getEventByCoordinate(post.targetCoordinate) : null);
}

/** Who took away a post that isn't here: its author, or a moderator or admin.
 *  Null when the relay has no record of it. An id counts only together with its
 *  author, since anyone can ask to delete one that was never theirs. */
async function takenAwayBy(eventId: string, author: string): Promise<"author" | "others" | null> {
  const [row] = (await db.execute(
    sql`SELECT deleted_by <> pubkey AS others FROM relay.deleted_events WHERE event_id = ${eventId} AND pubkey = ${author}
        UNION ALL
        SELECT TRUE FROM relay.tombstones WHERE event_id = ${eventId} AND pubkey = ${author} AND restored_at IS NULL
        ORDER BY others DESC LIMIT 1`,
  )) as unknown as Array<{ others: boolean }>;
  return row ? (row.others ? "others" : "author") : null;
}

/** Of these posts, which the relay had when they were reported, the ones it
 *  still has: by id, or as another version of the same addressable event. */
async function stillHeld(posts: OpenRow[]): Promise<Set<string>> {
  const ids = posts.map((p) => p.target_event_id).filter((id): id is string => id !== null);
  const rows = ids.length
    ? ((await db.execute(sql`SELECT id FROM relay.events WHERE id IN (${values(ids)})`)) as unknown as Array<{ id: string }>)
    : [];
  const stored = new Set(rows.map((r) => r.id));
  const held = new Set<string>();
  for (const p of posts) {
    const byId = p.target_event_id !== null && stored.has(p.target_event_id);
    if (byId || (p.target_coordinate && (await getEventByCoordinate(p.target_coordinate)))) held.add(p.report_id);
  }
  return held;
}

/** Addressable events are one thing in all their versions. */
function postKey(event: RelayEventRow): string {
  if (event.kind < 30000 || event.kind >= 40000) return `post:${event.id}`;
  return `post:${event.kind}:${event.pubkey}:${event.tags.find((t) => t[0] === "d")?.[1] ?? ""}`;
}

/** Where a report happened, by the reported event itself when this server has
 *  it, else by the reporter's word. */
async function thingsReported(input: ReportInput): Promise<Thing[]> {
  const about = { pubkey: input.targetPubkey, held: false, kind: null };
  switch (input.targetType) {
    case "dm":
      return [];
    case "user":
      if (!input.seenInSpace) return [];
      return [{ ...about, spaceId: input.seenInSpace, key: `user:${input.targetPubkey}`, channelId: null, isPost: false }];
    case "voice": {
      const { spaceId, roomId } = input.targetContext ?? {};
      if (!spaceId || !roomId || isSpaceReport(input)) return [];
      // A room is its channel's id, on its own or as LiveKit names it.
      const channelId = roomId.slice(roomId.lastIndexOf(":") + 1);
      return [{ ...about, spaceId, key: `voice:${channelId}:${input.targetPubkey ?? ""}`, channelId, isPost: false }];
    }
  }

  const event = await storedPost(input);
  if (!event) {
    // A space whose messages live on another relay, or a post its author took
    // back. One that a moderator or an admin removed is dealt with, and one
    // that names no author could be about whoever gets to see it.
    if (!input.seenInSpace || !input.targetPubkey) return [];
    const takenBy = input.targetEventId ? await takenAwayBy(input.targetEventId, input.targetPubkey) : null;
    if (takenBy === "others") return [];
    const key = `post:${input.targetCoordinate ?? input.targetEventId}`;
    return [{ ...about, spaceId: input.seenInSpace, key, channelId: null, isPost: true, held: takenBy === "author" }];
  }

  const spaceIds = [...new Set(event.tags.filter((t) => t[0] === "h" && t[1]).map((t) => t[1]))];
  const tagged = channelTagOf(event.tags);
  // Sent to several spaces, it sits in a channel of one of them only.
  const [channel] =
    tagged && spaceIds.length > 1
      ? await db.select({ spaceId: spaceChannels.spaceId }).from(spaceChannels).where(eq(spaceChannels.id, tagged)).limit(1)
      : [];
  return Promise.all(
    spaceIds.map(async (spaceId) => {
      let channelId = spaceIds.length === 1 || channel?.spaceId === spaceId ? tagged : undefined;
      if (!tagged && UNTAGGED_CHAT_KINDS.has(event.kind)) channelId = await defaultChatChannelId(spaceId);
      return {
        spaceId,
        key: postKey(event),
        pubkey: event.pubkey,
        channelId: channelId ?? null,
        isPost: true,
        held: true,
        kind: event.kind,
      };
    }),
  );
}

/**
 * Store one space's copy; whether there is a new open one. Whoever reports a
 * thing again while it is open adds nothing. Once it is settled, a post stays
 * settled for them, and a person or a room comes back: at once when something
 * was done, after a day when the moderators saw nothing in it.
 *
 * The cap on open reports counts here too, against what is open in this space:
 * however far behind the admins are, moderators who keep up keep hearing. A
 * `replayed` report (the same event read again) adds a missing copy and reopens
 * nothing.
 */
async function storeCopy(
  reportId: string,
  category: ReportCategory,
  thing: Thing,
  reporter: string,
  replayed: boolean,
): Promise<boolean> {
  const stands = thing.isPost
    ? sql`TRUE`
    : sql`(outcome IS NULL OR (outcome = 'dismissed' AND settled_at > NOW() - INTERVAL '1 day'))`;
  const cap = config.reportsMaxOpenPerReporter;
  const again = replayed
    ? sql`DO NOTHING`
    : sql`(report_id, space_id) DO UPDATE
          SET outcome = NULL, settled_by = NULL, settled_at = NULL, created_at = NOW(), category = EXCLUDED.category
          WHERE app.space_reports.outcome IS NOT NULL`;
  const stored = (await db.execute(
    sql`WITH theirs AS (
          SELECT s.target_key, s.outcome, s.settled_at
          FROM app.space_reports s JOIN app.reports r ON r.id = s.report_id
          WHERE s.space_id = ${thing.spaceId} AND r.reporter_pubkey = ${reporter}
        )
        INSERT INTO app.space_reports (report_id, space_id, target_key, target_pubkey, channel_id, held, category)
        SELECT ${reportId}, ${thing.spaceId}, ${thing.key}, ${thing.pubkey}, ${thing.channelId}, ${thing.held}, ${category}
        WHERE NOT EXISTS (SELECT 1 FROM theirs WHERE target_key = ${thing.key} AND ${stands})
          ${cap > 0 ? sql`AND (SELECT COUNT(*) FROM theirs WHERE outcome IS NULL) < ${cap}` : sql``}
        ON CONFLICT ${again}
        RETURNING report_id`,
  )) as unknown as unknown[];
  return stored.length > 0;
}

/** Is this copy the oldest open one about its thing? Of two that arrive at the
 *  same moment at least one is. One that names someone else for the same post
 *  (a reporter's word, when the relay never had it) is seen by other people,
 *  so it doesn't count. */
async function isFirst(reportId: string, spaceId: string): Promise<boolean> {
  const older = (await db.execute(
    sql`SELECT 1 FROM app.space_reports me JOIN app.space_reports o
          ON o.space_id = me.space_id AND o.target_key = me.target_key AND o.outcome IS NULL
         AND o.target_pubkey IS NOT DISTINCT FROM me.target_pubkey
         AND (o.created_at, o.report_id) < (me.created_at, me.report_id)
        WHERE me.report_id = ${reportId} AND me.space_id = ${spaceId} LIMIT 1`,
  )) as unknown as unknown[];
  return older.length === 0;
}

// ─── Who sees what ───────────────────────────────────────────────────

/** Someone who gets to see reports of a space, and how much of it. */
export interface Reviewer {
  pubkey: string;
  /** The channels they moderate and can see; null = all, gone ones included. */
  channels: string[] | null;
  /** They moderate the whole space, not just some channels. */
  wholeSpace: boolean;
}

/** What someone's roles show them of a space's reports, a mute aside; null for
 *  nothing. `channelIds`: the space's channels. */
export function reviewerReach(access: SpaceAccess, channelIds: readonly string[]): Omit<Reviewer, "pubkey"> | null {
  if (access.admin) return { channels: null, wholeSpace: true };
  if (!access.holdsRoles) return null;
  const wholeSpace = POWERS.some((p) => can(access, p));
  const channels = channelIds.filter((id) => can(access, VIEW_CHANNEL, id) && (wholeSpace || can(access, MANAGE_MESSAGES, id)));
  return wholeSpace || channels.length > 0 ? { channels, wholeSpace } : null;
}

/** SQL over `sr` (app.space_reports): this reviewer gets to see it. */
function visibleTo(spaceId: string, who: Reviewer): SQL {
  const inChannel = who.channels?.length ? sql`sr.channel_id IN (${values(who.channels)})` : sql`FALSE`;
  const place = !who.channels ? sql`TRUE` : who.wholeSpace ? sql`(sr.channel_id IS NULL OR ${inChannel})` : inChannel;
  return sql`${place} AND (sr.target_pubkey IS NULL OR ${outranks(spaceId, who.pubkey, sql`sr.target_pubkey`)})`;
}

/** The same, for what is still open. */
const openTo = (spaceId: string, who: Reviewer): SQL =>
  sql`sr.space_id = ${spaceId} AND sr.outcome IS NULL AND ${visibleTo(spaceId, who)}`;

/** One thing that was reported, as the moderators see it. Absent fields are
 *  left out, as in the admin inbox. */
export interface SpaceReportDTO {
  /** Its newest report: what settling takes. */
  id: string;
  /** The same as long as it is about the same thing. */
  key: string;
  targetType: ReportTargetType;
  targetEventId?: string;
  targetCoordinate?: string;
  targetKind?: number;
  targetPubkey?: string;
  channelId?: string;
  /** Most given first; `count` is people. */
  reasons: Array<{ category: ReportCategory; count: number }>;
  reporters: number;
  firstAt: string;
  lastAt: string;
  /** The post isn't there any more. */
  gone: boolean;
  /** The person is still in the space. */
  member: boolean;
}

interface OpenRow {
  report_id: string;
  target_key: string;
  target_pubkey: string | null;
  channel_id: string | null;
  target_type: ReportTargetType;
  target_event_id: string | null;
  target_coordinate: string | null;
  target_kind: number | null;
  held: boolean;
  reasons: Array<{ category: ReportCategory; count: number }>;
  reporters: number;
  first_at: Date | string;
  last_at: Date | string;
  member: boolean;
}

export type SettleResult = { ok: true; settled: number } | { ok: false; status: number; code: string; error: string };

/** What a moderator can say they did; a kick or a ban settles by itself. */
export const SETTLE_OUTCOMES = ["dismissed", "deleted", "muted"] as const satisfies readonly SpaceReportOutcome[];
export type SettleOutcome = (typeof SETTLE_OUTCOMES)[number];

const refused = (status: number, code: string, error: string): SettleResult => ({ ok: false, status, code, error });

export const spaceReportService = {
  /**
   * Hand a report to the spaces it belongs to. Returns the ones for which it is
   * the first about its thing, for the push. A suspended or shadowed account
   * reports to the admins alone. Never throws: their copy is already stored,
   * and a report must not fail over the space's.
   */
  async take(report: ReportRow, input: ReportInput, replayed = false): Promise<SpaceReportNews[]> {
    const reporter = input.reporterPubkey;
    if (!reporter) return [];
    try {
      if (await suspensionService.isSuspended(reporter)) return [];
      const things = await thingsReported(input);
      if (things.length === 0) return [];
      const ids = things.map((t) => t.spaceId);
      const [memberOf, known] = await Promise.all([
        spacesMemberOf(ids, reporter),
        db.select({ id: spaces.id, name: spaces.name, creator: spaces.creatorPubkey }).from(spaces).where(inArray(spaces.id, ids)),
      ]);
      const news: SpaceReportNews[] = [];
      for (const thing of things) {
        const space = known.find((s) => s.id === thing.spaceId);
        if (!space || !memberOf.has(space.id)) continue;
        if (thing.pubkey && (thing.pubkey === space.creator || thing.pubkey === reporter)) continue;
        if (!(await storeCopy(report.id, input.category, thing, reporter, replayed))) continue;
        if (!(await isFirst(report.id, space.id))) continue;
        news.push({
          spaceId: space.id,
          spaceName: space.name,
          reportId: report.id,
          targetType: report.targetType,
          kind: thing.kind ?? report.targetKind,
          hasPerson: thing.pubkey !== null,
          category: input.category,
        });
      }
      return news;
    } catch (err) {
      console.error("[space-reports] filing failed:", (err as Error).message);
      return [];
    }
  },

  /** What `pubkey` may see of this space's reports; null for nothing. Someone
   *  banned or muted here moderates nothing (permissionService.check). */
  async reviewerOf(spaceId: string, pubkey: string): Promise<Reviewer | null> {
    const [access, mutes, channels] = await Promise.all([
      loadOneSpaceAccess(spaceId, pubkey),
      activeMutesOf(spaceId, pubkey),
      db.select({ id: spaceChannels.id }).from(spaceChannels).where(eq(spaceChannels.spaceId, spaceId)),
    ]);
    if (covering(mutes)) return null;
    const reach = reviewerReach(access, channels.map((c) => c.id));
    if (!reach?.channels || reach.wholeSpace) return reach && { pubkey, ...reach };
    // Whoever moderates single channels doesn't where they are muted.
    const unmuted = reach.channels.filter((id) => !covering(mutes, id));
    return unmuted.length > 0 ? { pubkey, channels: unmuted, wholeSpace: false } : null;
  },

  /** Who to tell about one report: everyone who would find it in their list,
   *  except whoever filed it. */
  async reviewersToTell(spaceId: string, reportId: string): Promise<string[]> {
    const candidates = (await db.execute(
      sql`SELECT p.pubkey FROM (
            SELECT held.pubkey, MIN(role.position) AS place
            FROM app.member_roles held
            JOIN app.space_roles role ON role.id = held.role_id AND role.space_id = held.space_id
            WHERE held.space_id = ${spaceId}
              AND (role.is_admin
                OR EXISTS (SELECT 1 FROM app.role_permissions g WHERE g.role_id = role.id AND g.permission IN (${values(POWERS)}))
                OR EXISTS (SELECT 1 FROM app.channel_overrides o
                           WHERE o.role_id = role.id AND o.permission = ${MANAGE_MESSAGES} AND o.effect = 'allow'))
            GROUP BY held.pubkey
            UNION ALL
            SELECT creator_pubkey, -1 FROM app.spaces WHERE id = ${spaceId} AND creator_pubkey IS NOT NULL
          ) p, app.space_reports sr JOIN app.reports r ON r.id = sr.report_id
          WHERE sr.space_id = ${spaceId} AND sr.report_id = ${reportId}
            AND p.pubkey IS DISTINCT FROM r.reporter_pubkey
            AND (sr.target_pubkey IS NULL OR ${outranks(spaceId, sql`p.pubkey`, sql`sr.target_pubkey`)})
          GROUP BY p.pubkey ORDER BY MIN(p.place), p.pubkey LIMIT ${MAX_REVIEWERS_ASKED}`,
    )) as unknown as Array<{ pubkey: string }>;
    const told: string[] = [];
    for (const { pubkey } of candidates) {
      if (told.length === MAX_REVIEWERS_TOLD) break;
      const reviewer = await this.reviewerOf(spaceId, pubkey);
      if (!reviewer) continue;
      const seen = (await db.execute(
        sql`SELECT 1 FROM app.space_reports sr
            WHERE sr.space_id = ${spaceId} AND sr.report_id = ${reportId} AND sr.outcome IS NULL AND ${visibleTo(spaceId, reviewer)}`,
      )) as unknown as unknown[];
      if (seen.length > 0) told.push(pubkey);
    }
    return told;
  },

  /** How many things are open for this reviewer. */
  async countOpen(spaceId: string, reviewer: Reviewer): Promise<number> {
    const [{ open }] = (await db.execute(
      sql`SELECT COUNT(DISTINCT sr.target_key)::int AS open FROM app.space_reports sr WHERE ${openTo(spaceId, reviewer)}`,
    )) as unknown as Array<{ open: number }>;
    return open;
  },

  /**
   * What is open for this reviewer, the latest reported first, one entry per
   * thing however many reported it. `open` counts them all. `cursor` is the
   * `nextCursor` of the page before (null on the last one).
   */
  async list(spaceId: string, reviewer: Reviewer, opts: { limit: number; cursor?: string }) {
    const visible = openTo(spaceId, reviewer);
    const [rows, open] = await Promise.all([
      db.execute(
        sql`WITH seen AS (
              SELECT sr.report_id, sr.target_key, sr.target_pubkey, sr.channel_id, sr.held, sr.category, sr.created_at,
                     r.target_type, r.target_event_id, r.target_coordinate, r.target_kind,
                     COALESCE(r.reporter_pubkey, r.id) AS reporter
              FROM app.space_reports sr JOIN app.reports r ON r.id = sr.report_id
              WHERE ${visible}
            ), newest AS (
              SELECT DISTINCT ON (target_key) * FROM seen ORDER BY target_key, created_at DESC, report_id DESC
            ), page AS (
              SELECT * FROM newest
              ${
                opts.cursor
                  ? sql`WHERE (created_at, report_id) < (
                      SELECT c.created_at, c.report_id FROM app.space_reports c
                      WHERE c.report_id = ${opts.cursor} AND c.space_id = ${spaceId})`
                  : sql``
              }
              ORDER BY created_at DESC, report_id DESC LIMIT ${opts.limit + 1}
            )
            SELECT p.*, p.created_at AS last_at, all_of.first_at, all_of.reporters, all_of.reasons,
                   EXISTS (SELECT 1 FROM app.space_members m WHERE m.space_id = ${spaceId} AND m.pubkey = p.target_pubkey)
                   OR EXISTS (SELECT 1 FROM relay.group_members m WHERE m.group_id = ${spaceId} AND m.pubkey = p.target_pubkey) AS member
            FROM page p, LATERAL (
              SELECT MIN(c.first_at) AS first_at,
                     (SELECT COUNT(DISTINCT s.reporter)::int FROM seen s WHERE s.target_key = p.target_key) AS reporters,
                     JSON_AGG(JSON_BUILD_OBJECT('category', c.category, 'count', c.people) ORDER BY c.people DESC, c.category) AS reasons
              FROM (SELECT s.category, COUNT(DISTINCT s.reporter)::int AS people, MIN(s.created_at) AS first_at
                    FROM seen s WHERE s.target_key = p.target_key GROUP BY s.category) c
            ) all_of
            ORDER BY p.created_at DESC, p.report_id DESC`,
      ) as unknown as Promise<OpenRow[]>,
      this.countOpen(spaceId, reviewer),
    ]);
    const page = rows.slice(0, opts.limit);
    const wereHeld = page.filter((r) => r.held);
    const held = await stillHeld(wereHeld);
    const gone = new Set(wereHeld.map((r) => r.report_id).filter((id) => !held.has(id)));
    // An account hidden by the platform has its posts hidden too. That reads
    // like any other post that is gone, and doesn't tell a shadowed one. A post
    // the relay never had is never said to be gone, whoever it is by: saying so
    // for a hidden account alone would tell.
    const hidden = await suspensionService.suspendedSet();
    const reports = page.map((r): SpaceReportDTO => {
      const isPost = r.target_event_id !== null || r.target_coordinate !== null;
      return {
        id: r.report_id,
        key: r.target_key,
        targetType: r.target_type,
        ...(r.target_event_id ? { targetEventId: r.target_event_id } : {}),
        ...(r.target_coordinate ? { targetCoordinate: r.target_coordinate } : {}),
        ...(r.target_kind !== null ? { targetKind: r.target_kind } : {}),
        ...(r.target_pubkey ? { targetPubkey: r.target_pubkey } : {}),
        ...(r.channel_id ? { channelId: r.channel_id } : {}),
        reasons: r.reasons,
        reporters: r.reporters,
        firstAt: new Date(r.first_at).toISOString(),
        lastAt: new Date(r.last_at).toISOString(),
        gone: isPost && (gone.has(r.report_id) || (r.held && hidden.has(r.target_pubkey ?? ""))),
        member: r.member,
      };
    });
    return { reports, open, nextCursor: rows.length > opts.limit ? page[page.length - 1].report_id : null };
  },

  /**
   * Close a thing for the space: the report named and every earlier one about
   * the same thing that this reviewer gets to see. One that came in since the
   * moderator looked stays open, and so does one they can't see: by a
   * reporter's word the same post can be filed under someone else. An outcome
   * that isn't so is refused, and so is a second one.
   */
  async settle(spaceId: string, reportId: string, reviewer: Reviewer, outcome: SettleOutcome): Promise<SettleResult> {
    const [row] = (await db.execute(
      sql`SELECT sr.outcome, sr.target_key, sr.target_pubkey, sr.channel_id, r.target_type, r.target_event_id, r.target_coordinate
          FROM app.space_reports sr JOIN app.reports r ON r.id = sr.report_id
          WHERE sr.space_id = ${spaceId} AND sr.report_id = ${reportId} AND ${visibleTo(spaceId, reviewer)}`,
    )) as unknown as Array<Pick<OpenRow, "target_key" | "target_pubkey" | "channel_id" | "target_type" | "target_event_id" | "target_coordinate"> & {
      outcome: SpaceReportOutcome | null;
    }>;
    if (!row) return refused(404, "NOT_FOUND", "Report not found");
    const settledAlready = refused(409, "ALREADY_SETTLED", "This report was already settled");
    if (row.outcome) return settledAlready;
    if (outcome === "deleted") {
      const post = { targetEventId: row.target_event_id, targetCoordinate: row.target_coordinate };
      if (!post.targetEventId && !post.targetCoordinate) return refused(400, "NOT_A_POST", "There is no message to delete");
      if (await storedPost(post)) return refused(409, "STILL_THERE", "The message is still there");
    }
    if (outcome === "muted") {
      const mutes = row.target_pubkey ? await activeMutesOf(spaceId, row.target_pubkey) : [];
      // Where it happened, when the report says; anywhere here otherwise.
      const muted = row.channel_id ? covering(mutes, row.channel_id) !== null : mutes.length > 0;
      if (!muted) return refused(409, "NOT_MUTED", "They aren't muted");
    }
    const upToThis = sql`sr.target_key = ${row.target_key} AND (sr.created_at, sr.report_id) <= (
      SELECT c.created_at, c.report_id FROM app.space_reports c WHERE c.space_id = ${spaceId} AND c.report_id = ${reportId})
      AND ${visibleTo(spaceId, reviewer)}`;
    const settled = await db.transaction(async (tx) => {
      const closed = await closeCopies(tx, spaceId, upToThis, outcome, reviewer.pubkey);
      if (closed.length === 0) return 0;
      await logSettled(tx, spaceId, reviewer.pubkey, row.target_pubkey, {
        outcome,
        count: closed.length,
        about: row.target_type,
        eventIds: row.target_event_id ? [row.target_event_id] : undefined,
      });
      return closed.length;
    });
    return settled > 0 ? { ok: true, settled } : settledAlready;
  },

  /** Someone was kicked or banned: that answers every report about them here.
   *  `rank`: what they held before it was taken from them. */
  async settleAbout(
    tx: Executor,
    spaceId: string,
    pubkey: string,
    outcome: "kicked" | "banned",
    actor: string,
    rank: RankHeld,
  ): Promise<void> {
    const closed = await closeCopies(tx, spaceId, sql`sr.target_pubkey = ${pubkey}`, outcome, actor);
    if (closed.length > 0) await logSettled(tx, spaceId, actor, pubkey, { outcome, count: closed.length }, rank);
  },

  /** A moderator deleted these posts, reported or not. Whether any was. */
  async settleDeleted(spaceId: string, eventIds: string[], actor: string): Promise<boolean> {
    if (eventIds.length === 0) return false;
    // By what they are about: another version of the same track may be named.
    const aboutThem = sql`sr.target_key IN (
      SELECT s.target_key FROM app.space_reports s JOIN app.reports r ON r.id = s.report_id
      WHERE s.space_id = ${spaceId} AND s.outcome IS NULL AND r.target_event_id IN (${values(eventIds)}))`;
    return db.transaction(async (tx) => {
      const closed = await closeCopies(tx, spaceId, aboutThem, "deleted", actor);
      const counts = new Map<string | null, number>();
      for (const author of closed) counts.set(author, (counts.get(author) ?? 0) + 1);
      for (const [author, count] of counts) await logSettled(tx, spaceId, actor, author, { outcome: "deleted", count });
      return closed.length > 0;
    });
  },
};

/**
 * Close the open copies `which` picks (SQL over `sr`); whose each was. They are
 * locked in one order, so two decisions at the same moment wait for each other
 * and the second finds nothing left to close.
 */
async function closeCopies(
  tx: Executor,
  spaceId: string,
  which: SQL,
  outcome: SpaceReportOutcome,
  actor: string,
): Promise<Array<string | null>> {
  const closed = (await tx.execute(
    sql`WITH picked AS (
          SELECT sr.report_id FROM app.space_reports sr
          WHERE sr.space_id = ${spaceId} AND sr.outcome IS NULL AND ${which}
          ORDER BY sr.report_id FOR UPDATE
        )
        UPDATE app.space_reports sr SET outcome = ${outcome}, settled_by = ${actor}, settled_at = NOW()
        FROM picked WHERE sr.space_id = ${spaceId} AND sr.report_id = picked.report_id
        RETURNING sr.target_pubkey`,
  )) as unknown as Array<{ target_pubkey: string | null }>;
  return closed.map((r) => r.target_pubkey);
}

/**
 * The log line for it: ids and counts, never who reported it. With it goes the
 * rank of the person it is about, as it is now or as `rank` says it was: the
 * log shows the entry to those who ranked above them (listSpaceAudit), and
 * their roles may be gone by the time someone reads it.
 */
async function logSettled(
  tx: Executor,
  spaceId: string,
  actor: string,
  target: string | null,
  details: { outcome: SpaceReportOutcome; count: number; about?: ReportTargetType; eventIds?: string[] },
  rank?: RankHeld,
): Promise<void> {
  const targetRank = target ? (rank ?? (await rankHeld(tx, spaceId, target))) : undefined;
  await logSpaceAudit({ spaceId, actor, action: "report_settle", target, details: { ...details, targetRank } }, tx);
}
