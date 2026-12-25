import {
  isStampPresent,
  mergeFlooredStamps,
  parseStampMap,
  setStampPresence,
  type FlooredStamps,
  type StampMap,
} from "@ishtarservices/core";
import { createSlice, type PayloadAction } from "@reduxjs/toolkit";
import { moveDMs, pruneExpiredDMs } from "./dmSlice";

// ── Types ───────────────────────────────────────────────────────

export type NotificationType =
  | "mention"
  | "dm"
  | "follow"
  | "chat"
  | "invite"
  | "friend_request"
  | "zap"
  | "music_update"
  /** Someone replied to a note of mine. */
  | "reply"
  /** Someone reacted to a note of mine. */
  | "reaction"
  /** Someone reposted a note of mine. */
  | "repost"
  /** A person I subscribe to posted a note. */
  | "post"
  /** A person I subscribe to published a track or a project. */
  | "release"
  /** A new reply in a thread I subscribe to. */
  | "thread_reply"
  /** Music or an article published into a space set to "all". */
  | "space_post";

export interface InAppNotification {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  /** Pubkey of the actor (who triggered the notification) */
  actorPubkey?: string;
  /** Context for navigation (spaceId, channelId, conversationPubkey) */
  contextId?: string;
  timestamp: number;
  /** Unix seconds of the event behind it. `timestamp` is when this device
   *  received it. */
  createdAt?: number;
  read?: boolean;
  /** Action button type (e.g. "follow_back", "accept_friend") */
  actionType?: "follow_back" | "accept_friend";
  /** Target pubkey for the action */
  actionTarget?: string;
  /** Set once the toast has surfaced this notification.
   *  Prevents the toast from re-firing on app restart for persisted items. */
  toastShown?: boolean;
  /** Listed in the bell and shown as a dot on the app icon, but it adds
   *  nothing to the icon's count, never bounces it and never plays a sound. */
  quiet?: boolean;
  /** Never shown as a toast or a system notification: caught up on at
   *  sign-in, or a kind that only lists (reactions, reposts). */
  silent?: boolean;
  /** Feedback about the person's own action (a zap they sent): it leaves the
   *  list once its toast is gone and never counts as unread. */
  ephemeral?: boolean;
  /** Notifications with the same key fold into one entry while it is unread. */
  groupKey?: string;
  /** How many events are folded into this entry (1 when absent). */
  count?: number;
  /** Distinct actors folded in, newest first (at most MAX_GROUP_ACTORS). */
  actors?: string[];
  /** Ids of the events folded in, so a re-delivered one is not counted twice. */
  sourceIds?: string[];
  /** The note a click opens. */
  noteId?: string;
  /** A short extra the text is built from: a reaction's emoji, a zap's sats. */
  detail?: string;
  /** Unix seconds the message it quotes disappears; the entry goes with it. */
  expiresAt?: number;
}

/** Entries the bell keeps. Read ones are dropped first, then quiet ones. */
export const MAX_NOTIFICATIONS = 100;
/** Dismissed ids remembered, so a re-delivered event does not come back. */
export const MAX_DISMISSED_IDS = 1000;
export const MAX_GROUP_ACTORS = 3;
const MAX_GROUP_SOURCES = 50;

/** What the app icon shows: the count of loud unread notifications, and
 *  whether quiet ones wait as well. */
export interface Attention {
  count: number;
  quiet: boolean;
}

export function attentionOf(notifications: readonly InAppNotification[]): Attention {
  let count = 0;
  let quiet = false;
  for (const n of notifications) {
    if (n.read || n.ephemeral) continue;
    if (n.quiet) quiet = true;
    else count += n.count ?? 1;
  }
  return { count, quiet };
}

export interface SpaceMute {
  muted: boolean;
  /** Unix ms timestamp when mute expires. Undefined = permanent. */
  muteUntil?: number;
}

/** Per-channel notification mode (mirrors Discord's channel overrides) */
export type ChannelNotifMode = "default" | "all" | "mentions" | "nothing" | "muted";

/** Per-space notification settings (personal, not admin-controlled) */
/**
 * A space's mode until the user picks one. Matches the server's push default
 * and the mobile app, so a space behaves the same on every device.
 */
export const DEFAULT_SPACE_NOTIF_MODE: SpaceNotifSettings["mode"] = "mentions";

export interface SpaceNotifSettings {
  /** Notification mode for the space (default = global prefs) */
  mode: "all" | "mentions" | "nothing";
  /** Suppress @everyone / @here style pings */
  suppressEveryone: boolean;
  /** Suppress role-based @mentions */
  suppressRoleMentions: boolean;
}

export interface NotificationPreferences {
  enabled: boolean;
  mentions: boolean;
  dms: boolean;
  newFollowers: boolean;
  chatMessages: boolean;
  /** A saved track / project got a new version. */
  musicUpdates: boolean;
  /** Replies to my notes. */
  replies: boolean;
  /** Reactions to my notes (listed quietly). */
  reactions: boolean;
  /** Reposts of my notes (listed quietly). */
  reposts: boolean;
  /** Zaps I receive. */
  zaps: boolean;
  /** Posts and releases from people I subscribe to (listed quietly). */
  subscriptions: boolean;
  /** New replies in threads I follow (listed quietly). */
  threads: boolean;
  /** Follow a thread when I reply in it. */
  followRepliedThreads: boolean;
  browserNotifications: boolean;
  sound: boolean;
  /** Do Not Disturb mode */
  dnd: boolean;
  /** DND expiry as Unix ms timestamp. Undefined = permanent. */
  dndUntil?: number;
}

/** Do Not Disturb is on right now (it may have an end time). */
export function dndActive({ dnd, dndUntil }: NotificationPreferences): boolean {
  return dnd && (!dndUntil || dndUntil > Date.now());
}

const defaultPreferences: NotificationPreferences = {
  enabled: true,
  mentions: true,
  dms: true,
  newFollowers: true,
  chatMessages: true,
  musicUpdates: true,
  replies: true,
  reactions: true,
  reposts: true,
  zaps: true,
  subscriptions: true,
  threads: true,
  followRepliedThreads: false,
  // On in the desktop app, where the system's own settings decide what is
  // shown; off in a browser, where turning it on asks for permission. Only
  // a new account gets this: a saved choice is kept.
  browserNotifications: typeof window !== "undefined" && "__TAURI_INTERNALS__" in window,
  sound: false,
  dnd: false,
};

interface NotificationState {
  /** Unread message counts per space (aggregated across channels) */
  spaceUnread: Record<string, number>;
  /** Unread message counts per channel (key: "spaceId:channelId") */
  channelUnread: Record<string, number>;
  /** @mention counts per space */
  spaceMentions: Record<string, number>;
  /** @mention counts per channel (key: "spaceId:channelId") */
  channelMentions: Record<string, number>;
  /** In-app toast notifications */
  notifications: InAppNotification[];
  /** Per-space mute settings */
  spaceMutes: Record<string, SpaceMute>;
  /** User notification preferences */
  preferences: NotificationPreferences;
  /** Last-read timestamps per context (key: contextId, value: unix seconds) */
  lastReadTimestamps: Record<string, number>;
  /** Per-channel notification mode overrides (key: "spaceId:channelId") */
  channelNotifSettings: Record<string, ChannelNotifMode>;
  /** Per-space notification settings (key: spaceId) */
  spaceNotifSettings: Record<string, SpaceNotifSettings>;
  /** Captured old lastRead timestamps for unread divider positioning.
   *  Set when navigating to a channel that has unreads. */
  unreadDividerTimestamps: Record<string, number>;
  /** IDs of notifications that were dismissed/cleared by the user.
   *  Prevents re-delivered relay events from re-creating them. */
  dismissedNotifIds: string[];
  /** Unix seconds up to which activity on the account (replies, reactions,
   *  zaps…) has been taken in. The next sign-in asks relays only for what
   *  came after it. 0 = never. */
  activitySeenAt: number;
  /** People I subscribe to: pubkey → when (unix seconds). Nothing they
   *  posted before that notifies. Shared with my other devices through the
   *  `thewired:notifications` record (`features/notifications/subscriptions`). */
  watched: Record<string, WatchEntry>;
  /** Last-writer stamp of `watched` (unix seconds) against that record:
   *  the newer list wins as a whole. 0 = never set. */
  watchedAt: number;
  /** This device's subscribe / unsubscribe edits not yet published. A newer
   *  list from the record is taken with these replayed on top, so an edit
   *  made before the record was read never replaces the whole list. */
  watchedEdits: Record<string, WatchEdit>;
  /** The stamp of the list those edits were made on. */
  watchedBase: number;
  /** Threads I follow, by root note id, as signed stamps (+t followed at t,
   *  −t unfollowed at t), so every device's edits merge
   *  (`@ishtarservices/core` stamps). Shared through the
   *  `thewired:thread_subs` record. */
  threadSubs: StampMap;
  /** Tombstones at or before this were pruned (see `mergeFlooredStamps`). */
  threadSubsFloor: number;
  /** Addresses of releases (tracks, projects) of people I subscribe to that
   *  this account has already met, oldest first: a later version of one is
   *  an edit, not a release. */
  releasesSeen: Record<string, true>;
  /** Per space set to "all": the music and articles published into it that
   *  this account has met, and when its last complete prime started. Kept
   *  apart from `releasesSeen`, and capped per space, so one big space
   *  pushes nothing else out. Least recently used spaces go first. */
  spacePostsSeen: Record<string, SpacePostMemory>;
}

export interface SpacePostMemory {
  /** When the last complete prime of the space started (seconds): later
   *  sessions ask only for what changed since shortly before it. */
  primedAt?: number;
  /** Addresses met, least recently met first. */
  posts: Record<string, true>;
}

export interface WatchEntry {
  since: number;
}

export interface WatchEdit {
  on: boolean;
  at: number;
}

const MAX_WATCH_EDITS = 1000;

function recordEdit(state: NotificationState, pubkey: string, edit: WatchEdit): void {
  if (Object.keys(state.watchedEdits).length === 0) state.watchedBase = state.watchedAt;
  delete state.watchedEdits[pubkey];
  state.watchedEdits[pubkey] = edit;
  const keys = Object.keys(state.watchedEdits);
  if (keys.length > MAX_WATCH_EDITS) delete state.watchedEdits[keys[0]];
}

/** The most people one can subscribe to (the server keeps as many). */
export const MAX_WATCHED = 500;
/** Release addresses remembered (the oldest are forgotten first). */
export const MAX_RELEASES_SEEN = 2000;
/** Addresses remembered per space (as many as one prime fetches), and
 *  spaces remembered (only spaces set to "all" are). */
export const MAX_SPACE_POSTS_SEEN = 3000;
export const MAX_SPACES_REMEMBERED = 20;

const validKey = (key: unknown): key is string => typeof key === "string" && key.length > 0 && key.length <= 300;

/** Move keys to the newest end of an oldest-first record (adding the new
 *  ones); past `max`, the oldest go. */
function refreshKeys<T>(record: Record<string, T>, entries: ReadonlyArray<readonly [string, T]>, max: number): void {
  for (const [key, value] of entries) {
    if (!validKey(key)) continue;
    delete record[key];
    record[key] = value;
  }
  const all = Object.keys(record);
  for (let i = 0; i < all.length - max; i++) delete record[all[i]];
}

/** A restored space-post memory, merged under the live one. */
function restoredSpaceMemory(
  saved: unknown,
  live: Record<string, SpacePostMemory>,
): Record<string, SpacePostMemory> | null {
  if (!saved || typeof saved !== "object") return null;
  const merged: Record<string, SpacePostMemory> = {};
  const add = (spaceId: string, value: unknown) => {
    if (!validKey(spaceId) || !value || typeof value !== "object") return;
    const { posts, primedAt } = value as { posts?: unknown; primedAt?: unknown };
    if (!posts || typeof posts !== "object") return;
    const prev = merged[spaceId];
    const next: SpacePostMemory = { posts: { ...(prev?.posts ?? {}) } };
    refreshKeys(next.posts, Object.keys(posts).map((k) => [k, true] as const), MAX_SPACE_POSTS_SEEN);
    const at = Math.max(prev?.primedAt ?? 0, typeof primedAt === "number" && Number.isFinite(primedAt) ? primedAt : 0);
    if (at > 0) next.primedAt = at;
    refreshKeys(merged, [[spaceId, next]], MAX_SPACES_REMEMBERED);
  };
  for (const [spaceId, value] of Object.entries(saved)) add(spaceId, value);
  for (const [spaceId, value] of Object.entries(live)) add(spaceId, value);
  return merged;
}

/** Add keys to an oldest-first memory; past `max`, the oldest go. */
function remember(memory: Record<string, true>, keys: readonly unknown[], max: number): void {
  let changed = false;
  for (const key of keys) {
    if (typeof key !== "string" || key.length > 300 || memory[key]) continue;
    memory[key] = true;
    changed = true;
  }
  if (!changed) return;
  const all = Object.keys(memory);
  for (let i = 0; i < all.length - max; i++) delete memory[all[i]];
}

/** A restored memory merged under the live one (what this session met is newer). */
function restoredMemory(saved: unknown, live: Record<string, true>, max: number): Record<string, true> | null {
  if (!saved || typeof saved !== "object") return null;
  const merged: Record<string, true> = {};
  remember(merged, Object.keys(saved), Number.MAX_SAFE_INTEGER);
  remember(merged, Object.keys(live), Number.MAX_SAFE_INTEGER);
  const keys = Object.keys(merged);
  for (let i = 0; i < keys.length - max; i++) delete merged[keys[i]];
  return merged;
}

/** The most threads one can follow. */
export const MAX_THREAD_SUBS = 500;

/** Root ids of the threads followed now. */
export function followedThreads(subs: StampMap): string[] {
  return Object.keys(subs).filter((k) => isStampPresent(subs[k]));
}

const HEX64 = /^[0-9a-f]{64}$/;

const initialState: NotificationState = {
  spaceUnread: {},
  channelUnread: {},
  spaceMentions: {},
  channelMentions: {},
  notifications: [],
  spaceMutes: {},
  preferences: defaultPreferences,
  lastReadTimestamps: {},
  channelNotifSettings: {},
  spaceNotifSettings: {},
  unreadDividerTimestamps: {},
  dismissedNotifIds: [],
  activitySeenAt: 0,
  watched: {},
  watchedAt: 0,
  watchedEdits: {},
  watchedBase: 0,
  threadSubs: {},
  threadSubsFloor: 0,
  releasesSeen: {},
  spacePostsSeen: {},
};

function sameStamps(a: StampMap, b: StampMap): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

/** A stamp for a local edit: after every stamp seen so far, even one from a
 *  device whose clock runs ahead, so the edit wins the next merge. */
function nextStamp(state: NotificationState, at: number): number {
  return Math.max(state.watchedAt + 1, at);
}

/** Keep only well-formed entries of a list that came from storage or a relay. */
export function sanitizeWatched(input: unknown): Record<string, WatchEntry> {
  const out: Record<string, WatchEntry> = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  for (const [pubkey, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!HEX64.test(pubkey)) continue;
    const since = (raw as { since?: unknown } | null)?.since;
    out[pubkey] = { since: typeof since === "number" && Number.isFinite(since) && since > 0 ? Math.floor(since) : 0 };
    if (Object.keys(out).length >= MAX_WATCHED) break;
  }
  return out;
}

/** Already listed (as an entry or folded into one) or dismissed earlier. */
function isKnownNotification(state: NotificationState, id: string): boolean {
  if (state.dismissedNotifIds.includes(id)) return true;
  return state.notifications.some((n) => n.id === id || n.sourceIds?.includes(id));
}

function rememberDismissed(state: NotificationState, ids: readonly string[]): void {
  for (const id of ids) {
    if (!state.dismissedNotifIds.includes(id)) state.dismissedNotifIds.push(id);
  }
  if (state.dismissedNotifIds.length > MAX_DISMISSED_IDS) {
    state.dismissedNotifIds = state.dismissedNotifIds.slice(-MAX_DISMISSED_IDS);
  }
}

/** Over the cap, drop the oldest read entry, else the oldest quiet one, else
 *  the oldest: an unread message is the last thing to go. */
function trimNotifications(state: NotificationState): void {
  while (state.notifications.length > MAX_NOTIFICATIONS) {
    // The newest entry (the one just added, last) is never the one dropped.
    const older = state.notifications.slice(0, -1);
    let i = older.findIndex((n) => n.read || n.ephemeral);
    if (i < 0) i = older.findIndex((n) => n.quiet);
    const [dropped] = state.notifications.splice(Math.max(i, 0), 1);
    // A dropped entry must not come back as new when relays send it again.
    if (dropped) rememberDismissed(state, [dropped.id, ...(dropped.sourceIds ?? [])]);
  }
}

/** Fold `next` into the unread group entry `group`: one more event, its
 *  actor first, its text and time. The entry keeps its id. */
function foldInto(group: InAppNotification, next: InAppNotification): InAppNotification {
  const actors = group.actors ?? (group.actorPubkey ? [group.actorPubkey] : []);
  const actor = next.actorPubkey;
  return {
    ...group,
    title: next.title,
    body: next.body,
    timestamp: next.timestamp,
    createdAt: next.createdAt ?? group.createdAt,
    actorPubkey: actor ?? group.actorPubkey,
    noteId: next.noteId ?? group.noteId,
    detail: next.detail ?? group.detail,
    count: (group.count ?? 1) + (next.count ?? 1),
    actors: actor ? [actor, ...actors.filter((a) => a !== actor)].slice(0, MAX_GROUP_ACTORS) : actors,
    sourceIds: [...(group.sourceIds ?? [group.id]), next.id].slice(-MAX_GROUP_SOURCES),
    // A live event in a group caught up on silently makes it toast again;
    // one that never pops up (silent, or born toast-shown) changes nothing.
    silent: group.silent === true && next.silent === true,
    toastShown: next.silent || next.toastShown ? group.toastShown : false,
  };
}

export const notificationSlice = createSlice({
  name: "notifications",
  initialState,
  reducers: {
    incrementUnread(
      state,
      action: PayloadAction<{ spaceId: string; channelId: string }>,
    ) {
      const { spaceId, channelId } = action.payload;
      state.spaceUnread[spaceId] = (state.spaceUnread[spaceId] ?? 0) + 1;
      state.channelUnread[channelId] =
        (state.channelUnread[channelId] ?? 0) + 1;
    },

    incrementMention(
      state,
      action: PayloadAction<{ spaceId: string; channelId: string }>,
    ) {
      const { spaceId, channelId } = action.payload;
      state.spaceMentions[spaceId] =
        (state.spaceMentions[spaceId] ?? 0) + 1;
      state.channelMentions[channelId] =
        (state.channelMentions[channelId] ?? 0) + 1;
    },

    clearChannelUnread(state, action: PayloadAction<string>) {
      const channelId = action.payload;
      const count = state.channelUnread[channelId] ?? 0;
      const mentionCount = state.channelMentions[channelId] ?? 0;

      // Subtract from parent space
      const spaceId = channelId.split(":")[0];
      if (spaceId && state.spaceUnread[spaceId]) {
        state.spaceUnread[spaceId] = Math.max(
          0,
          state.spaceUnread[spaceId] - count,
        );
        if (state.spaceUnread[spaceId] === 0) {
          delete state.spaceUnread[spaceId];
        }
      }
      if (spaceId && state.spaceMentions[spaceId]) {
        state.spaceMentions[spaceId] = Math.max(
          0,
          state.spaceMentions[spaceId] - mentionCount,
        );
        if (state.spaceMentions[spaceId] === 0) {
          delete state.spaceMentions[spaceId];
        }
      }

      delete state.channelUnread[channelId];
      delete state.channelMentions[channelId];
    },

    clearSpaceUnread(state, action: PayloadAction<string>) {
      const spaceId = action.payload;
      delete state.spaceUnread[spaceId];
      delete state.spaceMentions[spaceId];

      // Clear all channels belonging to this space
      const prefix = `${spaceId}:`;
      for (const key of Object.keys(state.channelUnread)) {
        if (key.startsWith(prefix)) delete state.channelUnread[key];
      }
      for (const key of Object.keys(state.channelMentions)) {
        if (key.startsWith(prefix)) delete state.channelMentions[key];
      }
    },

    /**
     * The channels of a space this person can open, as its channel list shows
     * them. A count under any other id of the space (a channel deleted since,
     * one hidden from them, or an id only a sender's tag named) could never be
     * cleared, so it is dropped, and the space's totals become what is left.
     */
    settleSpaceUnread(state, action: PayloadAction<{ spaceId: string; channelIds: string[] }>) {
      const { spaceId, channelIds } = action.payload;
      const prefix = `${spaceId}:`;
      const open = new Set(channelIds.map((id) => prefix + id));
      const settle = (perChannel: Record<string, number>, perSpace: Record<string, number>) => {
        let total = 0;
        for (const key of Object.keys(perChannel)) {
          if (!key.startsWith(prefix)) continue;
          if (open.has(key)) total += perChannel[key];
          else delete perChannel[key];
        }
        if (total > 0) perSpace[spaceId] = total;
        else delete perSpace[spaceId];
      };
      settle(state.channelUnread, state.spaceUnread);
      settle(state.channelMentions, state.spaceMentions);
    },

    /**
     * The one way a notification is raised (osNotifyMiddleware turns it into
     * a system notification). Ignored when its id is already listed, folded
     * into an entry, or was dismissed. With a `groupKey`, it folds into the
     * unread entry with that key, which moves to the top.
     */
    addNotification(state, action: PayloadAction<InAppNotification>) {
      const next = action.payload;
      if (isKnownNotification(state, next.id)) return;

      if (next.groupKey) {
        // An unread event folds into the unread entry. A read one (caught up
        // on a device's first run) folds into a read entry of the same key,
        // so a backlog does not list one row per reaction.
        const i = state.notifications.findIndex((n) => n.groupKey === next.groupKey && !!n.read === !!next.read);
        if (i >= 0) {
          // One person who asks again is still one request, announced already.
          if (next.type === "friend_request") return rememberDismissed(state, [next.id]);
          const group = state.notifications[i];
          const folded = foldInto(group, next);
          // Ids that no longer fit in the entry are still known.
          const kept = new Set(folded.sourceIds);
          const evicted = (group.sourceIds ?? [group.id]).filter((id) => !kept.has(id) && id !== folded.id);
          if (evicted.length) rememberDismissed(state, evicted);
          state.notifications.splice(i, 1);
          state.notifications.push(folded);
          return;
        }
        state.notifications.push({ ...next, sourceIds: [next.id] });
      } else {
        state.notifications.push(next);
      }
      trimNotifications(state);
    },

    removeNotification(state, action: PayloadAction<string>) {
      const n = state.notifications.find((x) => x.id === action.payload);
      // Track dismissed IDs (the entry's and every event folded into it) so
      // relay re-deliveries don't re-create it.
      rememberDismissed(state, n ? [n.id, ...(n.sourceIds ?? [])] : [action.payload]);
      state.notifications = state.notifications.filter(
        (n) => n.id !== action.payload,
      );
    },

    markNotificationRead(state, action: PayloadAction<string>) {
      const n = state.notifications.find((n) => n.id === action.payload);
      if (n) n.read = true;
    },

    markNotificationToastShown(state, action: PayloadAction<string>) {
      const n = state.notifications.find((n) => n.id === action.payload);
      if (n) n.toastShown = true;
    },

    /** Mark all DM notifications from a given pubkey as read.
     *  Called when the user opens a DM conversation directly. */
    markDMNotificationsRead(state, action: PayloadAction<string>) {
      const pubkey = action.payload;
      for (const n of state.notifications) {
        if (n.type === "dm" && n.contextId === pubkey && !n.read) {
          n.read = true;
        }
      }
    },

    markAllNotificationsRead(state) {
      for (const n of state.notifications) {
        n.read = true;
      }
    },

    clearAllNotifications(state) {
      // Track all dismissed IDs before clearing (capped inside)
      for (const n of state.notifications) rememberDismissed(state, [n.id, ...(n.sourceIds ?? [])]);
      state.notifications = [];
    },

    /** Subscribe to someone's posts and releases from `at` (unix seconds) on. */
    watchPubkey(state, action: PayloadAction<{ pubkey: string; at: number }>) {
      const { pubkey, at } = action.payload;
      if (!HEX64.test(pubkey) || state.watched[pubkey]) return;
      if (Object.keys(state.watched).length >= MAX_WATCHED) return;
      recordEdit(state, pubkey, { on: true, at });
      state.watched[pubkey] = { since: at };
      state.watchedAt = nextStamp(state, at);
    },

    unwatchPubkey(state, action: PayloadAction<{ pubkey: string; at: number }>) {
      const { pubkey, at } = action.payload;
      if (!state.watched[pubkey]) return;
      recordEdit(state, pubkey, { on: false, at });
      delete state.watched[pubkey];
      state.watchedAt = nextStamp(state, at);
    },

    /** These edits are in a published record: no need to replay them. */
    watchedEditsPublished(state, action: PayloadAction<Record<string, WatchEdit>>) {
      for (const [pubkey, edit] of Object.entries(action.payload)) {
        const now = state.watchedEdits[pubkey];
        if (now && now.on === edit.on && now.at === edit.at) delete state.watchedEdits[pubkey];
      }
    },

    /** Remember release addresses as met. */
    markReleasesSeen(state, action: PayloadAction<string[]>) {
      remember(state.releasesSeen, action.payload, MAX_RELEASES_SEEN);
    },

    /** Remember posts of a space as met (most recently met last), and the
     *  start of a complete prime. */
    markSpacePostsSeen(
      state,
      action: PayloadAction<{ spaceId: string; addresses: string[]; primedAt?: number }>,
    ) {
      const { spaceId, addresses, primedAt } = action.payload;
      if (!validKey(spaceId)) return;
      const prev = state.spacePostsSeen[spaceId];
      const next: SpacePostMemory = { posts: { ...(prev?.posts ?? {}) } };
      if (prev?.primedAt) next.primedAt = prev.primedAt;
      refreshKeys(next.posts, addresses.map((a) => [a, true] as const), MAX_SPACE_POSTS_SEEN);
      if (typeof primedAt === "number" && primedAt > (next.primedAt ?? 0)) next.primedAt = primedAt;
      refreshKeys(state.spacePostsSeen, [[spaceId, next]], MAX_SPACES_REMEMBERED);
    },

    /** Follow (or stop following) the thread rooted at `rootId`. */
    setThreadFollow(state, action: PayloadAction<{ rootId: string; on: boolean; at: number }>) {
      const { rootId, on, at } = action.payload;
      if (!HEX64.test(rootId)) return;
      if (on && !isStampPresent(state.threadSubs[rootId]) && followedThreads(state.threadSubs).length >= MAX_THREAD_SUBS) {
        return;
      }
      const next = setStampPresence(state.threadSubs, rootId, on, at);
      if (next !== state.threadSubs) state.threadSubs = next;
    },

    /** Merge a copy of the shared thread record (any order, any number). */
    mergeThreadSubs(state, action: PayloadAction<FlooredStamps>) {
      const merged = mergeFlooredStamps({ map: state.threadSubs, floor: state.threadSubsFloor }, action.payload);
      if (merged.floor !== state.threadSubsFloor) state.threadSubsFloor = merged.floor;
      if (!sameStamps(merged.map, state.threadSubs)) state.threadSubs = merged.map;
    },

    /** The list from the shared record: it replaces mine only if it is newer. */
    mergeWatchedRecord(state, action: PayloadAction<{ watched: unknown; updatedAt: number }>) {
      const { watched, updatedAt } = action.payload;
      const edits = Object.entries(state.watchedEdits);
      if (edits.length === 0) {
        if (!(updatedAt > state.watchedAt)) return;
        state.watched = sanitizeWatched(watched);
        state.watchedAt = updatedAt;
        return;
      }
      // Edits not yet published sit on the list they were made on: a record
      // newer than that list is taken with them replayed on top, never
      // replaced by the local list as a whole.
      if (!(updatedAt > state.watchedBase)) return;
      const list = sanitizeWatched(watched);
      // The record already holds every edit: it is my list, as it stands.
      if (edits.every(([pubkey, edit]) => !!list[pubkey] === edit.on)) {
        state.watched = list;
        state.watchedAt = updatedAt;
        state.watchedEdits = {};
        return;
      }
      for (const [pubkey, edit] of edits) {
        if (!edit.on) delete list[pubkey];
        else if (!list[pubkey] && Object.keys(list).length < MAX_WATCHED) list[pubkey] = { since: edit.at };
      }
      state.watched = list;
      state.watchedBase = updatedAt;
      // The record's list with my edits on top is a list neither side holds:
      // stamped after both, so it goes out even when a publish of the list
      // as it was before is on its way with my earlier stamp.
      state.watchedAt = Math.max(state.watchedAt, updatedAt) + 1;
    },

    /** Activity has been taken in up to `at` (unix seconds); never moves back. */
    setActivitySeenAt(state, action: PayloadAction<number>) {
      if (action.payload > state.activitySeenAt) state.activitySeenAt = action.payload;
    },

    setSpaceMute(
      state,
      action: PayloadAction<{ spaceId: string; mute: SpaceMute }>,
    ) {
      state.spaceMutes[action.payload.spaceId] = action.payload.mute;
    },

    removeSpaceMute(state, action: PayloadAction<string>) {
      delete state.spaceMutes[action.payload];
    },

    setPreferences(state, action: PayloadAction<Partial<NotificationPreferences>>) {
      state.preferences = { ...state.preferences, ...action.payload };
    },

    updateLastRead(
      state,
      action: PayloadAction<{ contextId: string; timestamp: number }>,
    ) {
      state.lastReadTimestamps[action.payload.contextId] =
        action.payload.timestamp;
    },

    /** Mark all in-app notifications for a channel as read */
    markChannelNotificationsRead(state, action: PayloadAction<string>) {
      const channelId = action.payload;
      for (const n of state.notifications) {
        if ((n.type === "mention" || n.type === "chat" || n.type === "space_post") && n.contextId === channelId && !n.read) {
          n.read = true;
        }
      }
    },

    /** Capture old lastRead timestamp for unread divider positioning */
    setUnreadDivider(
      state,
      action: PayloadAction<{ channelId: string; timestamp: number }>,
    ) {
      state.unreadDividerTimestamps[action.payload.channelId] = action.payload.timestamp;
    },

    clearUnreadDivider(state, action: PayloadAction<string>) {
      delete state.unreadDividerTimestamps[action.payload];
    },

    setChannelNotifMode(
      state,
      action: PayloadAction<{ channelId: string; mode: ChannelNotifMode }>,
    ) {
      const { channelId, mode } = action.payload;
      if (mode === "default") {
        delete state.channelNotifSettings[channelId];
      } else {
        state.channelNotifSettings[channelId] = mode;
      }
    },

    setSpaceNotifSettings(
      state,
      action: PayloadAction<{ spaceId: string; settings: SpaceNotifSettings }>,
    ) {
      state.spaceNotifSettings[action.payload.spaceId] = action.payload.settings;
    },

    restoreNotificationState(
      state,
      action: PayloadAction<{
        spaceUnread?: Record<string, number>;
        channelUnread?: Record<string, number>;
        spaceMentions?: Record<string, number>;
        channelMentions?: Record<string, number>;
        lastReadTimestamps?: Record<string, number>;
        spaceMutes?: Record<string, SpaceMute>;
        preferences?: NotificationPreferences;
        channelNotifSettings?: Record<string, ChannelNotifMode>;
        spaceNotifSettings?: Record<string, SpaceNotifSettings>;
        notifications?: InAppNotification[];
        dismissedNotifIds?: string[];
        activitySeenAt?: number;
        watched?: Record<string, WatchEntry>;
        watchedAt?: number;
        watchedEdits?: Record<string, WatchEdit>;
        watchedBase?: number;
        threadSubs?: StampMap;
        threadSubsFloor?: number;
        releasesSeen?: Record<string, true>;
        spacePostsSeen?: Record<string, SpacePostMemory>;
      }>,
    ) {
      const p = action.payload;
      if (p.spaceUnread) state.spaceUnread = p.spaceUnread;
      if (p.channelUnread) state.channelUnread = p.channelUnread;
      if (p.spaceMentions) state.spaceMentions = p.spaceMentions;
      if (p.channelMentions) state.channelMentions = p.channelMentions;
      if (p.lastReadTimestamps)
        state.lastReadTimestamps = p.lastReadTimestamps;
      if (p.spaceMutes) state.spaceMutes = p.spaceMutes;
      // Merge over defaults so a preference added after the user's prefs were
      // persisted (e.g. musicUpdates) gets its default instead of `undefined`.
      if (p.preferences) state.preferences = { ...defaultPreferences, ...p.preferences };
      if (p.channelNotifSettings)
        state.channelNotifSettings = p.channelNotifSettings;
      if (p.spaceNotifSettings)
        state.spaceNotifSettings = p.spaceNotifSettings;
      if (p.notifications) state.notifications = p.notifications;
      if (p.dismissedNotifIds) state.dismissedNotifIds = p.dismissedNotifIds;
      if (typeof p.activitySeenAt === "number" && p.activitySeenAt > 0) {
        state.activitySeenAt = p.activitySeenAt;
      }
      if (typeof p.watchedAt === "number" && p.watchedAt > state.watchedAt) {
        state.watched = sanitizeWatched(p.watched);
        state.watchedAt = p.watchedAt;
      }
      if (p.watchedEdits && typeof p.watchedEdits === "object" && Object.keys(state.watchedEdits).length === 0) {
        for (const [pubkey, edit] of Object.entries(p.watchedEdits)) {
          if (HEX64.test(pubkey) && typeof edit?.on === "boolean" && typeof edit.at === "number") {
            recordEdit(state, pubkey, { on: edit.on, at: edit.at });
          }
        }
        if (typeof p.watchedBase === "number") state.watchedBase = p.watchedBase;
      }
      state.releasesSeen = restoredMemory(p.releasesSeen, state.releasesSeen, MAX_RELEASES_SEEN) ?? state.releasesSeen;
      state.spacePostsSeen = restoredSpaceMemory(p.spacePostsSeen, state.spacePostsSeen) ?? state.spacePostsSeen;
      if (p.threadSubs) {
        const floor = typeof p.threadSubsFloor === "number" && p.threadSubsFloor > 0 ? p.threadSubsFloor : 0;
        const merged = mergeFlooredStamps(
          { map: state.threadSubs, floor: state.threadSubsFloor },
          { map: parseStampMap(p.threadSubs, (k) => HEX64.test(k)), floor },
        );
        state.threadSubs = merged.map;
        state.threadSubsFloor = merged.floor;
      }
    },
  },
  extraReducers: (builder) => {
    builder.addCase(pruneExpiredDMs, (state, { payload: { now } }) => {
      const stays = (n: InAppNotification) => (n.expiresAt ?? Infinity) > now;
      if (!state.notifications.every(stays)) state.notifications = state.notifications.filter(stays);
    });
    // The entry of a message leads to where the message is.
    builder.addCase(moveDMs, (state, { payload: { to, messages } }) => {
      const ids = new Set(messages.map((m) => `dm-${m.rumorId}`));
      for (const n of state.notifications) if (ids.has(n.id)) n.contextId = to;
    });
  },
});

export const {
  incrementUnread,
  incrementMention,
  clearChannelUnread,
  clearSpaceUnread,
  settleSpaceUnread,
  addNotification,
  removeNotification,
  markNotificationRead,
  markNotificationToastShown,
  markDMNotificationsRead,
  markChannelNotificationsRead,
  markAllNotificationsRead,
  clearAllNotifications,
  setActivitySeenAt,
  watchPubkey,
  unwatchPubkey,
  mergeWatchedRecord,
  watchedEditsPublished,
  setThreadFollow,
  mergeThreadSubs,
  markReleasesSeen,
  markSpacePostsSeen,
  setSpaceMute,
  removeSpaceMute,
  setPreferences,
  updateLastRead,
  setUnreadDivider,
  clearUnreadDivider,
  setChannelNotifMode,
  setSpaceNotifSettings,
  restoreNotificationState,
} = notificationSlice.actions;
