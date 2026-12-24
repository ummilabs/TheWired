import type { NostrEvent } from "../../types/nostr";
import { relayManager } from "./relayManager";
import { store } from "../../store";
import { putOutbox, deleteOutbox, getAllOutbox } from "../db/outboxStore";
import { createLogger } from "../debug/logger";
import { normalizeRelayUrl } from "./relayUrl";

const log = createLogger("outbox");

/** What a space's own relay answered about something posted there. */
export type HostVerdict = { accepted: true } | { accepted: false; message: string };

/** A refusal that sending the same event again won't change. The others are
 *  about the moment (`rate-limited:`, `error:`) or the connection (an
 *  `auth-required:` from before the sign-in). */
const FINAL_REFUSAL = /^(?:restricted|blocked|invalid):|^auth-required:.*not a member/i;

interface Awaited {
  event: NostrEvent;
  targets?: Set<string>;
  /** A relay has it: the durable row is gone. */
  acked?: boolean;
}

/** Replay rows newer than this; older ones are dropped (audit decision #12 —
 *  auto-replay <24h on next launch, then drop). */
const OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;

/** Replaceable + parameterized-replaceable kinds. Replaying a stale one would
 *  clobber a newer profile/contacts/relay-list, so we skip if the store already
 *  holds a newer version for the same (kind, pubkey, d-tag). */
function isReplaceable(kind: number): boolean {
  return (
    kind === 0 ||
    kind === 3 ||
    (kind >= 10000 && kind < 20000) ||
    (kind >= 30000 && kind < 40000)
  );
}

/**
 * The relay that decides whether this may be posted: the host of the space it
 * names. None for an event that names no space, or several on different relays.
 */
function hostOf(event: NostrEvent): string | undefined {
  const ids = event.tags.filter((t) => t[0] === "h" && t[1]).map((t) => t[1]);
  if (ids.length === 0) return undefined;
  const spaces = store.getState().spaces.list;
  const hosts = new Set(ids.map((id) => spaces.find((s) => s.id === id)?.hostRelay));
  const [host] = hosts;
  return hosts.size === 1 && host ? (normalizeRelayUrl(host) ?? host) : undefined;
}

/**
 * Durable publish backstop (audit #34/#2). signAndPublish records every signed
 * event here; the FIRST relay OK deletes the row. Un-acked rows are re-published
 * on reconnect and on next launch, so a relay drop / refresh can't silently lose
 * a publish. Idempotent by event id (relays + the client dedup collapse repeats).
 *
 * What a space's own relay refuses for good is dropped, not sent again: a
 * message slow mode held back would otherwise post itself at some later
 * reconnect. `setHostVerdictHandler` says what else to do about its answers.
 *
 * Everything is fire-and-forget / background — it never adds latency to the
 * publish path or blocks the UI.
 */
class PublishOutbox {
  /** ids awaiting a relay OK — lets handleOK skip an IDB round-trip on every OK.
   *  With `targets`, only an OK from one of those relays clears the row (a DM
   *  self-wrap waits for the platform relay, not for any relay). A post in a
   *  space stays here until the space's own relay has answered. */
  private pending = new Map<string, Awaited>();
  /** kind → what to do once a row of that kind is acked (see setAckHandler). */
  private ackHandlers = new Map<number, (eventId: string) => void>();
  private onHostVerdict: ((event: NostrEvent, verdict: HostVerdict) => void) | null = null;
  /** Guards against overlapping replays (reconnect can fire in bursts). */
  private replaying = false;

  /** Record a just-published event. Fire-and-forget (non-blocking). */
  record(event: NostrEvent, targetRelays?: string[], now = Date.now()): void {
    this.pending.set(event.id, { event, targets: targetSet(targetRelays) });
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

  /** Run `handler` with the answer of a space's own relay to something posted
   *  in that space, in this session or before a relaunch. */
  setHostVerdictHandler(handler: (event: NostrEvent, verdict: HostVerdict) => void): void {
    this.onHostVerdict = handler;
  }

  /** Is the answer of a space's own relay to this event still to come? */
  awaitsHost(eventId: string): boolean {
    const entry = this.pending.get(eventId);
    return !!entry && !!hostOf(entry.event);
  }

  /** Wired into the global relay OK stream. First success (from a target
   *  relay, when the row names them) clears the row. */
  handleOK(eventId: string, success: boolean, relayUrl?: string, message = ""): void {
    const entry = this.pending.get(eventId);
    if (!entry) return;
    const from = relayUrl ? (normalizeRelayUrl(relayUrl) ?? relayUrl) : undefined;
    if (!success) {
      if (!from || from !== hostOf(entry.event) || !FINAL_REFUSAL.test(message)) return;
      this.pending.delete(eventId);
      deleteOutbox(eventId).catch(() => {});
      this.onHostVerdict?.(entry.event, { accepted: false, message });
      return;
    }
    if (entry.targets && from && !entry.targets.has(from)) return;
    if (!entry.acked) {
      entry.acked = true;
      deleteOutbox(eventId).catch(() => {});
      this.ackHandlers.get(entry.event.kind)?.(eventId);
    }
    // A mirror has it; the space's own relay may still refuse it.
    const host = hostOf(entry.event);
    if (host && from && from !== host) return;
    this.pending.delete(eventId);
    if (host) this.onHostVerdict?.(entry.event, { accepted: true });
  }

  /** Re-publish un-acked events. Called on next launch (after login) and on every
   *  relay reconnect. Drops >24h rows and stale replaceable events. */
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
      if (now - row.queuedAt > OUTBOX_TTL_MS) {
        deleteOutbox(row.id).catch(() => {});
        continue;
      }
      if (isReplaceable(row.event.kind) && this.hasNewerReplaceable(row.event)) {
        deleteOutbox(row.id).catch(() => {});
        continue;
      }
      if (!this.pending.has(row.id)) this.pending.set(row.id, { event: row.event, targets: targetSet(row.targetRelays) });
      relayManager.publish(row.event, row.targetRelays);
      replayed++;
    }
    if (replayed > 0) log.info(`replayed ${replayed} un-acked publish(es)`);
    this.replaying = false;
  }

  /** True if the entity store holds a newer event for this replaceable address. */
  private hasNewerReplaceable(event: NostrEvent): boolean {
    const dTag = event.tags.find((t) => t[0] === "d")?.[1] ?? "";
    const events = store.getState().events;
    for (const id of events.ids) {
      const e = events.entities[id];
      if (!e || e.kind !== event.kind || e.pubkey !== event.pubkey) continue;
      const ed = e.tags.find((t) => t[0] === "d")?.[1] ?? "";
      if (ed === dTag && e.created_at > event.created_at) return true;
    }
    return false;
  }
}

function targetSet(urls?: string[]): Set<string> | undefined {
  if (!urls || urls.length === 0) return undefined;
  return new Set(urls.map((u) => normalizeRelayUrl(u) ?? u));
}

export const publishOutbox = new PublishOutbox();
