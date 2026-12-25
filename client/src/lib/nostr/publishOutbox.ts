import type { NostrEvent } from "../../types/nostr";
import { relayManager } from "./relayManager";
import { store } from "../../store";
import { selectEventByAddress } from "../../store/slices/eventsSlice";
import { addressOf } from "../../features/music/sharedKey/members";
import { isReplaceable } from "./replaceable";
import { putOutbox, deleteOutbox, getAllOutbox } from "../db/outboxStore";
import { createLogger } from "../debug/logger";
import { normalizeRelayUrl } from "./relayUrl";
import { RELEASE_KINDS } from "./gatedTargets";
import { onRefusal } from "./publishRefusals";
import { EVENT_KINDS } from "../../types/nostr";
import type { UnpublishedState } from "../../features/music/unpublishedRelease";

const log = createLogger("outbox");

/** Replay rows newer than this; older ones are dropped (audit decision #12 —
 *  auto-replay <24h on next launch, then drop). */
const OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;

/** What a relay answers when it would refuse the same event again. Signing in,
 *  joining a space or waiting can change every other reason. */
const REFUSED_FOR_GOOD = /^(invalid|blocked)\s*:/i;

/** How long the relays have before the author of a release is told that none
 *  has taken it. */
const ANSWER_MS = 10_000;

interface PendingRow {
  event: NostrEvent;
  /** Only an OK from one of these clears the row (a DM self-wrap waits for the
   *  platform relay, not for any relay). Undefined: any relay's. */
  targets?: Set<string>;
  /** Why a relay last refused it. */
  refusal?: string;
}

/**
 * Durable publish backstop (audit #34/#2). signAndPublish records every signed
 * event here; the FIRST relay OK deletes the row. Un-acked rows are re-published
 * on reconnect and on next launch, so a relay drop / refresh can't silently lose
 * a publish. Idempotent by event id (relays + the client dedup collapse repeats).
 *
 * Everything is fire-and-forget / background — it never adds latency to the
 * publish path or blocks the UI.
 */
class PublishOutbox {
  /** Rows awaiting a relay OK — lets handleOK skip an IDB round-trip on every OK. */
  private pending = new Map<string, PendingRow>();
  /** kind → what to do once a row of that kind is acked (see setAckHandler). */
  private ackHandlers = new Map<number, (eventId: string) => void>();
  /** Guards against overlapping replays (reconnect can fire in bursts). */
  private replaying = false;

  constructor() {
    onRefusal((eventId, reason, relayUrl) => this.handleRefusal(eventId, reason, relayUrl));
  }

  /** Record a just-published event. Fire-and-forget (non-blocking). */
  record(event: NostrEvent, targetRelays?: string[], now = Date.now()): void {
    this.follow(event, targetRelays);
    putOutbox(event, targetRelays, now).catch(() => {
      /* durability is best-effort; the live publish already went out */
    });
  }

  /** Run `handler(eventId)` whenever a row of `kind` is acked, whether it was
   *  recorded this session or restored by `replay()` after a relaunch, so
   *  state that outlives the session (a DM's sync warning) is cleared either
   *  way. One handler per kind; setting it again replaces it. */
  setAckHandler(kind: number, handler: (eventId: string) => void): void {
    this.ackHandlers.set(kind, handler);
  }

  /** Wired into the global relay OK stream. First success (from a target
   *  relay, when the row names them) clears the row. */
  handleOK(eventId: string, success: boolean, relayUrl?: string): void {
    if (!success) return;
    const entry = this.pending.get(eventId);
    if (!entry) return;
    if (entry.targets && relayUrl && !entry.targets.has(normalizeRelayUrl(relayUrl) ?? relayUrl)) return;
    this.pending.delete(eventId);
    deleteOutbox(eventId).catch(() => {});
    this.ackHandlers.get(entry.event.kind)?.(eventId);
  }

  /** Drops the row once every relay it is for has refused it for good. A row
   *  for any relay stays, since the next one may take it. So does a gift wrap:
   *  its `blocked:` is about the recipient's relay list, which can still come. */
  private handleRefusal(eventId: string, reason: string, relayUrl: string): void {
    if (reason.startsWith("duplicate:")) return this.handleOK(eventId, true, relayUrl);
    const row = this.pending.get(eventId);
    if (!row) return;
    row.refusal = reason;
    if (!row.targets || row.event.kind === EVENT_KINDS.GIFT_WRAP || !REFUSED_FOR_GOOD.test(reason)) return;
    row.targets.delete(normalizeRelayUrl(relayUrl) ?? relayUrl);
    if (row.targets.size > 0) return;
    this.pending.delete(eventId);
    deleteOutbox(eventId).catch(() => {});
    this.tell(row, "refused");
  }

  private follow(event: NostrEvent, targetRelays?: string[]): void {
    const row: PendingRow = { event, targets: targetSet(targetRelays) };
    this.pending.set(event.id, row);
    if (!RELEASE_KINDS.has(event.kind)) return;
    setTimeout(() => {
      if (this.pending.get(event.id) === row) this.tell(row, "waiting");
    }, ANSWER_MS);
  }

  /** The form a release came from closed before the relays answered. */
  private tell({ event, refusal }: PendingRow, state: UnpublishedState): void {
    if (!RELEASE_KINDS.has(event.kind)) return;
    import("../../features/music/unpublishedRelease").then((m) => m.tellUnpublished(event, state, refusal)).catch(() => {});
  }

  /** Re-publish un-acked events. Called on next launch (after login) and on every
   *  relay reconnect. Drops >24h rows, stale replaceable events and events past
   *  their NIP-40 expiration (a disappearing message must not go out again). */
  async replay(now = Date.now()): Promise<void> {
    if (this.replaying) return;
    this.replaying = true;
    let rows;
    try {
      rows = await getAllOutbox();
    } catch {
      this.replaying = false;
      return;
    }
    let replayed = 0;
    for (const row of rows) {
      const expiration = row.event.tags.find((t) => t[0] === "expiration")?.[1];
      if (now - row.queuedAt > OUTBOX_TTL_MS || Number(expiration) * 1000 <= now) {
        deleteOutbox(row.id).catch(() => {});
        this.pending.delete(row.id);
        this.tell(row, "expired");
        continue;
      }
      if (isReplaceable(row.event.kind) && this.isOutdated(row.event)) {
        deleteOutbox(row.id).catch(() => {});
        continue;
      }
      if (!this.pending.has(row.id)) this.follow(row.event, row.targetRelays);
      relayManager.publish(row.event, row.targetRelays);
      replayed++;
    }
    if (replayed > 0) log.info(`replayed ${replayed} un-acked publish(es)`);
    this.replaying = false;
  }

  /** True if this device knows a newer event at this replaceable address, or
   *  that the address was deleted. Replaying a stale one would clobber a newer
   *  profile/contacts/relay-list, and publish a release that is private by now,
   *  or gone. */
  private isOutdated(event: NostrEvent): boolean {
    const { events, music } = store.getState();
    const address = addressOf(event);
    const loaded = selectEventByAddress(events, address)?.created_at ?? 0;
    // A release from an earlier session is in the music slice only.
    const release = (music.tracks[address] ?? music.albums[address] ?? music.playlists[address])?.createdAt ?? 0;
    const deletedAt = events.deletedAddrIds[address] ?? 0;
    return Math.max(loaded, release) > event.created_at || deletedAt >= event.created_at;
  }
}

function targetSet(urls?: string[]): Set<string> | undefined {
  if (!urls || urls.length === 0) return undefined;
  return new Set(urls.map((u) => normalizeRelayUrl(u) ?? u));
}

export const publishOutbox = new PublishOutbox();
