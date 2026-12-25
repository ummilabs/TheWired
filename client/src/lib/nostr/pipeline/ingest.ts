import type { NostrEvent } from "../../../types/nostr";
import { EVENT_KINDS } from "../../../types/nostr";
import { clearPendingDeletion } from "../../../store/slices/eventsSlice";
import { isValidEventStructure } from "../validation";
import { addEvent, hideMessage, trackDeletedNote } from "../../../store/slices/eventsSlice";
import { isWrapDone } from "../../../store/slices/dmSlice";
import { incrementEventCount } from "../../../store/slices/relaysSlice";
import { evaluateNotification } from "../notificationEvaluator";
import { createLogger, shortKey, shortRelay } from "../../debug/logger";
import { SPACE_E2EE_PLAINTEXT_KINDS } from "@ishtarservices/shared-types";
import { namesEncryptedSpace } from "../../../features/spaces/e2ee/spaceIdFormat";
import { getSpaceE2eeHooks } from "../spaceE2eeHooks";
import { noteSeenOn } from "../seenOn";
import { APP_RELAY } from "../constants";
import { normalizeRelayUrl } from "../relayUrl";
import type { PipelineContext } from "./types";
import type { Batching } from "./batching";
import { DELETED_BY_ID } from "./deletionIndex";

const log = createLogger("pipeline");
const latencyLog = createLogger("latency");

/** Gated per-message receive-latency probe (enable with `wiredDebug.enable("latency")`).
 *  Splits the delay into transit (sender→here) and pipeline (verify+dispatch here),
 *  tagged by the delivering relay — so a self-hosted/loopback group can be compared
 *  against a platform space to localize where time goes. `transit` uses the event's
 *  second-granularity `created_at`, so it carries ±1s noise + any clock skew; the
 *  `pipeline` figure is monotonic and exact. */
function logChatLatency(event: NostrEvent, relayUrl: string, receivedAt: number): void {
  const transit = receivedAt - event.created_at * 1000;
  const pipeline = Date.now() - receivedAt;
  latencyLog.info(
    `kind:9 ${event.id.slice(0, 8)} via ${shortRelay(relayUrl)} — transit ~${transit}ms · pipeline ${pipeline}ms`,
  );
}

/**
 * `processIncomingEvent`: the stages every incoming event passes, in order:
 * validate, dedup, verify, the gift-wrap exit, the encrypted-space exit, then
 * (`ingestVerifiedEvent`) the deleted-content guards, dispatch, index, notify,
 * flush.
 *
 * The body is the code as it stood inside `createEventPipeline`, with the
 * stages after verification in their own function so the inner event of a
 * sealed space event can enter there (docs/E2EE_SPACES.md).
 */
export function createIngest(
  ctx: PipelineContext,
  batching: Batching,
  stages: {
    indexEvent(event: NostrEvent, relayUrl: string): Promise<void>;
    admitModDelete(event: NostrEvent, relayUrl: string): boolean;
  },
) {
  const { deps, dispatch, getState, dedup } = ctx;
  const { emit, isBurstSource, scheduleFlush, flushEventPipeline } = batching;
  const { indexEvent, admitModDelete } = stages;
  /** Signature checks under way: event id → whether that copy passes. */
  const checking = new Map<string, Promise<boolean>>();

  /**
   * Main event processing pipeline:
   * 1. Structural validation
   * 2. Dedup check (LRU)
   * 3. Signature verification (Web Worker)
   * 4. Dispatch to Redux + index
   *
   * Resolves to false for an event that is not what it says to be, and to
   * undefined when that could not be checked.
   */
  async function processIncomingEvent(
    event: unknown,
    relayUrl: string,
  ): Promise<boolean | undefined> {
    // Wall-clock arrival at the pipeline — used by the gated "latency" probe to
    // split transit (sender→here) from pipeline (verify+dispatch) per relay.
    const receivedAt = Date.now();

    // Step 1: Structural validation (fast, sync)
    if (!isValidEventStructure(event)) {
      if ((event as { kind?: number })?.kind === 9) {
        console.warn("[pipeline] kind:9 dropped — invalid structure", event);
      }
      return false;
    }

    // The backend sends its word that a space changed to the app relay, which
    // passes on nobody else's; from another relay it says nothing. Checked
    // before the dedup, so that such a copy does not hide the real one.
    if (event.kind === EVENT_KINDS.SPACE_CONFIG_CHANGED && normalizeRelayUrl(relayUrl) !== normalizeRelayUrl(APP_RELAY)) {
      return false;
    }

    // Step 2: Dedup
    if (dedup.isDuplicate(event.id)) {
      // Already taken in from another relay, but this may be the first public
      // relay it came from: a copied link can name it (lib/nostr/seenOn.ts).
      noteSeenOn(event, relayUrl);
      if (event.kind === EVENT_KINDS.METADATA) {
        log.debug(`kind:0 ${shortKey(event.pubkey)} dropped as duplicate (already processed) from ${shortRelay(relayUrl)}`);
      }
      // The copy that came first may turn out to be altered. Then this one gets
      // its turn, or one bad relay would keep a post from us that others have.
      if ((await checking.get(event.id)) === false) return processIncomingEvent(event, relayUrl);
      return true;
    }
    // Dealt with before the last restart: the signer need not open it again.
    if (event.kind === EVENT_KINDS.GIFT_WRAP && isWrapDone(getState().dm, event.id)) return true;
    dedup.markSeen(event.id);

    // Step 3: Signature verification (Web Worker, async)
    const check = deps.verifier.verify(event);
    checking.set(event.id, check.catch(() => false));
    try {
      const valid = await check;
      if (!valid) {
        if (event.kind === 9) console.warn("[pipeline] kind:9 verify FAIL", event.id.slice(0, 8));
        if (event.kind === EVENT_KINDS.METADATA) log.warn(`kind:0 ${shortKey(event.pubkey)} verify FAIL from ${shortRelay(relayUrl)} — profile rejected`);
        // Unmark so the event can be retried from another relay
        dedup.unmarkSeen(event.id);
        return false;
      }
    } catch (err) {
      if (event.kind === 9) console.warn("[pipeline] kind:9 verify ERROR", err);
      if (event.kind === EVENT_KINDS.METADATA) log.warn(`kind:0 ${shortKey(event.pubkey)} verify ERROR from ${shortRelay(relayUrl)}`, err);
      // Verification timeout or worker error — unmark so retry is possible
      dedup.unmarkSeen(event.id);
      return undefined;
    } finally {
      checking.delete(event.id);
    }

    // A copied link names the public relay this post came from (lib/share/webLinks.ts).
    noteSeenOn(event, relayUrl);

    // Step 4: Handle gift wraps specially (don't add to general event store).
    // Route the decrypt through a concurrency-limited queue so a cold-start backlog
    // can't saturate the signer / flood a NIP-46 bunker (#4/#25). On overflow, drop
    // and unmark so a later redelivery retries.
    if (event.kind === EVENT_KINDS.GIFT_WRAP) {
      dispatch(incrementEventCount(relayUrl));
      if (!deps.decryptQueue.submit(event)) {
        dedup.unmarkSeen(event.id);
      }
      return true;
    }

    // Encrypted spaces (docs/E2EE_SPACES.md): the two contract kinds never enter
    // the store as-is. A key grant goes to the keyring; a sealed event is opened
    // and its inner event continues below under the outer id. With the feature
    // off (or not started) both are dropped and unmarked, so nothing else changes.
    if (event.kind === EVENT_KINDS.SPACE_KEY_GRANT) {
      if (!getSpaceE2eeHooks()?.onKeyGrant(event)) dedup.unmarkSeen(event.id);
      else dispatch(incrementEventCount(relayUrl));
      return true;
    }
    if (event.kind === EVENT_KINDS.SPACE_SEALED_EVENT) {
      const opened = getSpaceE2eeHooks()?.openSealed(event, relayUrl) ?? { status: "declined" as const };
      if (opened.status === "declined") dedup.unmarkSeen(event.id);
      if (opened.status === "opened") await ingestVerifiedEvent(opened.event, relayUrl, receivedAt, true);
      return true;
    }

    await ingestVerifiedEvent(event, relayUrl, receivedAt, false);
    return true;
  }

  /**
   * Everything after validation, dedup and signature verification. `sealed` is
   * true for the inner event of a sealed space event: it arrives here under the
   * outer event's id (already verified and deduped) and is the only form of
   * content an encrypted space accepts.
   */
  async function ingestVerifiedEvent(
    event: NostrEvent,
    relayUrl: string,
    receivedAt: number,
    sealed: boolean,
  ): Promise<void> {
    // In an encrypted space, plaintext content is never rendered: it can only
    // come from a client that doesn't know the space is encrypted, or from
    // someone injecting unencrypted messages among the sealed ones. What stays
    // in the clear there (deletions, group management, layout) passes.
    // Decided from the id: only a committed id can be an encrypted space.
    if (!sealed && !SPACE_E2EE_PLAINTEXT_KINDS.includes(event.kind) && namesEncryptedSpace(event.tags)) return;

    // Step 3b: Reject re-delivered deleted posts
    if (DELETED_BY_ID.has(event.kind) && getState().events.deletedNoteIds[event.id]) return;

    // Step 3c: Reject re-delivered deleted addressable events (music tracks/albums/etc.)
    // External relays may not process "a" tag deletions, so they re-deliver events
    // that our relay has already deleted. Check against persisted deletion timestamps.
    if (event.kind >= 30000 && event.kind < 40000) {
      const dTag = event.tags.find((t: string[]) => t[0] === "d")?.[1];
      if (dTag !== undefined) {
        const addr = `${event.kind}:${event.pubkey}:${dTag}`;
        const deletedAt = getState().events.deletedAddrIds[addr];
        if (deletedAt !== undefined && event.created_at <= deletedAt) {
          return;
        }
      }
    }

    // Step 3d: Resolve a pending kind:5 deletion now that the target has arrived.
    // A deletion is only honored if one of the requesters actually authored this
    // event (#21) — so a third party that published a kind:5 for an id it doesn't
    // own can no longer suppress the real note when it shows up.
    const pendingDeleters = getState().events.pendingDeletions[event.id];
    if (pendingDeleters && pendingDeleters.length > 0) {
      const authorized = pendingDeleters.includes(event.pubkey);
      dispatch(clearPendingDeletion(event.id));
      if (authorized && DELETED_BY_ID.has(event.kind)) {
        dispatch(trackDeletedNote(event.id));
        // A poll in a space is part of the chat there.
        if (event.kind === EVENT_KINDS.POLL && event.tags.some((t) => t[0] === "h")) dispatch(hideMessage(event.id));
        deps.persistence.deleteEvent(event.id).catch(() => {});
        return;
      }
      if (authorized && event.kind === EVENT_KINDS.CHAT_MESSAGE) {
        dispatch(hideMessage(event.id));
        deps.persistence.deleteEvent(event.id).catch(() => {});
        return;
      }
      // An un-react (kind:5 for a kind:7) that arrived before the reaction it
      // retracts — relays don't order across kinds. Drop the reaction instead of
      // folding it into the aggregate, or the pill would reappear. The same for
      // a poll vote.
      if (authorized && (event.kind === EVENT_KINDS.REACTION || event.kind === EVENT_KINDS.POLL_RESPONSE)) {
        return;
      }
      // Otherwise (unauthorized deleter, or a kind we don't pre-suppress) fall
      // through and index the event normally.
    }

    // Step 3e: A moderator delete from someone who may not send it, or cannot be
    // told apart yet, goes no further: nothing of it reaches the store.
    if (event.kind === EVENT_KINDS.MOD_DELETE_EVENT && !admitModDelete(event, relayUrl)) return;

    // Step 4: Dispatch to store (buffered on the burst path — see flushEventPipeline).
    // Reactions (kind:7) and zap receipts (kind:9735) are NOT stored as full
    // events — they fold into their aggregate slices in indexEvent, saving memory
    // on hot notes.
    if (
      event.kind !== EVENT_KINDS.REACTION &&
      event.kind !== EVENT_KINDS.ZAP_RECEIPT &&
      event.kind !== EVENT_KINDS.POLL_RESPONSE
    ) {
      emit(addEvent(event));
    }
    emit(incrementEventCount(relayUrl));

    // Gated receive-latency probe for group chat (kind:9 with an `h` tag), so a
    // self-hosted/loopback group's delivery can be compared against a platform space.
    if (event.kind === EVENT_KINDS.CHAT_MESSAGE && event.tags.some((t) => t[0] === "h")) {
      logChatLatency(event, relayUrl, receivedAt);
    }

    // Step 4b: Wire kind:0 events into the profile cache
    if (event.kind === EVENT_KINDS.METADATA) {
      log.debug(`kind:0 ${shortKey(event.pubkey)} reached pipeline from ${shortRelay(relayUrl)} → handing to profile cache`);
      deps.profileCache.handleProfileEvent(event, relayUrl);
    }

    // Step 4c: Persist addressable events to IndexedDB (music, longform, etc.)
    // so they survive page refresh
    if (event.kind >= 30000 && event.kind < 40000) {
      deps.persistence.putEvent(event).catch(() => {/* best-effort persistence */});
    }

    // Step 5: Index by kind (may await NIP-44 decryption for private music events)
    await indexEvent(event, relayUrl);

    // Step 6: Evaluate for notifications (unread badges, toasts)
    evaluateNotification(event);

    // Step 7: Flush. Synthetic sources (optimistic sends, resolvers) flush now so
    // awaiting callers read fresh state; real-relay bursts coalesce on a timer.
    if (isBurstSource(relayUrl)) scheduleFlush(event.kind);
    else flushEventPipeline();
  }

  /** Ingest the inner event of a sealed space event that was parked until its
   *  key arrived. Its outer event was verified and deduped when it was parked. */
  async function ingestOpenedSealedEvent(event: NostrEvent, relayUrl: string): Promise<void> {
    await ingestVerifiedEvent(event, relayUrl, Date.now(), true);
  }

  return { processIncomingEvent, ingestOpenedSealedEvent };
}
