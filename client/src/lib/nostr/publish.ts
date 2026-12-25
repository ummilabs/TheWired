import type { EventSigner } from "@ishtarservices/core";
import { SPACE_E2EE_PLAINTEXT_KINDS } from "@ishtarservices/shared-types";
import type { NostrEvent, UnsignedEvent } from "../../types/nostr";
import { getSigner, getSignerTimeoutMs } from "./loginFlow";
import { approvalSigningQueue, signingQueue } from "./signingQueue";
import { hintBunkerApproval, needsBunkerApproval } from "./bunkerApproval";
import { relayManager } from "./relayManager";
import { processIncomingEvent } from "./eventPipeline";
import { deleteEvent, putEvent } from "../db/eventStore";
import { addLocalEventId, removeLocalEventId } from "../db/musicStore";
import { publishOutbox } from "./publishOutbox";
import { awaitNewVerdict, takeBackIfRefused } from "./spaceVerdicts";
import { devLocalTargets, inheritedScopeTags, isGatedTags, keepsGatesOfOriginal, resolvePublishTargets } from "./gatedTargets";
import { store } from "@/store";
import { namesEncryptedSpace } from "@/features/spaces/e2ee/spaceIdFormat";
import { addressOf } from "@/features/music/sharedKey/members";
import { visibilityOf } from "@/features/music/visibilityOf";

/**
 * Where an event goes when the caller named no relays. Public events use the
 * default write relays; a space-scoped or private event (valued `h` /
 * `visibility` tag), and one about a release that is, go to the app relay +
 * the listed spaces' host relays instead, so neither can land on a public
 * relay by omission (docs/MUSIC_VISIBILITY.md). In a dev build, public music
 * stays on the app relay too (devLocalTargets). Host relays are connected on
 * demand; the outbox replays anything un-acked on reconnect.
 */
function targetsFor(kind: number, tags: string[][], targetRelays?: string[]): string[] | undefined {
  const { music, spaces } = store.getState();
  const resolved =
    resolvePublishTargets([...tags, ...inheritedScopeTags(kind, tags, music)], targetRelays, spaces.list) ??
    devLocalTargets(kind, import.meta.env.DEV);
  if (resolved && !targetRelays) {
    for (const url of resolved) relayManager.connect(url, "read+write");
  }
  return resolved;
}

export interface SignOptions {
  /** Sign with this signer instead of the logged-in account (a shared-project
   *  key). It signs locally, so it bypasses the account signing queue. */
  signer?: EventSigner;
}

export interface PublishOptions extends SignOptions {
  /** The tags whose `p` entries name the people this is for. Default for a
   *  note or a repost: its own. A deletion has to name those of what it
   *  deletes, so that it reaches the same relays. */
  notify?: readonly (readonly string[])[];
}

/** Notes (with replies and quotes) and reposts: whoever they name looks for
 *  them on their own relays. */
const ADDRESSED_KINDS: ReadonlySet<number> = new Set([1, 6, 16]);

/**
 * Refuse to sign plaintext content for an end-to-end encrypted space
 * (docs/E2EE_SPACES.md §6.1). Chat there goes out sealed (kind 4290); only
 * deletions, group management, reports and layout overlays stay in the clear.
 * This is the one chokepoint every publish path signs through, so a feature
 * that doesn't know about encryption can't leak into such a space.
 *
 * Decided from the space id alone: an encrypted space's id commits to its key
 * root and has a recognizable form, and no other space can be encrypted. So it
 * holds with the feature off, before anything is loaded, and when local
 * storage can't be read, without ever blocking a plain space.
 */
function assertSealedForEncryptedSpace(unsigned: UnsignedEvent): void {
  if (SPACE_E2EE_PLAINTEXT_KINDS.includes(unsigned.kind)) return;
  if (namesEncryptedSpace(unsigned.tags)) {
    throw new Error("This space is end-to-end encrypted, and this can't be posted there yet.");
  }
}

/** Refuse to sign a repost of anything but a public note, unless it stays
 *  where the original is. Here for the same reason: every repost passes. */
function assertRepostOfPublicNote({ kind, tags, content }: UnsignedEvent): void {
  if ((kind === 6 || kind === 16) && !keepsGatesOfOriginal({ tags, content })) {
    throw new Error("Only public notes can be reposted.");
  }
}

/** Sign with the logged-in account or with `opts.signer`; nothing is sent. */
export async function signWith(unsigned: UnsignedEvent, opts?: SignOptions): Promise<NostrEvent> {
  assertSealedForEncryptedSpace(unsigned);
  assertRepostOfPublicNote(unsigned);
  if (opts?.signer) return opts.signer.signEvent(unsigned);
  const signer = getSigner();
  if (!signer) throw new Error("No signer available");
  const timeoutMs = getSignerTimeoutMs(unsigned.kind);
  if (!needsBunkerApproval(unsigned.kind)) {
    return signingQueue.enqueue(() => signer.signEvent(unsigned), timeoutMs);
  }
  // A NIP-46 bunker asks the user about this kind (nip46Perms.ts): wait in
  // the approval lane so background signing carries on meanwhile, and point
  // the user at their signer if the answer doesn't come right away.
  const cancelHint = hintBunkerApproval(unsigned.kind);
  try {
    return await approvalSigningQueue.enqueue(() => signer.signEvent(unsigned), timeoutMs);
  } finally {
    cancelHint();
  }
}

/** Sign with the logged-in account (through the signing queue), no publish. */
export async function signWithAccount(unsigned: UnsignedEvent): Promise<NostrEvent> {
  return signWith(unsigned);
}

/** Forget a version that only this computer has. */
export async function forgetLocally(eventId: string): Promise<void> {
  await deleteEvent(eventId);
  await removeLocalEventId(eventId);
}

/** The draft of a release that `event` is a newer version of. */
function draftBehind(event: UnsignedEvent): string | undefined {
  const { tracks, albums } = store.getState().music;
  const release = tracks[addressOf(event)] ?? albums[addressOf(event)];
  return release?.visibility === "local" ? release.eventId : undefined;
}

/** Sign and publish an event to write relays */
export async function signAndPublish(
  unsigned: UnsignedEvent,
  targetRelays?: string[],
  opts?: PublishOptions,
): Promise<NostrEvent> {
  // A release kept on this computer stays here, whatever it was that changed it.
  if (visibilityOf(unsigned.tags) === "local") return signAndSaveLocally(unsigned, opts);
  return publishSigned(await signWith(unsigned, opts), targetRelays, opts);
}

/** The second half of signAndPublish, for when something has to happen between
 *  signing an event and sending it. */
export async function publishSigned(
  signed: NostrEvent,
  targetRelays?: string[],
  opts?: Pick<PublishOptions, "notify">,
): Promise<NostrEvent> {
  const draft = draftBehind(signed);
  const targets = targetsFor(signed.kind, signed.tags, targetRelays);
  awaitNewVerdict(signed.id);
  const sentTo = relayManager.publish(signed, targets);

  // Durability backstop: record before/independent of the relay result so a relay
  // drop or refresh can't lose the publish. Fire-and-forget — never blocks the
  // send. The first relay OK clears the row; un-acked rows replay on reconnect
  // and next launch (audit #34).
  publishOutbox.record(signed, targets);

  // A copy for the people it names. Only of what goes to the default relays:
  // an event for named relays or a space, or a private one, stays there, and
  // so does the deletion of one.
  const notify = opts?.notify ?? (ADDRESSED_KINDS.has(signed.kind) ? signed.tags : []);
  if (!targets && !isGatedTags(notify) && notify.some((t) => t[0] === "p")) {
    void import("./inboxRelays").then((m) => m.sendToInboxes(signed, notify)).catch(() => {});
  }

  if (sentTo === 0) {
    console.warn("[publish] event sent to 0 relays", {
      kind: signed.kind,
      id: signed.id,
      targetRelays: targets,
    });
  }

  // Persist to IndexedDB so events survive page refresh. It is out by now, so
  // a full disk must not make it look unsent: it would be sent a second time.
  await putEvent(signed).catch(() => {});

  // Process locally so the event appears in Redux immediately
  // (dedup will prevent double-processing when it bounces back from relays)
  await processIncomingEvent(signed, "local");
  // The space it was posted in may have refused it by now.
  takeBackIfRefused(signed);
  if (draft) await forgetLocally(draft).catch(() => {});

  return signed;
}

/** Sign an event and save it locally without publishing to relays */
export async function signAndSaveLocally(
  unsigned: UnsignedEvent,
  opts?: SignOptions,
): Promise<NostrEvent> {
  return saveSigned(await signWith(unsigned, opts));
}

/** The second half of signAndSaveLocally. */
export async function saveSigned(signed: NostrEvent): Promise<NostrEvent> {
  const draft = draftBehind(signed);

  // Track as a local-only event. Before the event itself, so there is never a
  // moment when the cache upkeep could take it for one that relays have too.
  await addLocalEventId(signed.id);

  // Persist to IndexedDB
  await putEvent(signed);

  // Process through the pipeline so it shows up in Redux immediately
  await processIncomingEvent(signed, "local");
  if (draft) await forgetLocally(draft).catch(() => {});

  return signed;
}

/** Publish an already-signed event to relays (e.g. a copy for one more relay) */
export async function publishExisting(
  event: NostrEvent,
  targetRelays?: string[],
): Promise<void> {
  relayManager.publish(event, targetsFor(event.kind, event.tags, targetRelays));
}
