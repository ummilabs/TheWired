import { db } from "../db/connection.js";
import { notificationQueue, notificationPreferences } from "../db/schema/notifications.js";
import { eq } from "drizzle-orm";
import { randomUUID } from "crypto";
import { getRedis } from "../lib/redis.js";
import { pushService } from "./pushService.js";
import type { NotificationType } from "../lib/notifications/planNotifications.js";
import { DISPATCH_KICK_MS, DM_DISPATCH_KICK_MS, requestDispatchSoon } from "../workers/notificationDispatcher.js";

export interface EnqueueParams {
  pubkey: string;
  type: NotificationType | string;
  title: string;
  body: string;
  /** Deep link the tap opens. */
  url?: string;
  /** Rows sharing (pubkey, collapseKey) send as one push. */
  collapseKey?: string;
  data?: Record<string, unknown>;
}

/** A release is addressable: an edit republishes the same kind:pubkey:d.
 *  One push per watcher per address per day, so a tag fix never re-buzzes. */
export const RELEASE_DEDUPE_SEC = 86_400;
/** The wraps REQ looks back 2 days on every (re)connect (relayConnectionManager
 *  WRAP_LOOKBACK_SEC), so each wrap replays; one push per wrap id, ever. Must
 *  outlive the lookback. (Self-wraps never reach the queue: the relay flags
 *  them and the emitter skips them.) */
export const WRAP_SEEN_SEC = 3 * 86_400;

/** One push per recipient per event, for every type that names its event.
 *  The ingester resubscribes from its cursor on every reconnect and restart,
 *  and the relay answers with the newest events it already sent — so the
 *  last mention, reply or like before a restart was pushed a second time.
 *  (Wraps had their own marker; releases dedupe by address.) Outlives any
 *  replay window. */
export const EVENT_SEEN_SEC = 3 * 86_400;

/** A person can react to one note with several emoji (clients allow it, as
 *  chat does): the first reaction pushes, more from the same person on the
 *  same note inside this window stay in the activity feed. A repost says
 *  something else (and has its own switch), so it is not held back. */
export const REACTION_DEDUPE_SEC = 600;

type Prefs = typeof notificationPreferences.$inferSelect;

/** Pure: does this user's preference row let this notification through?
 *  Missing row = everything on, except reposts: those are off until a client
 *  that knows the switch turns them on (null = none ever sent it). Exported for tests. */
export function preferencesAllow(
  p: Prefs | undefined,
  type: string,
  data: Record<string, unknown> | undefined,
  nowMs = Date.now(),
): boolean {
  const repost = type === "reaction" && data?.repost === true;
  if (!p) return !repost;
  if (!p.enabled) return false;
  if (p.dndUntil != null && p.dndUntil > nowMs) return false;

  switch (type) {
    case "mention":
      if (!p.mentions) return false;
      break;
    case "reply":
      if (!p.replies) return false;
      break;
    case "reaction":
      if (!(repost ? p.reposts : p.reactions)) return false;
      break;
    case "zap":
      if (!p.zaps) return false;
      break;
    case "dm":
      if (!p.dms) return false;
      break;
    case "follow":
      if (!p.newFollowers) return false;
      break;
    case "friend_request":
      if (!p.friendRequests) return false;
      break;
    case "post":
    case "release":
      if (!p.releases) return false;
      break;
    case "chat":
      // Every space-chat push is a mention — by name, a reply, or an
      // `@everyone` — so it answers to the "mentions" switch, which both
      // clients describe as "when someone tags you in a space". This used to
      // read `chatMessages`, which both clients use for something else
      // (plain traffic lighting an unread badge): turning mentions off did
      // not stop these pushes, and turning the badge switch off did.
      if (!p.mentions) return false;
      break;
    case "music_update":
      if (!p.musicUpdates) return false;
      break;
    case "space_report":
      if (!p.spaceReports) return false;
      break;
    default:
      break;
  }

  const spaceId = typeof data?.spaceId === "string" ? data.spaceId : undefined;
  // An `@everyone` ping: off for the account, or off for this one space.
  if (data?.everyone === true) {
    if (p.everyone === false) return false;
    if (spaceId && (p.everyoneMutedSpaces ?? []).includes(spaceId)) return false;
  }
  if (spaceId) {
    // A mute with an end time (unix seconds; null = until unmuted) expires
    // HERE. A client can only tell us a mute ended while it is running, and
    // a "mute for an hour" that outlived the app session used to block the
    // space's pushes until some other setting was edited. When the map
    // names the space it is the whole answer — an expired entry is not
    // muted even if the list below still carries it.
    const until = (p.spaceMuteUntil ?? {})[spaceId];
    if (until !== undefined) {
      if (until === null || until * 1000 > nowMs) return false;
    } else if ((p.mutedSpaces ?? []).includes(spaceId)) {
      return false; // a mute with no end time on record (the desktop's list)
    }
    const mode = (p.spaceModes ?? {})[spaceId];
    if (mode === "nothing") return false;
    // "mentions" (the default) and "all" both let a mention through; v1 only
    // produces mention-level chat intents, so "all" adds nothing yet.
  }
  return true;
}

/**
 * Enqueue a push notification for a user, gated by their server-side
 * preferences. Resolves true when a row was written. Every row asks the
 * dispatcher for a pass instead of waiting for the next 30 s tick: a dm (and
 * a test push) almost at once, anything else a couple of seconds later so a
 * burst of likes or replies folds into one push. A dm also records its
 * decision for GET /push/devices.
 */
export async function enqueueNotification(params: EnqueueParams): Promise<boolean> {
  const { pubkey, type, title, body, url, collapseKey, data } = params;
  const isDm = type === "dm";
  /** "Already pushed" markers this call set. A row that then fails to be
   *  written gives them back, or the relay's replay of the event would find
   *  them and the push would be lost for good. */
  const claimed: string[] = [];
  const claim = async (key: string, ttlSec: number): Promise<boolean> => {
    if ((await getRedis().set(key, "1", "EX", ttlSec, "NX")) !== "OK") return false;
    claimed.push(key);
    return true;
  };
  try {
    const rows = await db
      .select()
      .from(notificationPreferences)
      .where(eq(notificationPreferences.pubkey, pubkey))
      .limit(1);
    if (!preferencesAllow(rows[0], type, data)) {
      if (isDm) await pushService.recordDmOutcome(pubkey, "prefs");
      return false;
    }

    // Nobody to tell: no phone and no browser registered. Most people an
    // event tags never installed anything, and a row for each of them would
    // only be read back and retired by the dispatcher — after asking it for
    // a pass. (A dm says so in its own words just below.)
    if (!isDm && !(await pushService.hasTargets(pubkey))) return false;

    if (isDm) {
      // Content-free pushes are only worth sending to a phone; desktop has
      // the relay open. Checked before the wrap marker so a wrap first seen
      // while the user has no device can still push after they register one.
      const devices = await pushService.devicesFor(pubkey);
      if (devices.length === 0) {
        await pushService.recordDmOutcome(pubkey, "no-devices");
        return false;
      }
      // The wraps REQ replays up to 2 days of wraps on every reconnect: a
      // wrap id pushes at most once, ever.
      const wrapId = typeof data?.eventId === "string" ? data.eventId : undefined;
      if (wrapId) {
        if (!(await claim(`notif:wrap:${wrapId}`, WRAP_SEEN_SEC))) {
          await pushService.recordDmOutcome(pubkey, "seen");
          return false;
        }
      }
      // No per-recipient window here: a burst is shaped by the dispatcher's
      // send gate (DM_SEND_GATE_SEC), which defers and folds rows instead of
      // dropping them — a drop could swallow the real message that follows
      // a receipt wrap.
    }

    // The same event, replayed (an ingester reconnect): already pushed.
    if (!isDm && typeof data?.eventId === "string" && data.eventId) {
      if (!(await claim(`notif:evt:${pubkey}:${type}:${data.eventId}`, EVENT_SEEN_SEC))) return false;
    }

    if (
      type === "reaction" &&
      data?.repost !== true &&
      typeof data?.actor === "string" &&
      typeof data?.targetEventId === "string"
    ) {
      if (!(await claim(`notif:reaction:${pubkey}:${data.actor}:${data.targetEventId}`, REACTION_DEDUPE_SEC))) return false;
    }

    // Releases AND saved-version updates are addressable: a tag fix republishes
    // the same address minutes later, so one push per fan per address per day.
    if ((type === "release" || type === "music_update") && typeof data?.address === "string") {
      if (!(await claim(`notif:${type}:${pubkey}:${data.address}`, RELEASE_DEDUPE_SEC))) return false;
    }

    await db.insert(notificationQueue).values({
      id: randomUUID(),
      pubkey,
      type,
      title,
      body,
      url: url ?? null,
      collapseKey: collapseKey ?? null,
      data: data ? JSON.stringify(data) : null,
    });
    claimed.length = 0; // written: the markers stay, whatever fails below
    if (isDm) await pushService.recordDmOutcome(pubkey, "queued");
    requestDispatchSoon(isDm || type === "test" ? DM_DISPATCH_KICK_MS : DISPATCH_KICK_MS);
    return true;
  } catch (err) {
    console.error("[notificationEnqueue] Failed to enqueue:", err);
    if (claimed.length > 0) await getRedis().del(...claimed).catch(() => {});
    return false;
  }
}
