import { createHmac } from "node:crypto";
import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { reports, URGENT_CATEGORY, type ReportCategory, type ReportRow, type ReportStatus } from "../db/schema/reports.js";
import { cachedProfiles } from "../db/schema/profiles.js";
import { config } from "../config.js";
import { nanoid } from "../lib/id.js";
import { parseCoordinate, type ReportInput } from "../lib/reports/reportInput.js";
import { reportIsAbout, reportIsAboutAddress, reportIsAboutNobody } from "../lib/reports/reportAbout.js";
import {
  addressOf,
  getEventByCoordinate,
  getRelayEvent,
  isThePost,
  logPlatformAudit,
  removeElsewhere,
  removeEvent,
  removeMusic,
  suspendPubkey,
  takenDown,
  type ActionContext,
  type RelayEventRow,
} from "./platformModeration.js";
import { verifyEvent } from "../lib/nostr/eventVerifier.js";
import { notifyNewReport } from "./reportNotifier.js";
import { spaceReportService, type SpaceReportNews } from "./spaceReportService.js";
import { notifyModerators } from "./spaceReportNotifier.js";
import { nameSpaceOwner, reportPlace, reportSpaces, type ReportSpaceDTO } from "./reportPlace.js";
import { suspensionService } from "./suspensionService.js";
import { accountFootprint, alreadyAnswered, classifyOrigin, isAppUser, reporterFootprint } from "./reportFootprint.js";
import {
  ALREADY_ANSWERED_RESOLUTION,
  FOREIGN_RESOLUTION,
  REPORTER_LIMIT_RESOLUTION,
  SYSTEM_ACTOR,
  type OriginVerdict,
} from "../lib/reports/foreignReport.js";

/** Re-exported for the CLI and tests; defined beside the classifier. */
export { ALREADY_ANSWERED_RESOLUTION, FOREIGN_RESOLUTION, REPORTER_LIMIT_RESOLUTION, SYSTEM_ACTOR };

/** A stored row as the classifier's input (the backfill re-judges rows). */
function rowToInput(r: ReportRow): ReportInput {
  return {
    source: r.source,
    reporterPubkey: r.reporterPubkey,
    reporterIpHash: r.reporterIpHash,
    targetType: r.targetType,
    targetEventId: r.targetEventId,
    targetCoordinate: r.targetCoordinate,
    targetPubkey: r.targetPubkey,
    targetKind: r.targetKind,
    targetContext: r.targetContext,
    category: r.category,
    note: r.note,
    reportEventId: r.reportEventId,
  };
}

/**
 * User reports (App Store 1.2). Reports are input, not verdicts: nothing is
 * removed because it was reported — a person resolves each one through the
 * admin routes or the `pnpm reports:*` CLI. Contract shared with soot's admin
 * inbox (GET /admin/reports, GET /admin/reports/:id, POST …/resolve).
 */

export const REPORT_ACTIONS = ["dismiss", "remove_event", "remove_music", "suspend_pubkey", "shadow_pubkey", "escalate"] as const;
export type ReportAction = (typeof REPORT_ACTIONS)[number];

/** How far back "prior reports" against the same target look. */
const PRIOR_WINDOW_DAYS = 90;

/** The wire shape (soot's admin inbox). Optional fields are omitted, not null. */
export interface ReportDTO {
  id: string;
  source: ReportRow["source"];
  reporterPubkey?: string;
  targetType: ReportRow["targetType"];
  targetEventId?: string;
  targetCoordinate?: string;
  /** The account the report is about: the author of the reported post where
   *  this server has one on record (`decide`), else the account the reporter
   *  named. */
  targetPubkey?: string;
  /** The account the reporter named, when the post is somebody else's. */
  namedPubkey?: string;
  targetKind?: number;
  targetContext?: Record<string, string>;
  /** The space `targetContext` names, when this server holds it. */
  space?: ReportSpaceDTO;
  category: ReportRow["category"];
  note?: string;
  status: ReportStatus;
  resolution?: string;
  resolutionNote?: string;
  createdAt: string;
  resolvedAt?: string;
  /** Who closed it: an operator's pubkey, `cli:<user>` or `system`. */
  resolvedBy?: string;
  triage?: Record<string, unknown>;
}

/**
 * The account that filed the report, for the reviewer (GET /admin/reports/:id
 * `reporter`; absent for a guest report). Counts are of this reporter's own
 * reports, the one being viewed included; `firstSeenAt` is the earliest trace
 * of the account in the app tables or on the relay, null when there is none.
 */
export interface ReporterDTO {
  pubkey: string;
  appUser: boolean;
  firstSeenAt: string | null;
  spacesJoined: number;
  contentEventsHere: number;
  reportsFiled: number;
  reportsFiledLast24h: number;
  reportsDismissedAsForeign: number;
  reportsActioned: number;
}

/**
 * Where the reported post is, for the reviewer. Without it a report whose post
 * never reached this server looks the same as one whose post was taken down:
 *  - `here`     stored on this relay (`target.event`);
 *  - `removed`  an operator took it down (`target.event` is the kept copy);
 *  - `deleted`  its author or a space's moderator deleted it;
 *  - `absent`   never stored here, or expired.
 * Absent from the response when the report names no post, or one that can't be
 * read (a message).
 */
export type PostPresence = "here" | "removed" | "deleted" | "absent";

/** What this server holds on the reported account. */
export interface TargetAccountDTO {
  appUser: boolean;
  firstSeenAt: string | null;
  spacesJoined: number;
  postsHere: number;
}

/** Did its author, or a moderator of its space, delete this event? An id
 *  counts only together with its author (the one on record, else the one the
 *  report names): anyone can ask to delete one that was never theirs. */
async function wasDeleted(eventId: string, author: string | null): Promise<boolean> {
  if (!author) return false;
  const rows = (await db.execute(
    sql`SELECT 1 FROM relay.deleted_events WHERE event_id = ${eventId} AND pubkey = ${author} LIMIT 1`,
  )) as unknown as unknown[];
  return rows.length > 0;
}

const values = (list: readonly string[]) => sql.join(list.map((v) => sql`${v}`), sql`, `);

/** A gift wrap. It is signed by a throwaway key, so its "author" is nobody. */
const KIND_GIFT_WRAP = 1059;

/** What a report is about, by this server's own record. */
interface ReportedPost {
  /** Whose post it is. Null when this server had no such post. */
  author: string | null;
  /** The post's own address, when it has one. */
  coordinate: string | null;
}

const NO_POST: ReportedPost = { author: null, coordinate: null };

type NamedPost = Pick<ReportRow, "targetType" | "targetEventId" | "targetCoordinate">;

/**
 * Ask this server's record what each report is about. The account, the event
 * id and the address in a report are its reporter's word: anyone can report a
 * spammer's post and name a rival as its author, or name one person's event
 * and another's address. The record, strongest first:
 *  1. the stored event with the reported id;
 *  2. the copy that was kept when that event was taken down;
 *  3. an event stored at the reported address.
 * The post found that way is the whole answer: its author, and its own
 * address. An address the report gives beside an event that was found by its
 * id is not looked at.
 *
 * Nothing for a post this server does not have, and nothing for a message: a
 * gift wrap is signed by a throwaway key, whatever the report calls it.
 *
 * Call it through `decide`, which asks once for each report and keeps the
 * answer.
 */
async function lookUpPosts<T extends NamedPost>(named: readonly T[]): Promise<Map<T, ReportedPost>> {
  const out = new Map<T, ReportedPost>();
  const posts = named.filter((r) => r.targetType !== "dm" && (r.targetEventId || r.targetCoordinate));
  if (posts.length === 0) return out;

  const ids = [...new Set(posts.map((r) => r.targetEventId).filter((id): id is string => !!id))];
  type Stored = Array<{ id: string; pubkey: string; kind: number; d_tag: string | null }>;
  type Kept = Array<{ id: string; pubkey: string; kind: number; tags: string[][] | null }>;
  const [stored, kept] = ids.length
    ? ((await Promise.all([
        db.execute(
          sql`SELECT id, pubkey, kind, d_tag FROM relay.events WHERE id IN (${values(ids)}) AND kind <> ${KIND_GIFT_WRAP}`,
        ),
        db.execute(
          sql`SELECT event_id AS id, pubkey, kind, event -> 'tags' AS tags FROM relay.tombstones
              WHERE event_id IN (${values(ids)}) AND kind <> ${KIND_GIFT_WRAP}`,
        ),
      ])) as unknown as [Stored, Kept])
    : [[], []];
  const byId = new Map<string, ReportedPost>();
  // A copy kept without its tags can't say where it sat: it has no address then.
  for (const e of kept) {
    byId.set(e.id, { author: e.pubkey, coordinate: e.tags ? addressOf({ kind: e.kind, pubkey: e.pubkey, tags: e.tags }) : null });
  }
  for (const e of stored) {
    byId.set(e.id, { author: e.pubkey, coordinate: addressOf({ kind: e.kind, pubkey: e.pubkey, tags: [["d", e.d_tag ?? ""]] }) });
  }

  // An address names its author, but only an event stored there makes it this
  // server's record and not the reporter's.
  const addressed = posts
    .filter((r) => !(r.targetEventId && byId.has(r.targetEventId)))
    .map((r) => ({ r, at: r.targetCoordinate ? parseCoordinate(r.targetCoordinate) : null }));
  const asked = addressed.flatMap((p) => (p.at ? [p.at] : []));
  const held = asked.length
    ? ((await db.execute(
        sql`SELECT DISTINCT kind, pubkey, d_tag FROM relay.events
            WHERE (pubkey, kind, d_tag) IN (${sql.join(
              asked.map((a) => sql`(${a.pubkey}, ${a.kind}::int, ${a.d})`),
              sql`, `,
            )})`,
      )) as unknown as Array<{ kind: number; pubkey: string; d_tag: string }>)
    : [];
  const heldAt = new Set(held.map((e) => `${e.kind}:${e.pubkey}:${e.d_tag}`));

  for (const r of posts) {
    const found = r.targetEventId ? byId.get(r.targetEventId) : undefined;
    if (found) out.set(r, found);
  }
  for (const { r, at } of addressed) {
    const address = at ? `${at.kind}:${at.pubkey}:${at.d}` : null;
    if (at && address && heldAt.has(address)) out.set(r, { author: at.pubkey, coordinate: address });
  }
  return out;
}

/**
 * What each report is about, asked once and kept with the report
 * (`author_pubkey`, `post_coordinate`, `post_checked_at`). Everything that
 * shows a report or acts on one reads this and nothing else: the account
 * (`author`, else the one the reporter named), which events may be shown as
 * the reported post (`isThePost`), and what a removal may touch.
 *
 * Kept because the relay's contents change under a report. Between a
 * reviewer's look and their action the author can delete the post, and anyone
 * can publish somebody's event that has the reported id. Were the record asked
 * again each time, either would move a suspension or a removal to an account
 * or a post the reviewer never saw. A new report is decided as it comes in; one
 * from before the columns existed, the first time it is listed, opened or acted
 * on.
 */
async function decide(rows: readonly ReportRow[]): Promise<Map<string, ReportedPost>> {
  const out = new Map<string, ReportedPost>();
  const open = rows.filter((r) => !r.postCheckedAt);
  for (const r of rows) if (r.postCheckedAt) out.set(r.id, { author: r.authorPubkey, coordinate: r.postCoordinate });
  if (open.length === 0) return out;

  const found = await lookUpPosts(open);
  for (const r of open) {
    const post = found.get(r) ?? NO_POST;
    const kept = await db
      .update(reports)
      .set({ authorPubkey: post.author, postCoordinate: post.coordinate, postCheckedAt: new Date() })
      .where(and(eq(reports.id, r.id), isNull(reports.postCheckedAt)))
      .returning({ id: reports.id });
    if (kept.length > 0) {
      out.set(r.id, post);
      continue;
    }
    // Decided by somebody else meanwhile: theirs stands.
    const [theirs] = await db
      .select({ author: reports.authorPubkey, coordinate: reports.postCoordinate })
      .from(reports)
      .where(eq(reports.id, r.id))
      .limit(1);
    out.set(r.id, theirs ?? post);
  }
  return out;
}

/** How many reports from before `decide` kept its answer are asked in one go. */
const BACKLOG_BATCH = 500;

/**
 * Ask for every open report that has not been asked about yet. What is matched
 * across reports (the queue for one account, the count of earlier reports, a
 * dismissal of all, what a suspension or a removal answers) reads the kept
 * answer of each row, and for a row without one that would be its reporter's
 * word. Nothing to do once the reports from before are through: a new one is
 * decided as it comes in.
 */
async function decideBacklog(): Promise<void> {
  const waiting = await db
    .select()
    .from(reports)
    .where(and(eq(reports.status, "open"), isNull(reports.postCheckedAt)))
    .limit(BACKLOG_BATCH);
  if (waiting.length > 0) await decide(waiting);
}

/** The account a report is about: the post's author, else the reporter's word. */
const accountOf = (row: ReportRow, post: ReportedPost | undefined) => post?.author ?? row.targetPubkey;

async function reporterContext(pubkey: string): Promise<ReporterDTO> {
  const [appUser, fp] = await Promise.all([isAppUser(pubkey), reporterFootprint(pubkey)]);
  return {
    pubkey,
    appUser,
    firstSeenAt: fp.firstSeenAt ? fp.firstSeenAt.toISOString() : null,
    spacesJoined: fp.spacesJoined,
    contentEventsHere: fp.contentEventsHere,
    reportsFiled: fp.reportsFiled,
    reportsFiledLast24h: fp.reportsFiledLast24h,
    reportsDismissedAsForeign: fp.reportsDismissedAsForeign,
    reportsActioned: fp.reportsActioned,
  };
}

function serializeReport(
  r: ReportRow,
  spaces: ReadonlyMap<string, ReportSpaceDTO>,
  posts: ReadonlyMap<string, ReportedPost>,
): ReportDTO {
  const out: ReportDTO = {
    id: r.id,
    source: r.source,
    targetType: r.targetType,
    category: r.category,
    status: r.status,
    createdAt: r.createdAt.toISOString(),
  };
  if (r.reporterPubkey) out.reporterPubkey = r.reporterPubkey;
  if (r.targetEventId) out.targetEventId = r.targetEventId;
  if (r.targetCoordinate) out.targetCoordinate = r.targetCoordinate;
  const about = accountOf(r, posts.get(r.id));
  if (about) out.targetPubkey = about;
  if (r.targetPubkey && r.targetPubkey !== about) out.namedPubkey = r.targetPubkey;
  if (r.targetKind !== null && r.targetKind !== undefined) out.targetKind = r.targetKind;
  if (r.targetContext && Object.keys(r.targetContext).length > 0) {
    out.targetContext = r.targetContext as Record<string, string>;
    const space = r.targetContext.spaceId ? spaces.get(r.targetContext.spaceId) : undefined;
    if (space) out.space = space;
  }
  if (r.note) out.note = r.note;
  if (r.resolution) out.resolution = r.resolution;
  if (r.resolutionNote) out.resolutionNote = r.resolutionNote;
  if (r.resolvedAt) out.resolvedAt = r.resolvedAt.toISOString();
  if (r.resolvedBy) out.resolvedBy = r.resolvedBy;
  if (r.triage) out.triage = r.triage;
  return out;
}

/** The wire shape, with the spaces they name looked up, and what each is about
 *  (`decide`: read from the row, except for a report from before that was kept). */
export async function serializeReports(rows: readonly ReportRow[]): Promise<ReportDTO[]> {
  const [spaces, posts] = await Promise.all([reportSpaces(rows), decide(rows)]);
  return rows.map((row) => serializeReport(row, spaces, posts));
}

/** Keyed hash of a guest reporter's IP — stable for flood detection, never reversible. */
export function hashReporterIp(ip: string): string {
  return createHmac("sha256", config.reportIpSalt).update(`report-ip:${ip.trim()}`).digest("hex");
}

/** The open report the dedupe index matched for this input. */
async function findOpenDuplicate(input: ReportInput): Promise<ReportRow | null> {
  const reporter = input.reporterPubkey
    ? eq(reports.reporterPubkey, input.reporterPubkey)
    : input.reporterIpHash
      ? and(sql`${reports.reporterPubkey} IS NULL`, eq(reports.reporterIpHash, input.reporterIpHash))
      : null;
  if (!reporter) return null;
  const [row] = await db
    .select()
    .from(reports)
    .where(
      and(
        eq(reports.status, "open"),
        reporter,
        eq(reports.targetType, input.targetType),
        sql`COALESCE(${reports.targetEventId}, '') = ${input.targetEventId ?? ""}`,
        sql`COALESCE(${reports.targetCoordinate}, '') = ${input.targetCoordinate ?? ""}`,
        sql`COALESCE(${reports.targetPubkey}, '') = ${input.targetPubkey ?? ""}`,
      ),
    )
    .limit(1);
  return row ?? null;
}

export type FileResult =
  | {
      limited: false;
      report: ReportRow;
      created: boolean;
      /** Settles when everyone has been told: the operators (push enqueue +
       *  webhook) and the moderators of the space it happened in. */
      notified: Promise<void>;
    }
  | {
      /** The reporter is over config.reportsMaxOpenPerReporter. Through the
       *  HTTP door nothing is stored (`report` null; the route answers 429);
       *  a kind 1984 is stored closed with REPORTER_LIMIT_RESOLUTION. */
      limited: true;
      report: ReportRow | null;
      created: boolean;
      notified: Promise<void>;
    };

const NOT_NOTIFIED = Promise.resolve();

/** The reporter already has `cap` open reports (counted up to the cap). Urgent
 *  ones are counted by themselves: whoever reported a lot of spam must still
 *  get one about a child through. */
async function reporterAtCap(pubkey: string, category: ReportCategory, cap: number): Promise<boolean> {
  const [row] = (await db.execute(
    sql`SELECT COUNT(*)::int AS n FROM (
          SELECT 1 FROM app.reports
          WHERE reporter_pubkey = ${pubkey} AND status = 'open'
            AND (category = ${URGENT_CATEGORY}) = ${category === URGENT_CATEGORY}
          LIMIT ${cap}) o`,
  )) as unknown as Array<{ n: number }>;
  return (row?.n ?? 0) >= cap;
}

/** The row an input repeats: its own kind 1984 (replay), else the open
 *  (reporter, target) duplicate. */
async function findExisting(input: ReportInput): Promise<ReportRow | null> {
  // A replayed kind 1984 matches its own report_event_id; the same report
  // through the other door (soot falls back to POST /reports when the relay
  // publish fails) matches the open (reporter, target) duplicate instead.
  const byEvent = input.reportEventId
    ? (await db.select().from(reports).where(eq(reports.reportEventId, input.reportEventId)).limit(1))[0]
    : undefined;
  return byEvent ?? (await findOpenDuplicate(input));
}

/** Tell the operators of a new report, and moderators of what is new to them. */
async function announce(report: ReportRow | null, news: readonly SpaceReportNews[]): Promise<void> {
  const told = await Promise.allSettled([report ? notifyNewReport(report) : undefined, notifyModerators(news)]);
  for (const t of told) {
    if (t.status === "rejected") console.error("[reports] notify failed:", (t.reason as Error)?.message ?? t.reason);
  }
}

/** A repeat of a report that is already here is nothing new to the operators,
 *  but may be to a space: the same person reported from a second one, or again
 *  after its moderators had decided. */
async function repeated(report: ReportRow, input: ReportInput): Promise<FileResult> {
  const replayed = input.reportEventId !== null && report.reportEventId === input.reportEventId;
  const news = report.status === "open" ? await spaceReportService.take(report, input, replayed) : [];
  // The operators' copy keeps the first reason, except for the one that can't wait.
  if (!replayed && input.category === URGENT_CATEGORY && report.category !== URGENT_CATEGORY) {
    const [raised] = await db
      .update(reports)
      .set({ category: URGENT_CATEGORY, note: input.note ?? report.note })
      .where(and(eq(reports.id, report.id), eq(reports.status, "open"), ne(reports.category, URGENT_CATEGORY)))
      .returning();
    if (raised) return { limited: false, report: raised, created: false, notified: announce(raised, news) };
  }
  return { limited: false, report, created: false, notified: announce(null, news) };
}

/** Was this post reported over a child, in this report or another one? */
async function overAChild(row: ReportRow, post: ReportedPost): Promise<boolean> {
  if (row.category === URGENT_CATEGORY) return true;
  const same = [
    row.targetEventId ? sql`target_event_id = ${row.targetEventId}` : null,
    post.coordinate ? reportIsAboutAddress(post.coordinate) : null,
  ].filter((v) => v !== null);
  if (same.length === 0) return false;
  const found = (await db.execute(
    sql`SELECT 1 FROM app.reports
        WHERE category = ${URGENT_CATEGORY} AND status <> 'dismissed' AND (${sql.join(same, sql` OR `)}) LIMIT 1`,
  )) as unknown as unknown[];
  return found.length > 0;
}

/** Is this, signature checked, the event the report names? By its id; or, for
 *  a report that gives only an address, by that. And never somebody else's
 *  where this server knows whose post it is. */
function isReportedEvent(event: RelayEventRow, row: ReportRow, post: ReportedPost): boolean {
  const named = row.targetEventId ? event.id === row.targetEventId : addressOf(event) === row.targetCoordinate;
  return named && (post.author === null || isThePost(event, post)) && verifyEvent(event);
}

export interface FileOptions {
  /** The ingest path's origin verdict (lib/reports/foreignReport.ts). A
   *  foreign report is stored closed — dismissed, resolution "foreign" — and
   *  notifies nobody; the verdict is kept in `triage` either way. */
  origin?: OriginVerdict;
}

export const reportService = {
  /**
   * File a report. Deduped on (reporter, target) while open — a repeat (or a
   * re-ingested kind 1984) returns the existing row and notifies no operator.
   * The space it happened in gets a copy of its own (spaceReportService), over
   * the cap too: that one only protects the operators' queue.
   */
  async file(filed: ReportInput, opts: FileOptions = {}, attempt = 0): Promise<FileResult> {
    const input = await nameSpaceOwner(filed);
    const foreign = opts.origin?.origin === "foreign";
    if (foreign) {
      // An open report by the same reporter on the same target was judged
      // local (or came through the app): this copy folds into it.
      const open = await findOpenDuplicate(input);
      if (open) return { limited: false, report: open, created: false, notified: NOT_NOTIFIED };
    }
    // The per-account cap. A foreign report never counts (stored closed), a
    // guest is capped per IP at the gateway, and a repeat of an existing
    // report is not a new one — it folds in as it would below the cap.
    const cap = config.reportsMaxOpenPerReporter;
    const limited =
      !foreign && cap > 0 && !!input.reporterPubkey && (await reporterAtCap(input.reporterPubkey, input.category, cap));
    if (limited) {
      const existing = await findExisting(input);
      if (existing) return repeated(existing, input);
      if (input.source === "http") return { limited: true, report: null, created: false, notified: NOT_NOTIFIED };
    }
    // What it is about, asked now and kept (`decide` says why).
    const post = (await lookUpPosts([input])).get(input) ?? NO_POST;
    // An account that is already suspended keeps being reported from other
    // relays. With nothing of the report's left here, it is answered already.
    const about = { ...input, targetPubkey: post.author ?? input.targetPubkey };
    const answered = !foreign && !limited && (await alreadyAnswered(about));
    const bySystem = { resolvedBy: SYSTEM_ACTOR, resolvedAt: new Date() };
    const closed = foreign
      ? { status: "dismissed" as const, resolution: FOREIGN_RESOLUTION, ...bySystem }
      : limited
        ? { status: "dismissed" as const, resolution: REPORTER_LIMIT_RESOLUTION, ...bySystem }
        : answered
          ? { status: "actioned" as const, resolution: ALREADY_ANSWERED_RESOLUTION, ...bySystem }
          : {};
    const inserted = await db
      .insert(reports)
      .values({
        id: nanoid(16),
        source: input.source,
        reporterPubkey: input.reporterPubkey,
        reporterIpHash: input.reporterIpHash,
        targetType: input.targetType,
        targetEventId: input.targetEventId,
        targetCoordinate: input.targetCoordinate,
        targetPubkey: input.targetPubkey,
        authorPubkey: post.author,
        postCoordinate: post.coordinate,
        postCheckedAt: new Date(),
        targetKind: input.targetKind,
        targetContext: input.targetContext,
        category: input.category,
        note: input.note,
        reportEventId: input.reportEventId,
        triage: opts.origin ? { origin: opts.origin.origin, signals: opts.origin.signals } : undefined,
        ...closed,
      })
      .onConflictDoNothing()
      .returning();

    if (inserted[0]) {
      const report = inserted[0];
      if (foreign || answered) return { limited: false, report, created: true, notified: NOT_NOTIFIED };
      const news = await spaceReportService.take(report, input);
      return { limited, report, created: true, notified: announce(limited ? null : report, news) };
    }

    const existing = await findExisting(input);
    if (!existing) {
      // The open duplicate was resolved between the conflict and the lookup:
      // the target is no longer deduped, so this report files fresh.
      if (attempt === 0) return this.file(input, opts, 1);
      throw new Error("report conflicted but no matching row was found");
    }
    return repeated(existing, input);
  },

  /**
   * Re-judge the OPEN relay-sourced reports by today's rules and close the ones
   * that would not be open if they arrived now: the foreign ones (dismissed,
   * resolution "foreign") and those about an account that has been suspended
   * since (actioned, "already_suspended"). For a queue that filled up before
   * the rules existed or changed. `apply: false` only reports what would close.
   */
  async triageOpenForeign(opts: {
    apply: boolean;
    actor: string;
    classify?: (input: ReportInput) => Promise<OriginVerdict>;
  }): Promise<{ checked: number; foreign: string[]; answered: string[]; closed: number }> {
    const classify = opts.classify ?? classifyOrigin;
    const open = await db
      .select()
      .from(reports)
      .where(and(eq(reports.status, "open"), eq(reports.source, "nostr")))
      .orderBy(desc(reports.createdAt), desc(reports.id));
    const foreign: string[] = [];
    const answered: string[] = [];
    let closed = 0;
    await decideBacklog();
    const posts = await decide(open);
    for (const row of open) {
      const input = rowToInput(row);
      const verdict = await classify(input);
      const isForeign = verdict.origin === "foreign";
      const account = accountOf(row, posts.get(row.id));
      if (!isForeign && !(await alreadyAnswered({ ...input, targetPubkey: account }))) continue;
      (isForeign ? foreign : answered).push(row.id);
      if (!opts.apply) continue;
      const updated = await db
        .update(reports)
        .set({
          status: isForeign ? "dismissed" : "actioned",
          resolution: isForeign ? FOREIGN_RESOLUTION : ALREADY_ANSWERED_RESOLUTION,
          resolvedBy: opts.actor,
          resolvedAt: new Date(),
          triage: { ...(row.triage ?? {}), origin: verdict.origin, signals: verdict.signals },
        })
        // Still open: a reviewer may have acted on it since the select.
        .where(and(eq(reports.id, row.id), eq(reports.status, "open")))
        .returning({ id: reports.id });
      if (updated.length === 0) continue;
      closed += 1;
      await logPlatformAudit(opts.actor, isForeign ? "report_foreign" : "report_already_suspended", account, {
        reportId: row.id,
        category: row.category,
        targetType: row.targetType,
        signals: verdict.signals,
      });
    }
    return { checked: open.length, foreign, answered, closed };
  },

  async get(id: string): Promise<ReportRow | null> {
    const [row] = await db.select().from(reports).where(eq(reports.id, id)).limit(1);
    return row ?? null;
  },

  /** Newest first, keyset-paginated. What is open and about a child comes
   *  before everything else. */
  async list(opts: { status: ReportStatus; target?: string; cursor?: string; limit?: number }) {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
    await decideBacklog();
    const conditions = [eq(reports.status, opts.status)];
    if (opts.target) conditions.push(reportIsAbout(opts.target));
    const after = opts.cursor ? decodeCursor(opts.cursor) : null;
    if (opts.cursor && !after) return null;
    if (after) {
      // Compare against the cursor row's stored timestamp: Postgres keeps
      // microseconds, a JS Date only milliseconds.
      conditions.push(
        opts.status === "open"
          ? sql`((category = 'child_safety'), created_at, id) < (SELECT (r.category = 'child_safety'), r.created_at, r.id FROM app.reports r WHERE r.id = ${after})`
          : sql`(${reports.createdAt}, ${reports.id}) < (SELECT r.created_at, r.id FROM app.reports r WHERE r.id = ${after})`,
      );
    }
    const rows = await db
      .select()
      .from(reports)
      .where(and(...conditions))
      .orderBy(
        ...(opts.status === "open" ? [sql`(category = 'child_safety') DESC`] : []),
        desc(reports.createdAt),
        desc(reports.id),
      )
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      reports: page,
      nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
    };
  },

  /** The report plus what the reviewer needs to judge it: the target, and
   *  the reporter's own footprint (`reporter`, omitted for a guest). */
  async detail(row: ReportRow): Promise<{ report: ReportDTO; target: Record<string, unknown>; reporter?: ReporterDTO }> {
    let event: RelayEventRow | null = null;
    let presence: PostPresence | undefined;
    // What it is about, by this server's record and as it was kept (decide).
    // An event that is not that post is not shown as it, whatever its id.
    await decideBacklog();
    const post = (await decide([row])).get(row.id) ?? NO_POST;
    if (row.targetType !== "dm" && (row.targetEventId || row.targetCoordinate)) {
      const byId = row.targetEventId ? await getRelayEvent(row.targetEventId) : null;
      if (byId && isThePost(byId, post)) event = byId;
      if (!event && post.coordinate) event = await getEventByCoordinate(post.coordinate);
      presence = event ? "here" : "absent";
      if (!event && row.targetEventId) {
        const kept = await takenDown(row.targetEventId, post);
        if (kept) {
          presence = "removed";
          event = kept.event;
        } else if (await wasDeleted(row.targetEventId, accountOf(row, post))) {
          presence = "deleted";
        }
      }
    }

    const pubkey = accountOf(row, post) ?? null;
    let profile: Record<string, string> | undefined;
    if (pubkey) {
      const [p] = await db.select().from(cachedProfiles).where(eq(cachedProfiles.pubkey, pubkey)).limit(1);
      if (p) {
        profile = { pubkey };
        for (const [k, v] of Object.entries({
          name: p.name,
          displayName: p.displayName,
          picture: p.picture,
          about: p.about,
          nip05: p.nip05,
        })) {
          if (v) profile[k] = v;
        }
      }
    }

    // Prior reports: others against the same account (or, without one, the
    // same event / coordinate) in the window.
    const since = sql`NOW() - make_interval(days => ${PRIOR_WINDOW_DAYS})`;
    const sameTarget = pubkey
      ? reportIsAbout(pubkey)
      : row.targetEventId
        ? sql`target_event_id = ${row.targetEventId}`
        : row.targetCoordinate
          ? sql`target_coordinate = ${row.targetCoordinate}`
          : null;
    let priorReports = 0;
    let distinctReporters = 0;
    if (sameTarget) {
      const [counts] = (await db.execute(
        sql`SELECT COUNT(*)::int AS n,
                   COUNT(DISTINCT COALESCE(reporter_pubkey, 'ip:' || reporter_ip_hash))::int AS reporters
            FROM app.reports
            WHERE ${sameTarget} AND id <> ${row.id} AND created_at >= ${since}`,
      )) as unknown as Array<{ n: number; reporters: number }>;
      priorReports = counts?.n ?? 0;
      distinctReporters = counts?.reporters ?? 0;
    }

    const target: Record<string, unknown> = { priorReports, distinctReporters };
    if (event) target.event = event;
    if (presence) target.presence = presence;
    if (presence === "removed") target.removed = true;
    if (profile) target.profile = profile;
    if (pubkey) {
      const { firstSeenAt, ...held } = await accountFootprint(pubkey);
      const account: TargetAccountDTO = { ...held, firstSeenAt: firstSeenAt ? firstSeenAt.toISOString() : null };
      target.account = account;
      const mode = await suspensionService.modeOf(pubkey);
      // `suspended` keeps its original meaning for soot's inbox (hidden from
      // the API); `suspensionMode` says which tier.
      target.suspended = mode !== null;
      target.suspensionMode = mode;
    }
    const place = await reportPlace(row, event);
    if (place) target.space = place;
    const report = serializeReport(row, await reportSpaces([row]), new Map([[row.id, post]]));
    const out: { report: ReportDTO; target: Record<string, unknown>; reporter?: ReporterDTO } = { report, target };
    if (row.reporterPubkey) out.reporter = await reporterContext(row.reporterPubkey);
    return out;
  },

  /**
   * Apply an action and record it. Rules (soot's inbox relies on them):
   *  - a dismissed report takes no further action (409 REPORT_DISMISSED);
   *  - an actioned report can take another action (remove, then suspend), but
   *    cannot be dismissed (409 REPORT_ACTIONED);
   *  - `resolution` echoes the last action string.
   * remove_* / suspend_pubkey / shadow_pubkey also close the other open reports
   * they answer, with the same resolution. `opts.all` does the same for a
   * dismissal: every open report about that account, or, when the report is
   * about no account, the others about none that name the same thing. "That
   * account" and "that post" are what `decide` kept, the same as `detail`
   * shows.
   */
  async resolve(
    id: string,
    action: ReportAction,
    actor: string,
    note?: string | null,
    opts: { all?: boolean; keepFiles?: boolean; event?: RelayEventRow } = {},
  ): Promise<
    | { ok: true; report: ReportRow; siblings: number; detail?: Record<string, unknown> }
    | { ok: false; status: number; code: string; error: string }
  > {
    await decideBacklog();
    const row = await this.get(id);
    if (!row) return { ok: false, status: 404, code: "NOT_FOUND", error: "Report not found" };
    if (row.status === "dismissed") {
      return { ok: false, status: 409, code: "REPORT_DISMISSED", error: "Report was dismissed" };
    }
    if (action === "dismiss" && row.status === "actioned") {
      return { ok: false, status: 409, code: "REPORT_ACTIONED", error: "Report was already actioned" };
    }

    const ctx: ActionContext = { actor, reportId: row.id, note: note ?? null };
    // What this is about: the post's author by this server's record, the
    // reporter's word only for a post that was never here. It is the answer
    // that was kept (decide), the one `detail` and the queue show, so an action
    // lands on what the reviewer was shown whatever the relay holds by now.
    const post = (await decide([row])).get(row.id) ?? NO_POST;
    const account = accountOf(row, post);
    const detail: Record<string, unknown> = {};
    let siblingScope: ReturnType<typeof sql> | null = null;
    let siblings = 0;

    switch (action) {
      case "dismiss":
      case "escalate":
        if (opts.all && action === "dismiss") {
          // About no account: the others that are about none either and name
          // the same thing. One that is about a post found here is somebody's.
          const sameThing = row.targetEventId
            ? sql`target_event_id = ${row.targetEventId}`
            : row.targetCoordinate
              ? sql`target_coordinate = ${row.targetCoordinate}`
              : null;
          siblingScope = account ? reportIsAbout(account) : sameThing && sql`(${reportIsAboutNobody} AND ${sameThing})`;
        }
        break;
      case "remove_event":
      case "remove_music": {
        if (!["event", "track", "album"].includes(row.targetType) || (!row.targetEventId && !row.targetCoordinate)) {
          return { ok: false, status: 400, code: "TARGET_NOT_REMOVABLE", error: "This report does not name a removable event" };
        }
        // Only the post it is about. Not what else the report's id or address
        // may lead to by now: no reviewer was shown that.
        const target = { eventId: row.targetEventId, coordinate: post.coordinate, author: post.author };
        ctx.keepFiles = opts.keepFiles ?? (await overAChild(row, post));
        let result = action === "remove_music" ? await removeMusic(target, ctx) : await removeEvent(target, ctx);
        if (!result.ok && result.code === "EVENT_NOT_FOUND" && opts.event) {
          // Not here, but the reviewer has it from another relay.
          const event = opts.event;
          if (!isReportedEvent(event, row, post)) {
            return { ok: false, status: 400, code: "EVENT_MISMATCH", error: "That is not the reported event" };
          }
          await removeElsewhere(event, ctx);
          // Its signature says whose it is, so the reports of it know now.
          await db
            .update(reports)
            .set({ authorPubkey: event.pubkey, postCoordinate: addressOf(event) })
            .where(and(isNull(reports.authorPubkey), or(eq(reports.id, row.id), eq(reports.targetEventId, event.id))));
          result = { ok: true, removed: [event.id], pubkey: event.pubkey, music: false, coordinate: addressOf(event) };
        }
        if (!result.ok) {
          return result.code === "NOT_MUSIC"
            ? { ok: false, status: 400, code: "NOT_MUSIC", error: "The reported event is not a track or album" }
            : { ok: false, status: 404, code: "EVENT_NOT_FOUND", error: "The reported event is not on this relay" };
        }
        detail.removed = result.removed;
        if (ctx.keepFiles) detail.filesKept = true;
        // The other reports this answers: of the events that were removed, and
        // of the address that was. Not of the id this report names, unless it
        // was that event: the id is the reporter's word, and the post may have
        // been found by its address. When nothing was removed now, the post was
        // taken down before, as the event with that id (`takenDown`).
        const ids = result.removed.length > 0 ? result.removed : [row.targetEventId].filter((v): v is string => !!v);
        const byId = ids.length
          ? sql`target_event_id IN (${sql.join(ids.map((v) => sql`${v}`), sql`, `)})`
          : sql`FALSE`;
        const address = result.coordinate === undefined ? target.coordinate : result.coordinate;
        siblingScope = address ? sql`(${byId} OR ${reportIsAboutAddress(address)})` : byId;
        break;
      }
      case "suspend_pubkey":
      case "shadow_pubkey": {
        if (!account) {
          return { ok: false, status: 400, code: "NO_TARGET_ACCOUNT", error: "This report does not name an account" };
        }
        const result = await suspendPubkey(account, ctx, action === "shadow_pubkey" ? "shadowed" : "suspended");
        if (!result.ok) {
          return { ok: false, status: 409, code: result.code, error: "An admin account can't be suspended" };
        }
        detail[action === "shadow_pubkey" ? "shadowed" : "suspended"] = account;
        siblings = result.closedReports;
        break;
      }
    }

    const status: ReportStatus = action === "dismiss" ? "dismissed" : "actioned";
    const [updated] = await db
      .update(reports)
      .set({ status, resolution: action, resolutionNote: note ?? null, resolvedBy: actor, resolvedAt: new Date() })
      .where(eq(reports.id, row.id))
      .returning();

    if (siblingScope) {
      const closed = (await db.execute(
        sql`UPDATE app.reports
            SET status = ${status}, resolution = ${action}, resolved_by = ${actor}, resolved_at = NOW(),
                resolution_note = ${`via report ${row.id}`}
            WHERE status = 'open' AND id <> ${row.id} AND ${siblingScope}
            RETURNING id`,
      )) as unknown as unknown[];
      siblings = closed.length;
    }
    // The actions that change something write their own entry where they do it.
    if (action === "dismiss" || action === "escalate") {
      await logPlatformAudit(actor, `report_${action}`, account, {
        reportId: row.id,
        category: row.category,
        targetType: row.targetType,
        targetEventId: row.targetEventId ?? undefined,
        note: note ?? undefined,
        closedReports: siblings > 0 ? siblings : undefined,
      });
    }
    return { ok: true, report: updated, siblings, detail };
  },
};

/** Report ids match `[A-Za-z0-9._:-]{1,128}` (soot puts them in URLs and push data). */
export const REPORT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function encodeCursor(r: ReportRow): string {
  return Buffer.from(r.id).toString("base64url");
}

function decodeCursor(cursor: string): string | null {
  const id = Buffer.from(cursor, "base64url").toString("utf8");
  return REPORT_ID_PATTERN.test(id) ? id : null;
}
