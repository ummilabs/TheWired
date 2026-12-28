import { sql } from "drizzle-orm";
import { text, boolean, timestamp, jsonb, integer, bigint, index, primaryKey, uniqueIndex } from "drizzle-orm/pg-core";
import { appSchema } from "./spaces.js";

/** The endpoints the unique index covers: as long as POST /push/subscribe takes
 *  them. An upsert has to name this condition (migration 0060). */
export const INDEXED_ENDPOINT = sql`octet_length(endpoint) <= 2048`;

/** Web Push (desktop) subscriptions — VAPID endpoint + keys. `endpoint` is
 *  UNIQUE for the reason a device's token is (pushDevices below). */
export const pushSubscriptions = appSchema.table(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    pubkey: text("pubkey").notNull(),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (t) => [uniqueIndex("idx_push_subs_endpoint").on(t.endpoint).where(INDEXED_ENDPOINT)],
);

/** Only `expo` can be delivered to, and only it can be registered (POST
 *  /push/devices). The column's CHECK still names the other two. */
export type PushProvider = "expo" | "apns" | "fcm";
export type PushPlatform = "ios" | "android";

/** Capability flags a device may register with.
 *  - `dm-headless`: an Android build with the background dm task. Its dm
 *    pushes are sent data-only, and the app decrypts them and posts the
 *    notification itself (who and what, no entry for a receipt). */
export const DEVICE_CAPS = ["dm-headless"] as const;
export type DeviceCap = (typeof DEVICE_CAPS)[number];

/** Mobile push devices. `token` is UNIQUE on purpose: a device belongs to
 *  whoever is signed in on it, and a re-register rebinds the pubkey. */
export const pushDevices = appSchema.table(
  "push_devices",
  {
    id: text("id").primaryKey(),
    pubkey: text("pubkey").notNull(),
    provider: text("provider").$type<PushProvider>().notNull(),
    token: text("token").notNull().unique(),
    platform: text("platform").$type<PushPlatform>().notNull(),
    appVersion: text("app_version"),
    locale: text("locale"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    /** The unread count the app showed when it last reported in (POST
     *  /push/seen); a push's badge is this plus what was queued since. */
    badgeBase: integer("badge_base").notNull().default(0),
    /** When badge_base was reported; null = never (an older build), and the
     *  badge then counts from last_seen_at with a baseline of zero. */
    badgeAt: timestamp("badge_at", { withTimezone: true }),
    /** What this install can do with a push beyond showing it (DEVICE_CAPS). */
    caps: jsonb("caps").$type<string[]>().notNull().default([]),
  },
  (t) => [index("idx_push_devices_pubkey").on(t.pubkey)],
);

export const notificationQueue = appSchema.table("notification_queue", {
  id: text("id").primaryKey(),
  pubkey: text("pubkey").notNull(),
  type: text("type").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  data: text("data"),
  sent: boolean("sent").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow(),
  /** Rows sharing (pubkey, collapse_key) send as one push. */
  collapseKey: text("collapse_key"),
  /** Deep link the tap opens (soot://…). */
  url: text("url"),
  attempts: integer("attempts").notNull().default(0),
  /** Not before this (a retry's backoff, or a send window); null = now. */
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
  sentAt: timestamp("sent_at", { withTimezone: true }),
});

export type SpaceNotifMode = "all" | "mentions" | "nothing";

export const notificationPreferences = appSchema.table("notification_preferences", {
  pubkey: text("pubkey").primaryKey(),
  enabled: boolean("enabled").notNull().default(true),
  mentions: boolean("mentions").notNull().default(true),
  dms: boolean("dms").notNull().default(true),
  newFollowers: boolean("new_followers").notNull().default(true),
  chatMessages: boolean("chat_messages").notNull().default(true),
  /** Desktop's legacy mute list — read as space_modes[id] = "nothing". */
  mutedSpaces: jsonb("muted_spaces").$type<string[]>().default([]),
  replies: boolean("replies").notNull().default(true),
  reactions: boolean("reactions").notNull().default(true),
  /** Reposts of my notes. NULL = no client ever sent it: nothing is pushed,
   *  as with false, but a client is told that this is not anybody's choice. */
  reposts: boolean("reposts"),
  zaps: boolean("zaps").notNull().default(true),
  releases: boolean("releases").notNull().default(true),
  friendRequests: boolean("friend_requests").notNull().default(true),
  /** A saved track / project got a newer version (music_update pushes). */
  musicUpdates: boolean("music_updates").notNull().default(true),
  /** Something was reported in a space they moderate (space_report pushes). */
  spaceReports: boolean("space_reports").notNull().default(true),
  /** `@everyone` pings in spaces (off = none, anywhere). */
  everyone: boolean("everyone").notNull().default(true),
  /** Spaces whose `@everyone` pings this account turned off. */
  everyoneMutedSpaces: jsonb("everyone_muted_spaces").$type<string[]>().notNull().default([]),
  /** spaceId → when its mute ends (unix seconds), or null for "until
   *  unmuted". The server reads the clock itself, so a timed mute lifts on
   *  time whether or not the app that set it is running. */
  spaceMuteUntil: jsonb("space_mute_until").$type<Record<string, number | null>>().notNull().default({}),
  spaceModes: jsonb("space_modes").$type<Record<string, SpaceNotifMode>>().notNull().default({}),
  watchedPubkeys: jsonb("watched_pubkeys").$type<string[]>().notNull().default([]),
  /** unix ms; null = off. */
  dndUntil: bigint("dnd_until", { mode: "number" }),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** Inverted index of notification_preferences.watched_pubkeys. */
export const watchedBy = appSchema.table(
  "watched_by",
  {
    authorPubkey: text("author_pubkey").notNull(),
    watcherPubkey: text("watcher_pubkey").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.authorPubkey, t.watcherPubkey] }),
    index("idx_watched_by_watcher").on(t.watcherPubkey),
  ],
);
