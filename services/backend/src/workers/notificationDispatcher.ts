import { db } from "../db/connection.js";
import {
  notificationQueue,
  pushSubscriptions,
  pushDevices,
} from "../db/schema/notifications.js";
import { eq, and, asc, desc, lt, lte, gt, or, isNull, isNotNull, sql, inArray, notInArray } from "drizzle-orm";
import { config } from "../config.js";
import * as webPush from "web-push";
import { isAllowedPushEndpoint } from "../services/pushService.js";
import { runWithWorkerLock, startLockedInterval } from "../lib/workerLock.js";
import { getRedis } from "../lib/redis.js";
import { pushService } from "../services/pushService.js";
import {
  notificationPushesSent,
  notificationRows,
  notificationSendFailures,
} from "../lib/metrics/index.js";
import {
  createExpoSender,
  SEND_TIMEOUT_MS,
  isSendTimeout,
  DEVICE_NOT_REGISTERED,
  type ExpoChannel,
  type ExpoPushMessage,
  type ExpoReceipt,
  type ExpoSender,
} from "../services/expoPushSender.js";

/** A stale "new message" is worse than none — rows older than this are
 *  dropped unsent. Comfortably above the 30 s poll and any transient retry. */
export const QUEUE_TTL_MS = 15 * 60 * 1000;
/** Tries per row, the first included. With the waits below the last one comes
 *  well inside QUEUE_TTL_MS. A push whose request timed out may have arrived:
 *  it is tried once more and no further. */
export const MAX_ATTEMPTS = 5;
/** The wait after a failed try: 30 s, then 1, 2 and 4 minutes. */
export const RETRY_BASE_MS = 30 * 1000;
/** A dm starts sooner and spreads faster (3 s, 12 s, 48 s, 3 min): a call
 *  invite is one, and it is over after two minutes. */
export const DM_RETRY_BASE_MS = 3 * 1000;
export function retryDelayMs(failedTries: number, type?: string): number {
  const n = Math.max(0, failedTries - 1);
  return type === "dm" ? DM_RETRY_BASE_MS * 4 ** n : RETRY_BASE_MS * 2 ** n;
}
export const BATCH_LIMIT = 200;
export const PUSH_TTL_SEC = 3600;
/** Ticket ids wait this long before receipts are asked for (Expo guidance). */
export const RECEIPT_DELAY_MS = 15 * 60 * 1000;
export const TICKETS_KEY = "notif:expo:tickets";
export const HOUSEKEEPING_KEY = "notif:housekeeping";
const QUEUE_RETENTION_DAYS = 7;
const DEVICE_RETENTION_DAYS = 90;

/** One ok ticket waiting for its receipt. `pubkey` (the device owner) is
 *  absent on entries queued by older builds. */
interface TicketEntry {
  id: string;
  token: string;
  pubkey?: string;
  /** unix ms the push was sent */
  at: number;
}

/** At most one dm push per recipient per this window. Rows that arrive
 *  inside it stay unsent and fold into the next push (one push naming every
 *  wrap) — they are deferred, never dropped. Short on purpose: the server
 *  cannot tell a receipt wrap from a message, so a receipt shuts the gate
 *  for the reply typed right after it, and every second here is a second
 *  that reply arrives late. */
export const DM_SEND_GATE_SEC = 2;
/** …but a recipient who is being sprayed gets the wider gate back. Once
 *  DM_BURST_PUSHES dm pushes have gone to one recipient with no
 *  DM_BURST_WINDOW_SEC of quiet between them, the gate is this (the value
 *  it had before the short gate): a sender that still stamps its room key
 *  or call-control wraps past the 60-s signal line fans one to every
 *  participant on each join, leave and reconnect, and those must not reach
 *  a phone any faster than they used to. */
export const DM_SEND_GATE_BUSY_SEC = 5;
export const DM_BURST_PUSHES = 4;
export const DM_BURST_WINDOW_SEC = 30;
const dmSentKey = (pubkey: string) => `notif:dmsent:${pubkey}`;
const dmBurstKey = (pubkey: string) => `notif:dmburst:${pubkey}`;

/** Every other collapse group (activity, a space, releases, reports) sends
 *  at most one push per recipient per this window. The first row goes out
 *  DISPATCH_KICK_MS after it is queued; rows that arrive inside the window
 *  wait and fold into the next push ("4 new reactions"). This is the cadence
 *  the 30-s tick used to impose — without it the per-row kick would turn a
 *  note that collects likes over a minute into one push per like. */
export const GROUP_SEND_GATE_SEC = 30;
const groupSentKey = (pubkey: string, collapseKey: string) => `notif:groupsent:${pubkey}:${collapseKey}`;

/** Targets (web-push endpoint or Expo token) that already took a queued
 *  row. A retry goes only to the targets that missed it, so a device that
 *  got the push is never pushed the same thing twice, and a target that
 *  failed (one device's ticket error, or the whole Expo request) still gets
 *  its retry. */
const pushedToKey = (rowId: string) => `notif:pushed:${rowId}`;

/** A dm wrap closer than this to its `expiration` is not pushed: by the time
 *  the phone wakes and fetches it, the relay will have swept it, and the
 *  extension would show the loud, empty server copy. Also the margin taken
 *  off the push's own TTL. */
export const DM_DELIVERY_MARGIN_SEC = 10;
/** A dm enqueue asks for a pass this soon instead of waiting for the tick.
 *  Long enough for wraps published together (a message to several devices'
 *  relays, a receipt beside it) to land in one pass, short enough not to be
 *  felt: this is latency added to every message. */
export const DM_DISPATCH_KICK_MS = 250;
/** Every other enqueue (reply, mention, reaction, zap, space mention,
 *  release, report) asks for a pass this soon. Before, only a dm kicked and
 *  these waited for the 30 s tick. The couple of seconds lets a burst of
 *  likes fold into one push (rows collapse within a pass). */
export const DISPATCH_KICK_MS = 2000;
/** The capability an Android build registers when it runs the background dm
 *  task (schema DEVICE_CAPS): its dm pushes go data-only. */
export const CAP_DM_HEADLESS = "dm-headless";
/** The wrap ids a dm push names for the iOS extension to fetch. */
export const DM_PUSH_MAX_EVENT_IDS = 10;
/** Push types whose events land in the mobile client's activity list (a
 *  reaction on a space message included, which a space push can fold). A
 *  push of these names the events it folds: the client fetches them by id
 *  (the live subscription is windowed by the event's own date and misses one
 *  that reached the relay late) and, when the push is tapped, marks exactly
 *  those rows read — the url alone names only the newest row's target. */
const NAMED_EVENT_TYPES = new Set(["reply", "mention", "reaction", "zap", "post", "music_update", "chat"]);
/** The most event ids a non-dm push names. */
export const PUSH_MAX_EVENT_IDS = 10;
const HEX_EVENT_ID = /^[0-9a-f]{64}$/;
const DISPATCH_INTERVAL_MS = 30 * 1000;
const DISPATCHER_LOCK = "notificationDispatcher";
/** Run a gated group's re-request a beat after the gate's own expiry. */
const GATE_SLACK_MS = 50;
/** A kick that found another pass holding the lock retries this often, a
 *  few times: that pass may have read the queue before the kicking row. */
const KICK_LOCK_RETRY_MS = 1000;
const KICK_LOCK_RETRIES = 5;
/** A pass that failed (the database or Redis) is run again after this long:
 *  what it had not got to is not left to the 30 s tick. */
const FAILED_PASS_WAIT_MS = 5000;

type KickScheduler = (delayMs: number) => void;
let kickScheduler: KickScheduler | null = null;

/**
 * Ask this process's dispatcher for a pass in ~`delayMs` instead of waiting
 * for the 30 s tick. Requests coalesce onto one timer and never postpone an
 * earlier one; the pass runs under the tick's lock. A no-op when no
 * dispatcher runs in this process (tests, scripts) — the tick still drains
 * the queue.
 */
export function requestDispatchSoon(delayMs: number = DM_DISPATCH_KICK_MS): void {
  kickScheduler?.(delayMs);
}

let vapidConfigured = false;

function ensureVapidConfig() {
  if (vapidConfigured) return true;
  if (!config.vapidPublicKey || !config.vapidPrivateKey) return false;
  webPush.setVapidDetails(config.vapidSubject, config.vapidPublicKey, config.vapidPrivateKey);
  vapidConfigured = true;
  return true;
}

type QueueRow = typeof notificationQueue.$inferSelect;

export function channelFor(type: string): ExpoChannel {
  switch (type) {
    case "dm":
      return "dms";
    case "chat":
    case "space_report":
      return "spaces";
    case "post":
    case "release":
    case "music_update":
      return "releases";
    case "reply":
    case "mention":
    case "reaction":
    case "zap":
      return "activity";
    default:
      return "default";
  }
}

/** Pure: fold a collapse group into one title/body. Exported for tests.
 *
 *  The newest row is shown whole — who did what, and its preview — and the
 *  rows folded behind it are counted on a line of their own ("+2 more"),
 *  the way a dm push counts the messages behind the newest. This used to
 *  keep the newest row's title and replace its body with a count ("3 new
 *  reactions", "4 new notifications"), which named one person and then
 *  described nothing. */
export function collapseGroup(rows: QueueRow[]): { title: string; body: string; url: string | null; type: string } {
  const newest = rows[rows.length - 1];
  if (rows.length === 1 || newest.type === "dm") {
    return { title: newest.title, body: newest.body, url: newest.url, type: newest.type };
  }
  const more = `+${rows.length - 1} more`;
  return {
    title: newest.title,
    body: newest.body ? `${newest.body}\n${more}` : more,
    url: newest.url,
    type: newest.type,
  };
}

function parseData(row: QueueRow): Record<string, unknown> | undefined {
  if (!row.data) return undefined;
  try {
    return JSON.parse(row.data) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export interface DispatchDeps {
  sender: ExpoSender;
  now?: () => number;
}

interface DispatchStats {
  sent: number;
  expired: number;
  pruned: number;
  /** Rows left unsent behind a recipient's send window. */
  deferred: number;
}

/** Up to DM_PUSH_MAX_EVENT_IDS distinct wrap ids of a dm group, newest
 *  first (rows arrive oldest first). */
function dmEventIds(rows: QueueRow[]): string[] {
  const ids: string[] = [];
  for (let i = rows.length - 1; i >= 0 && ids.length < DM_PUSH_MAX_EVENT_IDS; i--) {
    const id = parseData(rows[i])?.eventId;
    if (typeof id === "string" && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Up to PUSH_MAX_EVENT_IDS distinct event ids a non-dm group folds,
 *  newest first. Ids only: the planner's other data (who acted, which
 *  space) stays on the server — the title already names the person, and a
 *  space id is not something a push service needs to see. */
export function groupEventIds(rows: QueueRow[]): string[] {
  const ids: string[] = [];
  for (let i = rows.length - 1; i >= 0 && ids.length < PUSH_MAX_EVENT_IDS; i--) {
    if (!NAMED_EVENT_TYPES.has(rows[i].type)) continue;
    const id = parseData(rows[i])?.eventId;
    if (typeof id === "string" && HEX_EVENT_ID.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Unread rows per Expo device of one account, in one query. Unread = still
 *  pending, or actually delivered (sent_at set), since the app on that device
 *  last reported in; rows retired undelivered (expired, nobody to tell) must
 *  not inflate a badge. dm rows are counted apart: the server cannot tell a
 *  message from a receipt, so that number is only a fallback (see
 *  `badgeRows` where the message is built). */
async function unreadPerDevice(pubkey: string): Promise<Map<string, { dm: number; other: number }>> {
  const rows = await db
    .select({
      token: pushDevices.token,
      dm: sql<number>`count(*) filter (where ${notificationQueue.type} = 'dm')::int`,
      other: sql<number>`count(*) filter (where ${notificationQueue.type} <> 'dm')::int`,
    })
    .from(pushDevices)
    .leftJoin(
      notificationQueue,
      and(
        eq(notificationQueue.pubkey, pushDevices.pubkey),
        gt(notificationQueue.createdAt, sql`COALESCE(${pushDevices.badgeAt}, ${pushDevices.lastSeenAt})`),
        or(eq(notificationQueue.sent, false), isNotNull(notificationQueue.sentAt)),
      ),
    )
    .where(and(eq(pushDevices.pubkey, pubkey), eq(pushDevices.provider, "expo")))
    .groupBy(pushDevices.token);
  return new Map(rows.map((r) => [r.token, { dm: Number(r.dm) || 0, other: Number(r.other) || 0 }]));
}

/** A Redis write that must not decide what happens to a push, least of all one
 *  that has already gone out. A full Redis refuses writes and still answers reads: if one of
 *  these stopped the pass, the row would stay unsent and be pushed again by
 *  every pass after it. Resolves false when the write failed. */
async function noted(what: string, write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (err) {
    console.error(`[notifications] could not record ${what}:`, (err as Error).message);
    return false;
  }
}

/** Ask for a pass when the next waiting row falls due, instead of leaving it
 *  to the 30 s tick. Asked at the end of every pass, so an earlier kick never
 *  loses a later one, and a row that fell due while the pass was still sending
 *  to other people counts too.
 *
 *  `seen`: the rows this pass read. One it did not read and that has no time
 *  to wait for was queued meanwhile, and its own kick may have given up on the
 *  lock this pass held: it is due as soon as that kick was. A row the pass did
 *  read never counts here, so no row can keep passes going by staying unsent. */
async function wakeForNextDue(nowMs: number, seen: string[]): Promise<void> {
  if (!kickScheduler) return;
  const [fresh] = await db
    .select({ type: notificationQueue.type, createdAt: notificationQueue.createdAt })
    .from(notificationQueue)
    .where(
      and(
        eq(notificationQueue.sent, false),
        isNull(notificationQueue.nextAttemptAt),
        ...(seen.length > 0 ? [notInArray(notificationQueue.id, seen)] : []),
      ),
    )
    .orderBy(sql`(${notificationQueue.type} = 'dm') DESC`, asc(notificationQueue.createdAt))
    .limit(1);
  if (fresh) {
    const kick = fresh.type === "dm" ? DM_DISPATCH_KICK_MS : DISPATCH_KICK_MS;
    const left = (fresh.createdAt?.getTime() ?? 0) + kick - nowMs;
    requestDispatchSoon(Math.min(kick, Math.max(0, left)));
  }
  const [next] = await db
    .select({ at: notificationQueue.nextAttemptAt })
    .from(notificationQueue)
    .where(and(eq(notificationQueue.sent, false), isNotNull(notificationQueue.nextAttemptAt)))
    .orderBy(asc(notificationQueue.nextAttemptAt))
    .limit(1);
  if (next?.at) requestDispatchSoon(Math.max(0, next.at.getTime() - nowMs) + GATE_SLACK_MS);
}

/** One dispatcher pass. Exported so tests drive it with a fake sender. */
export async function dispatchOnce(deps: DispatchDeps): Promise<DispatchStats> {
  const now = deps.now ?? Date.now;
  try {
    const seen: string[] = [];
    const stats = await runPass(deps, seen);
    await wakeForNextDue(now(), seen);
    return stats;
  } catch (err) {
    requestDispatchSoon(FAILED_PASS_WAIT_MS);
    throw err;
  }
}

/** `seen` is filled with the ids of the rows the pass read. */
async function runPass(deps: DispatchDeps, seen: string[]): Promise<DispatchStats> {
  const now = deps.now ?? Date.now;
  const redis = getRedis();
  const stats: DispatchStats = { sent: 0, expired: 0, pruned: 0, deferred: 0 };

  // Rows that may go now: one waiting for its retry or for a send window has a
  // next_attempt_at in the future and takes no place in the batch. DMs first
  // (a call invite is one, and it has two minutes).
  const pending = await db
    .select()
    .from(notificationQueue)
    .where(
      and(
        eq(notificationQueue.sent, false),
        or(isNull(notificationQueue.nextAttemptAt), lte(notificationQueue.nextAttemptAt, new Date(now()))),
      ),
    )
    .orderBy(sql`(${notificationQueue.type} = 'dm') DESC`, notificationQueue.createdAt)
    .limit(BATCH_LIMIT);
  if (pending.length === 0) return stats;
  seen.push(...pending.map((r) => r.id));

  /** `delivered: false` retires a row nothing was sent for (expired,
   *  suppressed, nobody to tell): sent = true so it is never retried, but
   *  sent_at stays NULL so the badge doesn't count it. */
  const markSent = async (ids: string[], delivered: boolean) => {
    if (ids.length === 0) return;
    await db
      .update(notificationQueue)
      .set({ sent: true, sentAt: delivered ? new Date(now()) : null })
      .where(inArray(notificationQueue.id, ids));
  };

  /** Give up on rows (too old, or out of tries). One that some target took
   *  was delivered, so it goes on counting in the badge. */
  const retire = async (rows: QueueRow[]) => {
    if (rows.length === 0) return;
    const taken = await Promise.all(rows.map((r) => redis.exists(pushedToKey(r.id))));
    await markSent(rows.filter((_, i) => taken[i] > 0).map((r) => r.id), true);
    await markSent(rows.filter((_, i) => taken[i] === 0).map((r) => r.id), false);
    stats.expired += rows.length;
  };

  /** Leave rows unsent behind a send window, until it lapses. */
  const hold = async (rows: QueueRow[], ms: number) => {
    if (rows.length === 0) return;
    await db
      .update(notificationQueue)
      .set({ nextAttemptAt: new Date(now() + ms) })
      .where(inArray(notificationQueue.id, rows.map((r) => r.id)));
    stats.deferred += rows.length;
  };

  // 1. Expire stale / exhausted rows unsent.
  const cutoff = now() - QUEUE_TTL_MS;
  const expired = pending.filter(
    (r) => (r.createdAt?.getTime() ?? 0) < cutoff || r.attempts >= MAX_ATTEMPTS,
  );
  await retire(expired);
  const live = pending.filter((r) => !expired.includes(r));

  // 2. Group by (pubkey, collapse key).
  const groupKey = (row: QueueRow) => `${row.pubkey}|${row.collapseKey ?? row.id}`;
  const groups = new Map<string, QueueRow[]>();
  for (const row of live) {
    const key = groupKey(row);
    const g = groups.get(key);
    if (g) g.push(row);
    else groups.set(key, [row]);
  }

  // 2'. A push that goes out takes along what is still waiting for a retry in
  //     its group. Otherwise, after an outage, each of ten likes would come
  //     back on its own schedule as a push of its own, older ones after newer
  //     ones. Being taken along costs a row no try: if this fails too, it
  //     keeps its own time (unless the request times out, see 5).
  const early = new Set<string>();
  const waiting =
    live.length === 0
      ? []
      : await db
          .select()
          .from(notificationQueue)
          .where(
            and(
              inArray(notificationQueue.pubkey, [...new Set(live.map((r) => r.pubkey))]),
              eq(notificationQueue.sent, false),
              gt(notificationQueue.attempts, 0),
              gt(notificationQueue.nextAttemptAt, new Date(now())),
            ),
          )
          .orderBy(desc(notificationQueue.createdAt))
          .limit(BATCH_LIMIT);
  for (const row of waiting) {
    const g = groups.get(groupKey(row));
    if (!g || live.some((r) => r.id === row.id)) continue;
    early.add(row.id);
    g.push(row);
  }
  // Oldest first: a fold shows its last row.
  for (const g of groups.values()) g.sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));

  const webPushReady = ensureVapidConfig();

  for (const rows of groups.values()) {
    const pubkey = rows[0].pubkey;

    // 3. A dm row whose wrap has expired, or will within the delivery
    //    margin (data.expiresAt, the wrap's own `expiration`), is retired
    //    unsent: the phone's extension could no longer fetch it and would
    //    show the loud, empty server copy. (The relay sweeps expired wraps
    //    too.) Self-wrap suppression used to live here; the relay now flags
    //    those at ingest — contract §7.3.
    const stale = rows.filter((r) => {
      const at = parseData(r)?.expiresAt;
      return typeof at === "number" && at - now() < DM_DELIVERY_MARGIN_SEC * 1000;
    });
    await retire(stale);
    let group = rows.filter((r) => !stale.includes(r));
    if (group.length === 0) continue;

    // 4. Targets: the ones this server can send to.
    const [subs, devices] = await Promise.all([
      webPushReady
        ? db.select().from(pushSubscriptions).where(eq(pushSubscriptions.pubkey, pubkey))
        : Promise.resolve([]),
      db
        .select()
        .from(pushDevices)
        .where(and(eq(pushDevices.pubkey, pubkey), eq(pushDevices.provider, "expo"))),
    ]);
    if (subs.length === 0 && devices.length === 0) {
      await markSent(group.map((r) => r.id), false); // nobody to tell — never retry
      continue;
    }

    // 4'. Send windows. Rows never tried before wait for an open one and fold
    //     into one push when it lapses. A retry is not held (it goes only to
    //     the targets that missed it) and does not shut the dm gate, and it
    //     does not carry new rows through with it: one browser that keeps
    //     failing must neither turn a window off for the phone that works nor
    //     keep it shut.
    const holdFresh = async (ms: number) => {
      await hold(group.filter((r) => r.attempts === 0), ms);
      group = group.filter((r) => r.attempts > 0);
    };
    const isDmGroup = group[0].collapseKey === `dm:${pubkey}`;
    // DMs: one push per recipient per DM_SEND_GATE_SEC.
    if (isDmGroup && group.some((r) => r.attempts === 0)) {
      const recent = Number(await redis.get(dmBurstKey(pubkey))) || 0;
      const gateSec = recent >= DM_BURST_PUSHES ? DM_SEND_GATE_BUSY_SEC : DM_SEND_GATE_SEC;
      // A gate that cannot be written is open: better a push without one than
      // no dm to anybody until Redis has room again.
      let shut = false;
      await noted("a dm send window", async () => {
        shut = (await redis.set(dmSentKey(pubkey), "1", "EX", gateSec, "NX")) !== "OK";
      });
      if (shut) {
        const left = await redis.pttl(dmSentKey(pubkey));
        await holdFresh(left > 0 ? left : gateSec * 1000);
      } else {
        // Sliding: the count only clears after DM_BURST_WINDOW_SEC without a
        // dm push to this recipient.
        await noted("a dm push", () =>
          redis.multi().incr(dmBurstKey(pubkey)).expire(dmBurstKey(pubkey), DM_BURST_WINDOW_SEC).exec(),
        );
      }
    }
    // Every other collapse group: one push per GROUP_SEND_GATE_SEC.
    const windowKey =
      !isDmGroup && group[0].collapseKey && group[0].type !== "test"
        ? groupSentKey(pubkey, group[0].collapseKey)
        : null;
    if (windowKey) {
      const left = await redis.pttl(windowKey);
      if (left > 0) await holdFresh(left);
    }
    // Nothing left that is due: the rest keeps waiting for its own time.
    if (group.every((r) => early.has(r.id))) continue;

    // Success is recorded per row and target: each target is sent the rows it
    // has not taken yet, and a row is done once no target is left without it.
    const takenBy = new Map<string, Set<string>>();
    await Promise.all(
      group.map(async (r) => void takenBy.set(r.id, new Set(await redis.smembers(pushedToKey(r.id))))),
    );
    const missedBy = (target: string) => group.filter((r) => !takenBy.get(r.id)!.has(target));
    const took: Array<{ target: string; rows: QueueRow[] }> = [];
    /** Rows a target failed to take this pass. */
    const failed = new Set<string>();
    /** …and of those, the ones whose request timed out: it may have arrived. */
    const unsure = new Set<string>();
    const fail = (missed: QueueRow[], err?: unknown) => {
      for (const r of missed) {
        failed.add(r.id);
        if (isSendTimeout(err)) unsure.add(r.id);
      }
    };
    /** A target reported an error this pass (recorded per account): keep it. */
    let deviceError = false;

    // Rows whose wraps all expire are pushed with a lifetime that ends with
    // them (less the delivery margin): APNs/FCM and the browser's push
    // service hold an undeliverable push no longer than the wrap exists.
    const wrapTtlSec = (missed: QueueRow[]): number | undefined => {
      const expiries = missed.map((r) => parseData(r)?.expiresAt);
      return expiries.every((at): at is number => typeof at === "number")
        ? Math.max(0, Math.floor((Math.max(...expiries) - now()) / 1000) - DM_DELIVERY_MARGIN_SEC)
        : undefined;
    };

    // 4a. Web push (desktop).
    for (const sub of subs) {
      const missed = missedBy(sub.endpoint);
      if (missed.length === 0) continue;
      // Rows written before the endpoint guard existed (or by a client that
      // slipped past it) get the same check here, where the POST is made.
      if (!isAllowedPushEndpoint(sub.endpoint).ok) {
        await db
          .delete(pushSubscriptions)
          .where(and(eq(pushSubscriptions.pubkey, sub.pubkey), eq(pushSubscriptions.endpoint, sub.endpoint)));
        continue;
      }
      const folded = collapseGroup(missed);
      const payload = JSON.stringify({
        title: folded.title,
        body: folded.body,
        data: { ...(parseData(missed[missed.length - 1]) ?? {}), url: folded.url ?? undefined },
        type: folded.type,
      });
      try {
        const target = { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } };
        const ttl = wrapTtlSec(missed);
        await webPush.sendNotification(target, payload, {
          timeout: SEND_TIMEOUT_MS,
          ...(ttl !== undefined ? { TTL: ttl } : {}),
        });
        took.push({ target: sub.endpoint, rows: missed });
        notificationPushesSent.inc({ channel: "webpush" });
      } catch (err: any) {
        if (err?.statusCode === 410 || err?.statusCode === 404) {
          notificationSendFailures.inc({ channel: "webpush", reason: "subscription_gone" });
          await db
            .delete(pushSubscriptions)
            .where(and(eq(pushSubscriptions.pubkey, sub.pubkey), eq(pushSubscriptions.endpoint, sub.endpoint)));
        } else {
          fail(missed, err);
          deviceError = true;
          notificationSendFailures.inc({ channel: "webpush", reason: "send_error" });
          const message = err?.statusCode ? `HTTP ${err.statusCode}` : (err as Error)?.message;
          await pushService.recordDeliveryError(pubkey, "webpush_failed", message).catch(() => {});
        }
      }
    }

    // 4b. Expo devices. The badge counts from what the app showed when it
    //     last reported in (POST /push/seen: badge_base at badge_at), plus
    //     the rows queued since. A build that never reported counts from its
    //     last heartbeat with a baseline of zero, as before.
    const outbox = devices
      .map((device) => ({ device, missed: missedBy(device.token) }))
      .filter(({ missed }) => missed.length > 0);
    if (outbox.length > 0) {
      const unread = await unreadPerDevice(pubkey);
      const messages = outbox.map(({ device, missed }): ExpoPushMessage => {
        const folded = collapseGroup(missed);
        const counts = unread.get(device.token) ?? { dm: 0, other: 0 };
        const badge = Math.max(1, device.badgeBase + counts.other + counts.dm);
        const isDm = folded.type === "dm";
        const isIos = device.platform === "ios";
        // DM data carries DMPushData (eventId + relay) so the iOS Notification
        // Service Extension can fetch + decrypt on device; mutableContent wakes
        // it (docs/DM_WIRE_CONTRACT.md §8). eventIds names every wrap the
        // push folds (newest first; eventId stays the newest for older
        // apps). A report push carries its reportId (soot's admin inbox
        // opens it; services/reportNotifier), a space's reports the space and
        // the account it is for (services/spaceReportNotifier).
        const carriesData = isDm || folded.type === "report" || folded.type === "space_report";
        const newestData = carriesData ? (parseData(missed[missed.length - 1]) ?? {}) : {};
        if (isDmGroup) {
          const dmIds = dmEventIds(missed);
          if (isDm && dmIds.length > 0) newestData.eventIds = dmIds;
        } else {
          // Activity (and a space push folding a reaction): the events it is
          // about, newest first, the same shape a dm push uses.
          const namedIds = groupEventIds(missed);
          if (!isDm && namedIds.length > 0) {
            newestData.eventId = namedIds[0];
            newestData.eventIds = namedIds;
          }
        }
        const data: Record<string, unknown> = { ...newestData, type: folded.type, url: folded.url ?? undefined };
        const ttl = Math.min(PUSH_TTL_SEC, wrapTtlSec(missed) ?? PUSH_TTL_SEC);

        // Android with the background dm task: data-only. FCM then hands the
        // message to the app instead of drawing it, and the app decrypts,
        // decides (a receipt gets no entry, a muted thread no sound) and
        // posts the notification itself — who and what, like the iOS
        // extension. A title or body here would make the system draw
        // "new message" before the app ever ran (contract §8.3).
        if (isDm && device.platform === "android" && (device.caps ?? []).includes(CAP_DM_HEADLESS)) {
          return { to: device.token, data, priority: "high", ttl };
        }

        // iOS: every push wakes the extension (mutableContent). For a dm it
        // decrypts; for all of them it owns the badge — it knows how many
        // real messages arrived while the app was closed, which this server
        // cannot. `badgeRows` is the part only the server knows: what else
        // was queued since the app reported in. The extension shows
        // (app's count) + badgeRows + (messages it rendered); `badge` is the
        // fallback when it does not run.
        if (isIos) data.badgeRows = counts.other;
        return {
          to: device.token,
          title: folded.title,
          body: folded.body,
          data,
          sound: "default",
          badge,
          priority: "high",
          ttl,
          channelId: channelFor(folded.type),
          ...(isIos || isDm ? { mutableContent: true } : {}),
          ...(isDm ? { categoryId: "dm" } : {}),
        };
      });
      let tickets: Awaited<ReturnType<ExpoSender["send"]>> = [];
      try {
        tickets = await deps.sender.send(messages);
      } catch (err) {
        console.error("[notifications] expo send failed:", (err as Error).message);
        notificationSendFailures.inc({ channel: "expo", reason: "request_failed" });
        deviceError = true;
        for (const { missed } of outbox) fail(missed, err);
        await noted("a send error", () => pushService.recordDeliveryError(pubkey, "send_failed", (err as Error).message));
      }
      // Expo has answered for each device. What is written down about one
      // must not make another look as if it had missed the push.
      for (let i = 0; i < tickets.length; i++) {
        const ticket = tickets[i];
        const { device, missed } = outbox[i];
        const token = device.token;
        if (ticket.status === "ok") {
          took.push({ target: token, rows: missed });
          notificationPushesSent.inc({ channel: "expo" });
          if (ticket.id) {
            const entry: TicketEntry = { id: ticket.id, token, pubkey, at: now() };
            await noted("a ticket", () => redis.lpush(TICKETS_KEY, JSON.stringify(entry)));
          }
        } else if (ticket.details?.error === DEVICE_NOT_REGISTERED) {
          notificationSendFailures.inc({ channel: "expo", reason: "device_not_registered" });
          await noted("a dead token", () => pushService.deleteToken(token));
          await noted("a ticket error", () =>
            pushService.recordDeliveryError(pubkey, DEVICE_NOT_REGISTERED, ticket.message),
          );
          deviceError = true;
          stats.pruned++;
        } else {
          // Remembered per account so You → Notifications can show it: an
          // InvalidCredentials ticket (no APNs key on the Expo project) is
          // otherwise visible only here, in the server log.
          console.error(`[notifications] expo ticket error for ${pubkey}: ${ticket.message}`);
          notificationSendFailures.inc({ channel: "expo", reason: "ticket_error" });
          await noted("a ticket error", () =>
            pushService.recordDeliveryError(pubkey, ticket.details?.error ?? "ticket_error", ticket.message),
          );
          deviceError = true;
          fail(missed);
        }
      }
    }

    // A pass where a target took the push and none reported an error clears
    // a remembered send-stage error. One where any target failed (a sibling
    // device's ticket error, a dead token, a refused web-push subscription,
    // the whole Expo request) keeps it. An ok ticket proves the send
    // path, not delivery: a receipt-stage error (APNs refused an earlier
    // push) stays until an ok receipt.
    if (!deviceError && took.length > 0) {
      await noted("a cleared error", () => pushService.clearDeliveryError(pubkey, { stage: "ticket" }));
    }

    if (took.length > 0) {
      // The window starts when a push actually went out.
      if (windowKey) await noted("a send window", () => redis.set(windowKey, "1", "EX", GROUP_SEND_GATE_SEC));
      const ttl = Math.ceil(QUEUE_TTL_MS / 1000) + 60;
      const multi = redis.multi();
      for (const { target, rows: got } of took) {
        for (const r of got) multi.sadd(pushedToKey(r.id), target).expire(pushedToKey(r.id), ttl);
      }
      // Without the record a retry would go to the targets that took it as
      // well, each time: a row somebody got is then done, and the target that
      // missed it goes without.
      if (!(await noted("who took a push", () => multi.exec()))) {
        for (const { rows: got } of took) for (const r of got) failed.delete(r.id);
      }
    }

    const done = group.filter((r) => !failed.has(r.id));
    await markSent(done.map((r) => r.id), true);
    stats.sent += done.length;

    // 5. Some target missed it: try again later, for that target only. The
    //    wait grows with each failure, so an outage is not met with every try
    //    at once. After a timeout the push may be on the phone already: the
    //    row moves to its last try, also when it was only taken along.
    const missing = group.filter((r) => failed.has(r.id) && (!early.has(r.id) || unsure.has(r.id)));
    await retire(missing.filter((r) => r.attempts + 1 >= MAX_ATTEMPTS));
    for (const row of missing.filter((r) => r.attempts + 1 < MAX_ATTEMPTS)) {
      const tries = row.attempts + 1;
      // Never past the row's own lifetime: it would only sit there expired.
      const end = (row.createdAt?.getTime() ?? now()) + QUEUE_TTL_MS;
      await db
        .update(notificationQueue)
        .set({
          attempts: unsure.has(row.id) ? MAX_ATTEMPTS - 1 : tries,
          nextAttemptAt: new Date(Math.min(now() + retryDelayMs(tries, row.type), end)),
        })
        .where(eq(notificationQueue.id, row.id));
      notificationRows.inc({ outcome: "retried" });
    }
  }

  // A full batch means more rows are probably waiting. One `@everyone` queues
  // up to EVERYONE_FANOUT_MAX of them, and at a batch per 30-s tick the last
  // member heard minutes later. It cannot spin: every row of this batch was
  // sent, retired, or given a time to wait for.
  if (pending.length === BATCH_LIMIT) requestDispatchSoon();

  notificationRows.inc({ outcome: "sent" }, stats.sent);
  notificationRows.inc({ outcome: "expired" }, stats.expired);
  notificationRows.inc({ outcome: "deferred" }, stats.deferred);
  return stats;
}

/** Ask Expo for receipts on tickets old enough to have them. A
 *  DeviceNotRegistered receipt kills the token; every receipt error is
 *  remembered for the device owner (You → Notifications) — the receipt is
 *  where APNs/FCM refusals (InvalidCredentials, MessageTooBig,
 *  MessageRateExceeded, …) surface, after the ticket already said ok.
 *  Exported for tests. */
export async function pollReceiptsOnce(deps: DispatchDeps): Promise<number> {
  const now = deps.now ?? Date.now;
  const redis = getRedis();
  // Atomic drain: a ticket LPUSHed by a concurrent dispatch tick between a
  // separate LRANGE and DEL would be deleted unread.
  const drained = await redis.multi().lrange(TICKETS_KEY, 0, -1).del(TICKETS_KEY).exec();
  const raw = (drained?.[0]?.[1] as string[] | undefined) ?? [];
  if (raw.length === 0) return 0;

  const ready: TicketEntry[] = [];
  const young: string[] = [];
  for (const entry of raw) {
    try {
      const t = JSON.parse(entry) as TicketEntry;
      if (now() - t.at >= RECEIPT_DELAY_MS) ready.push(t);
      else young.push(entry);
    } catch {
      // drop garbage
    }
  }
  if (young.length > 0) await redis.lpush(TICKETS_KEY, ...young);
  if (ready.length === 0) return 0;

  let receipts: Record<string, ExpoReceipt>;
  try {
    receipts = await deps.sender.receipts(ready.map((t) => t.id));
  } catch (err) {
    console.error("[notifications] expo receipts failed:", (err as Error).message);
    notificationSendFailures.inc({ channel: "expo", reason: "receipts_request_failed" });
    // Put them back — receipts stay available for a day.
    await redis.lpush(TICKETS_KEY, ...ready.map((t) => JSON.stringify(t)));
    return 0;
  }

  // Per owner, in send order: the newest push that reached the phone and
  // the newest one that did not. Same-pass ties go to ok, as an ok ticket
  // on any device clears a ticket error in dispatchOnce.
  let pruned = 0;
  const outcome = new Map<string, { okAt: number; failed?: { sentAt: number; error: string; message?: string } }>();
  const slot = (pubkey: string) => {
    let o = outcome.get(pubkey);
    if (!o) outcome.set(pubkey, (o = { okAt: 0 }));
    return o;
  };
  for (const t of [...ready].sort((a, b) => a.at - b.at)) {
    const r = receipts[t.id];
    if (!r) continue; // not ready, or Expo no longer has it
    // Entries from older builds name only the token: resolve it before a
    // prune deletes the device row.
    const owner = t.pubkey ?? (await pushService.ownerOfToken(t.token));
    if (r.status === "error") {
      const error = r.details?.error ?? "receipt_error";
      // The provider's own error string stays out of the label (open set).
      notificationSendFailures.inc({
        channel: "expo",
        reason: error === DEVICE_NOT_REGISTERED ? "device_not_registered" : "receipt_error",
      });
      if (error === DEVICE_NOT_REGISTERED) {
        await pushService.deleteToken(t.token);
        pruned++;
      } else {
        console.error(`[notifications] expo receipt error for ${owner ?? "unknown owner"}: ${error} ${r.message ?? ""}`);
      }
      if (owner) slot(owner).failed = { sentAt: t.at, error, message: r.message };
    } else if (owner) {
      slot(owner).okAt = t.at;
    }
  }
  for (const [owner, o] of outcome) {
    if (o.failed && o.failed.sentAt > o.okAt) {
      await pushService.recordDeliveryError(owner, o.failed.error, o.failed.message, { sentAt: o.failed.sentAt });
    } else if (o.okAt > 0) {
      await pushService.clearDeliveryErrorSentBy(owner, o.okAt);
    }
  }
  return pruned;
}

/** At most one real pass per hour across all replicas (Redis NX). Exported
 *  for tests. */
export async function housekeeping(): Promise<void> {
  const ok = await getRedis().set(HOUSEKEEPING_KEY, "1", "EX", 3600, "NX");
  if (ok !== "OK") return;
  const queueCutoff = new Date(Date.now() - QUEUE_RETENTION_DAYS * 24 * 3600 * 1000);
  await db.delete(notificationQueue).where(lt(notificationQueue.createdAt, queueCutoff));
  await pushService.pruneStaleDevices(DEVICE_RETENTION_DAYS);
}

/** Dispatch queued push notifications. `opts` exists for tests. */
export function startNotificationDispatcher(
  opts: { sender?: ExpoSender; intervalMs?: number; initialDelayMs?: number } = {},
): { stop: () => void } {
  const sender = opts.sender ?? createExpoSender();
  let stopped = false;

  // One pass at a time in this process. The Redis lock already keeps the
  // tick and a kick apart (the second acquisition fails), but
  // runWithWorkerLock runs UNGUARDED when Redis is unreachable — two
  // overlapping passes would claim the same rows and push twice.
  let passChain: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = passChain.then(fn, fn);
    passChain = run.catch(() => {});
    return run;
  };
  const pass = async () => {
    const stats = await dispatchOnce({ sender });
    if (stats.sent || stats.expired || stats.pruned) {
      console.log(
        `[notifications] sent=${stats.sent} expired=${stats.expired} pruned=${stats.pruned}`,
      );
    }
  };

  // Run every 30 seconds, first run 5s after boot. Locked because the pending
  // query and the `sent = true` mark are separate statements: two replicas
  // ticking together would both claim the same rows and push twice.
  const job = startLockedInterval({
    name: DISPATCHER_LOCK,
    intervalMs: opts.intervalMs ?? DISPATCH_INTERVAL_MS,
    initialDelayMs: opts.initialDelayMs ?? 5000,
    lockTtlMs: DISPATCH_INTERVAL_MS,
    task: async () => {
      await exclusive(pass);
      await housekeeping().catch(() => {});
    },
  });

  // Kicks (requestDispatchSoon): one timer, due at the earliest request.
  let kickTimer: ReturnType<typeof setTimeout> | null = null;
  let kickDueAt = Infinity;
  let lockMisses = 0;
  const scheduleKick: KickScheduler = (delayMs) => {
    if (stopped) return;
    const wait = Math.max(0, delayMs);
    const due = Date.now() + wait;
    if (kickTimer && kickDueAt <= due) return;
    if (kickTimer) clearTimeout(kickTimer);
    kickDueAt = due;
    kickTimer = setTimeout(() => {
      kickTimer = null;
      kickDueAt = Infinity;
      void runKick();
    }, wait);
  };
  const runKick = async () => {
    if (stopped) return;
    try {
      // A kick is an extra attempt on top of the tick and routinely finds the
      // tick (or another replica) holding the lock; that is not a skipped
      // run of the dispatcher, so it stays out of the lock-skip counter.
      const ran = await runWithWorkerLock(DISPATCHER_LOCK, DISPATCH_INTERVAL_MS, () => exclusive(pass), {
        countLockSkip: false,
      });
      if (ran) lockMisses = 0;
      // Another pass holds the lock (this replica's tick, or another
      // replica): it may have read the queue before the kicking row landed.
      else if (++lockMisses <= KICK_LOCK_RETRIES) scheduleKick(KICK_LOCK_RETRY_MS);
      else lockMisses = 0;
    } catch (err) {
      console.error("[notifications] dispatch kick failed:", (err as Error).message);
    }
  };
  kickScheduler = scheduleKick;

  const receipts = startLockedInterval({
    name: "expoReceiptPoller",
    intervalMs: 15 * 60 * 1000,
    initialDelayMs: 60 * 1000,
    task: async () => {
      const pruned = await pollReceiptsOnce({ sender });
      if (pruned) console.log(`[notifications] receipts pruned ${pruned} dead tokens`);
    },
  });

  return {
    stop: () => {
      stopped = true;
      if (kickScheduler === scheduleKick) kickScheduler = null;
      if (kickTimer) clearTimeout(kickTimer);
      job.stop();
      receipts.stop();
      console.log("[notifications] Stopped");
    },
  };
}
