// The kind-30078 `thewired:dm_read_state` record (docs/DM_WIRE_CONTRACT.md §6):
// read cursors + pin / archive / mute / disappearing timer, NIP-44 to self,
// merged (never overwritten) via @ishtarservices/core's read-state helpers so
// desktop and mobile converge on the same record.

import { store } from "@/store";
import { applyReadStateRecord } from "@/store/slices/dmSlice";
import { selectEventByAddress } from "@/store/slices/eventsSlice";
import { nip44Encrypt, nip44Decrypt } from "@/lib/nostr/nip44";
import { signAndPublish } from "@/lib/nostr/publish";
import { subscriptionManager } from "@/lib/nostr/subscriptionManager";
import { BOOTSTRAP_RELAYS } from "@/lib/nostr/constants";
import { EVENT_KINDS } from "@/types/nostr";
import {
  DM_READ_STATE_D_TAG,
  decodeDMReadState,
  encodeDMReadState,
  emptyDMReadState,
  mergeDMReadState,
} from "@ishtarservices/core";
import type { DMReadStateRecordV2 } from "@ishtarservices/shared-types";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";

const D_TAG = DM_READ_STATE_D_TAG;
const PUBLISH_DEBOUNCE_MS = 10_000;

let publishTimer: ReturnType<typeof setTimeout> | null = null;
/** What the copies read so far hold, all of the signed-in account. */
let remoteRecord: DMReadStateRecordV2 = emptyDMReadState();
/** The copy read last, or published by us. */
let knownCopyId = "";

function getRelayUrls(): string[] {
  const dmRelays = store.getState().identity.dmRelayList;
  return dmRelays.length > 0
    ? [...new Set([...dmRelays, ...BOOTSTRAP_RELAYS])]
    : [...BOOTSTRAP_RELAYS];
}

/** The record as Redux currently sees it. */
function localRecord(): DMReadStateRecordV2 {
  const dm = store.getState().dm;
  return {
    v: 2,
    lastRead: { ...dm.lastReadTimestamps },
    pinned: { ...dm.flags.pinned },
    archived: { ...dm.flags.archived },
    muted: { ...dm.flags.muted },
    expireAfter: { ...dm.flags.expireAfter },
    updatedAt: dm.flags.updatedAt,
  };
}

/** The newest copy that has arrived: the pipeline stores it like any event. */
function newestCopy(pubkey: string): NostrEvent | undefined {
  return selectEventByAddress(store.getState().events, `${EVENT_KINDS.APP_SPECIFIC_DATA}:${pubkey}:${D_TAG}`);
}

/** Take the newest copy into `remoteRecord`. False when there is nothing new. */
async function takeNewestCopy(pubkey: string): Promise<boolean> {
  const event = newestCopy(pubkey);
  if (!event || event.id === knownCopyId) return false;
  const decoded = await decodeDMReadState({ nip44Decrypt }, pubkey, event.content);
  // Stale or corrupt, or the account was switched meanwhile.
  if (!decoded || store.getState().identity.pubkey !== pubkey) return false;
  remoteRecord = mergeDMReadState(remoteRecord, decoded);
  knownCopyId = event.id;
  return true;
}

/**
 * Fetch the NIP-78 DM read state from relays, decrypt, merge into Redux.
 * Should be called after loadDMState() but before DM subscription starts.
 * The subscription stays open until the account is left: what another device
 * publishes while this one runs has to be here for our next publish.
 */
export function loadDMReadState(): void {
  const pubkey = store.getState().identity.pubkey;
  if (!pubkey) return;
  remoteRecord = emptyDMReadState();
  knownCopyId = "";

  subscriptionManager.subscribe({
    filters: [
      {
        kinds: [EVENT_KINDS.APP_SPECIFIC_DATA],
        authors: [pubkey],
        "#d": [D_TAG],
        limit: 1,
      },
    ],
    relayUrls: getRelayUrls(),
    onEOSE: () => {
      void takeNewestCopy(pubkey).then((taken) => {
        if (taken) store.dispatch(applyReadStateRecord(remoteRecord));
      });
    },
  });
}

/** Publish the merged read state to relays. */
async function publishReadState(): Promise<void> {
  const pubkey = store.getState().identity.pubkey;
  if (!pubkey) return;

  // Merge, never overwrite: what another device read or pinned survives our
  // publish. It is shown here at the next sign-in.
  await takeNewestCopy(pubkey);
  if (store.getState().identity.pubkey !== pubkey) return;
  const merged = mergeDMReadState(remoteRecord, localRecord());
  if (
    Object.keys(merged.lastRead).length === 0 &&
    Object.keys(merged.pinned).length === 0 &&
    Object.keys(merged.archived).length === 0 &&
    Object.keys(merged.muted).length === 0 &&
    Object.keys(merged.expireAfter).length === 0
  ) {
    return;
  }
  // Dated after the copy it replaces, whatever that device's clock says: relays
  // keep the newest.
  merged.updatedAt = Math.max(Math.floor(Date.now() / 1000), (newestCopy(pubkey)?.created_at ?? 0) + 1);
  const encrypted = await encodeDMReadState({ nip44Encrypt }, pubkey, merged);

  const unsigned: UnsignedEvent = {
    pubkey,
    created_at: merged.updatedAt,
    kind: EVENT_KINDS.APP_SPECIFIC_DATA,
    tags: [["d", D_TAG]],
    content: encrypted,
  };

  const signed = await signAndPublish(unsigned, getRelayUrls());
  if (store.getState().identity.pubkey !== pubkey) return;
  remoteRecord = merged;
  knownCopyId = signed.id;
}

/** Cancel any pending debounced publish without publishing */
export function cancelPendingSave(): void {
  if (publishTimer) {
    clearTimeout(publishTimer);
    publishTimer = null;
  }
}

/** Flush any pending read state publish immediately (fire-and-forget) */
export function flushPendingSave(): void {
  if (publishTimer) {
    clearTimeout(publishTimer);
    publishTimer = null;
    publishReadState().catch(() => {});
  }
}

function schedulePublishReadState(): void {
  if (publishTimer) clearTimeout(publishTimer);
  publishTimer = setTimeout(() => {
    publishReadState().catch(() => {});
  }, PUBLISH_DEBOUNCE_MS);
}

/**
 * Watch Redux for read-cursor / flag changes and debounce-publish to relays.
 * Returns an unsubscribe function.
 */
export function startDMReadStateSync(): () => void {
  let lastTimestamps = store.getState().dm.lastReadTimestamps;
  let lastFlags = store.getState().dm.flags;

  const unsubscribe = store.subscribe(() => {
    const dm = store.getState().dm;
    if (dm.lastReadTimestamps !== lastTimestamps || dm.flags !== lastFlags) {
      lastTimestamps = dm.lastReadTimestamps;
      lastFlags = dm.flags;
      schedulePublishReadState();
    }
  });

  return unsubscribe;
}
