import { text, integer, bigint, boolean, timestamp, jsonb, index, primaryKey } from "drizzle-orm/pg-core";
import { appSchema, spaces } from "./spaces.js";

export const REPORT_CATEGORIES = [
  "child_safety",
  "spam",
  "harassment",
  "nudity",
  "illegal",
  "impersonation",
  "malware",
  "copyright",
  "other",
] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];

/** Seen to before anything else: first in the queue, a push of its own, and
 *  the files of what is taken down for it are kept (services/heldFiles.ts). */
export const URGENT_CATEGORY = "child_safety" satisfies ReportCategory;

export const REPORT_TARGET_TYPES = ["event", "user", "dm", "voice", "track", "album"] as const;
export type ReportTargetType = (typeof REPORT_TARGET_TYPES)[number];

export type ReportSource = "nostr" | "http";
export type ReportStatus = "open" | "actioned" | "dismissed";

/** Voice targets name a room / space; never message content. */
export interface ReportTargetContext {
  roomId?: string;
  spaceId?: string;
}

/** User reports (App Store 1.2) — migration 0030. Ids only, never the
 *  reported text: a DM report carries the gift-wrap id the operator cannot
 *  open, an event report the id the relay already holds. */
export const reports = appSchema.table("reports", {
  id: text("id").primaryKey(),
  source: text("source").$type<ReportSource>().notNull(),
  reporterPubkey: text("reporter_pubkey"),
  /** Keyed hash of a guest reporter's IP (config.reportIpSalt). */
  reporterIpHash: text("reporter_ip_hash"),
  targetType: text("target_type").$type<ReportTargetType>().notNull(),
  targetEventId: text("target_event_id"),
  targetCoordinate: text("target_coordinate"),
  /** The account the reporter named: their word, not this server's. */
  targetPubkey: text("target_pubkey"),
  /** What the report is about by this server's own record, asked once and kept
   *  (migration 0071, `decide` in services/reportService.ts): whose post it
   *  is, and the post's own address when it has one. `authorPubkey` null after
   *  the check: this server had no such post. `postCheckedAt` null: not asked
   *  yet (a report from before these columns). */
  authorPubkey: text("author_pubkey"),
  postCoordinate: text("post_coordinate"),
  postCheckedAt: timestamp("post_checked_at", { withTimezone: true }),
  targetKind: integer("target_kind"),
  targetContext: jsonb("target_context").$type<ReportTargetContext>(),
  category: text("category").$type<ReportCategory>().notNull(),
  note: text("note"),
  /** The kind-1984 id for nostr reports (unique: re-ingest is a no-op). */
  reportEventId: text("report_event_id").unique(),
  status: text("status").$type<ReportStatus>().notNull().default("open"),
  /** The last action taken (REPORT_ACTIONS), or why the system closed it:
   *  foreign | reporter_limit | already_suspended. */
  resolution: text("resolution"),
  resolutionNote: text("resolution_note"),
  resolvedBy: text("resolved_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  /** Reserved for automated triage (recommendations only, never verdicts). */
  triage: jsonb("triage").$type<Record<string, unknown>>(),
});

export type ReportRow = typeof reports.$inferSelect;

/** What a space's moderators decided about a report. */
export const SPACE_REPORT_OUTCOMES = ["dismissed", "deleted", "muted", "kicked", "banned"] as const;
export type SpaceReportOutcome = (typeof SPACE_REPORT_OUTCOMES)[number];

/** A space's own copy of a report about what happened in it — migration 0067,
 *  services/spaceReportService.ts. */
export const spaceReports = appSchema.table(
  "space_reports",
  {
    reportId: text("report_id").notNull().references(() => reports.id, { onDelete: "cascade" }),
    spaceId: text("space_id").notNull().references(() => spaces.id, { onDelete: "cascade" }),
    /** The same for every report of one thing. */
    targetKey: text("target_key").notNull(),
    targetPubkey: text("target_pubkey"),
    /** Null when the event doesn't say where it was posted. */
    channelId: text("channel_id"),
    /** The relay had the post when it was reported. */
    held: boolean("held").notNull().default(false),
    /** The reason given this time; the admins' copy keeps the first one. */
    category: text("category").$type<ReportCategory>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Null while it is open. */
    outcome: text("outcome").$type<SpaceReportOutcome>(),
    settledBy: text("settled_by"),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.reportId, t.spaceId] }),
    index("idx_space_reports_target").on(t.spaceId, t.targetKey),
  ],
);

export type DeletionStatus = "pending" | "complete";
export type OwnedSpacesMode = "delete" | "orphan";

/** Account deletion tombstone (App Store 5.1.1(v)) — migration 0030. */
export const accountDeletions = appSchema.table("account_deletions", {
  pubkey: text("pubkey").primaryKey(),
  vanishEventId: text("vanish_event_id").notNull(),
  vanishCreatedAt: bigint("vanish_created_at", { mode: "number" }).notNull(),
  vanishEvent: jsonb("vanish_event").$type<Record<string, unknown>>().notNull(),
  ownedSpaces: text("owned_spaces").$type<OwnedSpacesMode>(),
  status: text("status").$type<DeletionStatus>().notNull().default("pending"),
  /** step name → rows removed, written as each step finishes. */
  steps: jsonb("steps").$type<Record<string, number>>().notNull().default({}),
  requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
});
