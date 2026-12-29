import { createHmac } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { reports, type ReportRow, type ReportStatus } from "../db/schema/reports.js";
import { cachedProfiles } from "../db/schema/profiles.js";
import { config } from "../config.js";
import { nanoid } from "../lib/id.js";
import { parseCoordinate, type ReportInput } from "../lib/reports/reportInput.js";
import { reportIsAbout } from "../lib/reports/reportAbout.js";
import {
  getEventByCoordinate,
  getRelayEvent,
  getTombstone,
  logPlatformAudit,
  removeEvent,
  removeMusic,
  suspendPubkey,
  type ActionContext,
  type RelayEventRow,
} from "./platformModeration.js";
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
   *  this server has one on record (`postsOf`), else the account the reporter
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

/** What a report names, as far as this server's own record goes. */
interface ReportedPost {
  /** Whose post it is. Absent when the post was never here. */
  author?: string;
  /** The report's address, when it counts (see `postsOf`). */
  coordinate: string | null;
}

type NamedPost = Pick<ReportRow, "id" | "targetType" | "targetEventId" | "targetCoordinate" | "authorPubkey">;

/**
 * Whose post each report is about, by this server's own record. The account in
 * a report is its reporter's word, and anyone can report a spammer's post and
 * name a rival as its author. What is shown to a reviewer, and what a
 * reviewer's action lands on, goes by this first.
 *
 * The record, strongest first:
 *  1. the stored event with the reported id;
 *  2. the copy that was kept when that event was taken down;
 *  3. the author that was on record the last time the report was looked at
 *     (`author_pubkey`): a post can be deleted between the moment a reviewer
 *     sees it and the moment they act;
 *  4. an event stored at the reported address.
 *
 * An id and an address in one report are meant to name the same post. Where
 * 1 to 3 give an author and the address is somebody else's, the address is the
 * reporter's word again and does not count: `coordinate` is null, and nothing
 * may be shown or removed by it.
 *
 * No author for a post this server never had, and none for a message.
 */
async function postsOf(rows: readonly NamedPost[]): Promise<Map<string, ReportedPost>> {
  const out = new Map<string, ReportedPost>();
  const posts = rows.filter((r) => r.targetType !== "dm" && (r.targetEventId || r.targetCoordinate));
  for (const r of rows) out.set(r.id, { coordinate: r.targetCoordinate });
  if (posts.length === 0) return out;

  type Found = Array<{ id: string; pubkey: string }>;
  const ids = [...new Set(posts.map((r) => r.targetEventId).filter((id): id is string => !!id))];
  const [stored, kept] = ids.length
    ? ((await Promise.all([
        db.execute(sql`SELECT id, pubkey FROM relay.events WHERE id IN (${values(ids)}) AND kind <> ${KIND_GIFT_WRAP}`),
        db.execute(
          sql`SELECT event_id AS id, pubkey FROM relay.tombstones
              WHERE event_id IN (${values(ids)}) AND kind IS DISTINCT FROM ${KIND_GIFT_WRAP}`,
        ),
      ])) as unknown as [Found, Found])
    : [[], []];
  const storedBy = new Map(stored.map((e) => [e.id, e.pubkey]));
  const keptBy = new Map(kept.map((e) => [e.id, e.pubkey]));

  const read = posts.map((r) => {
    const known =
      (r.targetEventId ? (storedBy.get(r.targetEventId) ?? keptBy.get(r.targetEventId)) : undefined) ??
      r.authorPubkey ??
      undefined;
    const named = r.targetCoordinate ? parseCoordinate(r.targetCoordinate) : null;
    const address = named && (!known || named.pubkey === known) ? named : null;
    return { r, known, address };
  });

  // An address names its author, but only an event stored there makes it this
  // server's record and not the reporter's.
  const asked = read.filter((p) => !p.known && p.address).map((p) => p.address!);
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

  for (const { r, known, address } of read) {
    const author =
      known ?? (address && heldAt.has(`${address.kind}:${address.pubkey}:${address.d}`) ? address.pubkey : undefined);
    out.set(r.id, { ...(author ? { author } : {}), coordinate: address ? r.targetCoordinate : null });
  }
  return out;
}

/** The authors alone, for the wire shape. */
async function postAuthors(rows: readonly ReportRow[]): Promise<Map<string, string>> {
  const authors = new Map<string, string>();
  for (const [id, post] of await postsOf(rows)) if (post.author) authors.set(id, post.author);
  return authors;
}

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
  authors: ReadonlyMap<string, string>,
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
  const about = authors.get(r.id) ?? r.targetPubkey;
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

/** The wire shape, with the spaces they name and the authors of the posts they
 *  are about looked up (a few queries a page). `authors`: already looked up. */
export async function serializeReports(
  rows: readonly ReportRow[],
  authors?: ReadonlyMap<string, string>,
): Promise<ReportDTO[]> {
  const [spaces, whose] = await Promise.all([reportSpaces(rows), authors ?? postAuthors(rows)]);
  return rows.map((row) => serializeReport(row, spaces, whose));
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

/** The reporter already has `cap` open reports (counted up to the cap). */
async function reporterAtCap(pubkey: string, cap: number): Promise<boolean> {
  const [row] = (await db.execute(
    sql`SELECT COUNT(*)::int AS n FROM (
          SELECT 1 FROM app.reports WHERE reporter_pubkey = ${pubkey} AND status = 'open' LIMIT ${cap}) o`,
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
  return { limited: false, report, created: false, notified: announce(null, news) };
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
      !foreign && cap > 0 && !!input.reporterPubkey && (await reporterAtCap(input.reporterPubkey, cap));
    if (limited) {
      const existing = await findExisting(input);
      if (existing) return repeated(existing, input);
      if (input.source === "http") return { limited: true, report: null, created: false, notified: NOT_NOTIFIED };
    }
    // An account that is already suspended keeps being reported from other
    // relays. With nothing of the report's left here, it is answered already.
    const answered = !foreign && !limited && (await alreadyAnswered(input));
    const bySystem = { resolvedBy: SYSTEM_ACTOR, resolvedAt: new Date() };
    const closed = foreign
      ? { status: "dismissed" as const, resolution: FOREIGN_RESOLUTION, ...bySystem }
      : limited
        ? { status: "dismissed" as const, resolution: REPORTER_LIMIT_RESOLUTION, ...bySystem }
        : answered
          ? { status: "actioned" as const, resolution: ALREADY_ANSWERED_RESOLUTION, ...bySystem }
          : {};
    // Whose post it is, asked while the post is here to ask (postsOf).
    const asFiled = { id: "", authorPubkey: null, ...input };
    const author = (await postsOf([asFiled])).get(asFiled.id)?.author ?? null;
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
        authorPubkey: author,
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
    for (const row of open) {
      const input = rowToInput(row);
      const verdict = await classify(input);
      const isForeign = verdict.origin === "foreign";
      if (!isForeign && !(await alreadyAnswered(input))) continue;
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
      await logPlatformAudit(opts.actor, isForeign ? "report_foreign" : "report_already_suspended", row.targetPubkey, {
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

  /** Newest first, keyset-paginated. */
  async list(opts: { status: ReportStatus; target?: string; cursor?: string; limit?: number }) {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
    const conditions = [eq(reports.status, opts.status)];
    if (opts.target) conditions.push(reportIsAbout(opts.target));
    const after = opts.cursor ? decodeCursor(opts.cursor) : null;
    if (opts.cursor && !after) return null;
    if (after) {
      // Compare against the cursor row's stored timestamp: Postgres keeps
      // microseconds, a JS Date only milliseconds.
      conditions.push(
        sql`(${reports.createdAt}, ${reports.id}) < (SELECT r.created_at, r.id FROM app.reports r WHERE r.id = ${after})`,
      );
    }
    const rows = await db
      .select()
      .from(reports)
      .where(and(...conditions))
      .orderBy(desc(reports.createdAt), desc(reports.id))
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
    // Whose post it is, before the reporter's word for it (postsOf).
    const post = (await postsOf([row])).get(row.id);
    let author = post?.author ?? null;
    if (row.targetType !== "dm" && (row.targetEventId || row.targetCoordinate)) {
      if (row.targetEventId) event = await getRelayEvent(row.targetEventId);
      if (!event && post?.coordinate) event = await getEventByCoordinate(post.coordinate);
      presence = event ? "here" : "absent";
      if (!event && row.targetEventId) {
        const tomb = await getTombstone(row.targetEventId);
        if (tomb && !tomb.restored) {
          presence = "removed";
          event = tomb.event;
        } else if (await wasDeleted(row.targetEventId, author ?? row.targetPubkey)) {
          presence = "deleted";
        }
      }
      // The profile beside a post is its author's, whatever was read a moment before.
      if (event && event.kind !== KIND_GIFT_WRAP) author = event.pubkey;
    }
    // Kept for the action that follows: the post may be gone by then.
    if (author && author !== row.authorPubkey) {
      await db.update(reports).set({ authorPubkey: author }).where(eq(reports.id, row.id));
    }

    const pubkey = author ?? row.targetPubkey ?? null;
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
    const [report] = await serializeReports([row], new Map(author ? [[row.id, author]] : []));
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
   * dismissal: every open report about that account (or that post, when the
   * report is about no account). "That account" is the one `postsOf` finds,
   * the same as `detail` shows.
   */
  async resolve(
    id: string,
    action: ReportAction,
    actor: string,
    note?: string | null,
    opts: { all?: boolean } = {},
  ): Promise<
    | { ok: true; report: ReportRow; siblings: number; detail?: Record<string, unknown> }
    | { ok: false; status: number; code: string; error: string }
  > {
    const row = await this.get(id);
    if (!row) return { ok: false, status: 404, code: "NOT_FOUND", error: "Report not found" };
    if (row.status === "dismissed") {
      return { ok: false, status: 409, code: "REPORT_DISMISSED", error: "Report was dismissed" };
    }
    if (action === "dismiss" && row.status === "actioned") {
      return { ok: false, status: 409, code: "REPORT_ACTIONED", error: "Report was already actioned" };
    }

    const ctx: ActionContext = { actor, reportId: row.id, note: note ?? null };
    // The account this is about: the post's author by this server's record,
    // the reporter's word only for a post that was never here. `detail` reads
    // the same record and keeps what it found, so an action lands on the
    // account the reviewer was shown, also when the post has gone since.
    const post = (await postsOf([row])).get(row.id);
    const account = post?.author ?? row.targetPubkey;
    const detail: Record<string, unknown> = {};
    let siblingScope: ReturnType<typeof sql> | null = null;
    let siblings = 0;

    switch (action) {
      case "dismiss":
      case "escalate":
        if (opts.all && action === "dismiss") {
          siblingScope = account
            ? reportIsAbout(account)
            : row.targetEventId
              ? sql`target_event_id = ${row.targetEventId}`
              : row.targetCoordinate
                ? sql`target_coordinate = ${row.targetCoordinate}`
                : null;
        }
        break;
      case "remove_event":
      case "remove_music": {
        if (!["event", "track", "album"].includes(row.targetType) || (!row.targetEventId && !row.targetCoordinate)) {
          return { ok: false, status: 400, code: "TARGET_NOT_REMOVABLE", error: "This report does not name a removable event" };
        }
        // An address that names somebody else's post than the id does is not
        // followed: it would remove what no reviewer was shown.
        const target = { eventId: row.targetEventId, coordinate: post?.coordinate ?? null };
        const result = action === "remove_music" ? await removeMusic(target, ctx) : await removeEvent(target, ctx);
        if (!result.ok) {
          return result.code === "NOT_MUSIC"
            ? { ok: false, status: 400, code: "NOT_MUSIC", error: "The reported event is not a track or album" }
            : { ok: false, status: 404, code: "EVENT_NOT_FOUND", error: "The reported event is not on this relay" };
        }
        detail.removed = result.removed;
        const ids = [row.targetEventId, ...result.removed].filter((v): v is string => !!v);
        const byId = ids.length
          ? sql`target_event_id IN (${sql.join(ids.map((v) => sql`${v}`), sql`, `)})`
          : sql`FALSE`;
        // The other reports this answers: of the same event, and of the
        // address that was removed (the report's own, when it was gone already).
        const address = result.coordinate === undefined ? target.coordinate : result.coordinate;
        siblingScope = address ? sql`(${byId} OR target_coordinate = ${address})` : byId;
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
