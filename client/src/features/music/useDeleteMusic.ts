import { useState, useCallback } from "react";
import { store } from "@/store";
import { removeTrack, removeAlbum } from "@/store/slices/musicSlice";
import { buildDeletionEvent } from "@/lib/nostr/eventBuilder";
import { resolvePublishTargets } from "@/lib/nostr/gatedTargets";
import { publishSigned, signWith } from "@/lib/nostr/publish";
import { relayManager } from "@/lib/nostr/relayManager";
import { deleteEvent, deleteAddressableEvent } from "@/lib/db/eventStore";
import { removeLocalEventId, getLocalEventIds, persistMusicLibraryFrom } from "@/lib/db/musicStore";
import { deleteMusic } from "@/lib/api/deleteMusic";
import { removeCachedAudio } from "@/lib/db/audioCache";
import type { MusicTrack, MusicAlbum } from "@/types/music";
import type { NostrEvent } from "@/types/nostr";
import { fileLists, filesStillUsed, isAlbum, storedVersions, type Release } from "./releaseFiles";
import { addressOf } from "./sharedKey/members";
import { signerForRelease, type ReleaseSigner } from "./sharedKey/ownership";

/** Our relay refuses a kind 5 with more targets than this. */
const MAX_TARGETS = 100;
/** Each release is two of them: its event and its address. */
const RELEASES_PER_DELETION = MAX_TARGETS / 2;

/** Addresses the server said once had a public version. After a failure it is
 *  asked about them again, and then it no longer knows. */
const oncePublic = new Set<string>();

/** Releases that are on the same relays: undefined for the usual write relays. */
interface Batch {
  relays: string[] | undefined;
  releases: Release[];
}

/** The relays that a private or space release with these tags goes to;
 *  undefined for a public one, which goes to the usual write relays. */
const gatedRelays = (tags: string[][]) => resolvePublishTargets(tags, undefined, store.getState().spaces.list);

function relaysOf(release: Release): string[] | undefined {
  const tags = release.spaceIds.map((id) => ["h", id]);
  if (release.visibility === "private") tags.push(["visibility", "private"]);
  return gatedRelays(tags);
}

/** What each kind 5 names. The last release stays last. It is the project whose
 *  panel shows an error, and from which the rest can be deleted. */
function deletionBatches(releases: Release[]): Batch[] {
  const batches: Batch[] = [];
  for (const release of releases) {
    const relays = relaysOf(release);
    const open = batches.find(
      (b) => String(b.relays) === String(relays) && b.releases.length < RELEASES_PER_DELETION,
    );
    if (open) open.releases.push(release);
    else batches.push({ relays, releases: [release] });
  }
  const last = releases[releases.length - 1];
  return batches.sort((a, b) => Number(a.releases.includes(last)) - Number(b.releases.includes(last)));
}

/** Drop every stored version of a release here (an edited one has several). */
async function forgetHere(release: Release): Promise<void> {
  const [kind, pubkey, ...d] = release.addressableId.split(":");
  await deleteAddressableEvent(Number(kind), pubkey, d.join(":")).catch(() => {});
  if (isAlbum(release)) {
    store.dispatch(removeAlbum(release.addressableId));
  } else {
    removeCachedAudio(release.addressableId).catch(() => {});
    store.dispatch(removeTrack(release.addressableId));
  }
}

type SignDeletion = (eventIds: string[], addressableIds: string[]) => Promise<NostrEvent>;

/**
 * Tell the relays that releases are deleted. `deletion` names their addresses,
 * which are made from the titles, so for private releases it goes only to the
 * relays that have them. The other relays can still hold an earlier version,
 * from when a release was public or in another space. They are told event ids,
 * which give nothing away, and only the addresses that were public once.
 */
async function tellRelays(
  { relays, releases }: Batch,
  deletion: NostrEvent,
  stored: NostrEvent[],
  sign: SignDeletion,
): Promise<void> {
  const addresses = releases.map((r) => r.addressableId);
  const versions = stored.filter((event) => addresses.includes(addressOf(event)));
  const homes = versions.flatMap((v) => gatedRelays(v.tags) ?? []);
  const usual = relayManager.getWriteRelays().map((c) => c.url);
  const informed = new Set(relays ?? usual);
  const others = [...new Set([...usual, ...homes])].filter((url) => !informed.has(url));

  const messages = [{ deletion, relays }];
  if (others.length > 0) {
    const exposed = addresses.filter((address) => oncePublic.has(address));
    if (!relays || exposed.length === addresses.length) {
      messages[0].relays = [...informed, ...others];
    } else {
      const ids = new Set([...releases.map((r) => r.eventId), ...versions.map((v) => v.id)]);
      // Signed before anything is sent: a refusal can be tried again.
      const rest = await sign([...ids].slice(0, MAX_TARGETS - exposed.length), exposed);
      messages.push({ deletion: rest, relays: others });
    }
  }
  for (const url of [...(relays ?? []), ...homes]) relayManager.connect(url, "read+write");
  for (const message of messages) await publishSigned(message.deletion, message.relays);
}

/**
 * Take published releases down, in an order that leaves nothing behind:
 *
 *  1. Sign the kind 5. A signer that refuses has then changed nothing.
 *  2. Delete on our server. It finds a release's files through our relay's copy
 *     of the release, and the kind 5 removes that copy.
 *  3. Tell the relays.
 *  4. Forget the release here.
 *
 * A failure at step 2 throws before anything is sent. What is left is still
 * here to try again, and a release the server has already deleted passes.
 */
async function takeDown(
  releases: Release[],
  author: ReleaseSigner,
  stored: NostrEvent[],
  used: Set<string> | null,
): Promise<void> {
  const auth = { signer: author.signer };
  for (const batch of deletionBatches(releases)) {
    const addresses = batch.releases.map((r) => r.addressableId);
    const kinds = addresses.map((address) => address.split(":")[0]);
    const sign: SignDeletion = (eventIds, addressableIds) =>
      signWith(buildDeletionEvent(author.pubkey, { eventIds, addressableIds }, undefined, kinds), auth);

    const deletion = await sign(
      batch.releases.map((r) => r.eventId),
      addresses,
    );
    for (const release of batch.releases) {
      const slug = release.addressableId.split(":").slice(2).join(":");
      const lists = await fileLists(release, stored, used);
      const wasPublic = await deleteMusic(isAlbum(release) ? "album" : "track", author.pubkey, slug, auth, lists);
      if (wasPublic) oncePublic.add(release.addressableId);
    }
    await tellRelays(batch, deletion, stored, sign);
    for (const release of batch.releases) await forgetHere(release);
  }
}

async function deleteReleases(releases: Release[]): Promise<void> {
  const draftIds = await getLocalEventIds();
  const isDraft = (release: Release) => draftIds.has(release.eventId);
  try {
    const published = releases.filter((r) => !isDraft(r));
    if (published.length > 0) {
      // My account's releases, or a shared project's (signed by its key).
      const author = await signerForRelease(published[0].pubkey);
      if (!author) throw new Error("no key for this release");
      const stored = await storedVersions();
      await takeDown(published, author, stored, await filesStillUsed(releases, stored));
    }
    // A draft was never sent anywhere, so nobody is told about it.
    for (const draft of releases.filter(isDraft)) {
      await deleteEvent(draft.eventId);
      await removeLocalEventId(draft.eventId);
      await forgetHere(draft);
    }
  } finally {
    persistMusicLibraryFrom(store.getState()).catch((err) =>
      console.error("[music] Failed to persist library after delete:", err),
    );
  }
}

/** A project's own tracks, as far as they are known here. */
function tracksOf(album: MusicAlbum): MusicTrack[] {
  const { tracks, tracksByAlbum } = store.getState().music;
  const refs = new Set([...(tracksByAlbum[album.addressableId] ?? []), ...album.trackRefs]);
  return [...refs].map((ref) => tracks[ref]).filter((track) => track?.pubkey === album.pubkey);
}

/** `deleteTrack` and `deleteAlbum` resolve to true when all of it is gone;
 *  otherwise `deleteError` says so, and what is left can be deleted again. */
export function useDeleteMusic() {
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const run = useCallback(async (releases: Release[]): Promise<boolean> => {
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteReleases(releases);
      return true;
    } catch (err) {
      console.error("[music] Delete failed:", err);
      setDeleteError(
        releases.length > 1
          ? "Couldn't delete all of it. Try again in a moment to delete the rest."
          : "Couldn't delete it. Try again in a moment.",
      );
      return false;
    } finally {
      setDeleting(false);
    }
  }, []);

  const deleteTrack = useCallback((track: MusicTrack) => run([track]), [run]);
  const deleteAlbum = useCallback(
    (album: MusicAlbum, withTracks = false) => run(withTracks ? [...tracksOf(album), album] : [album]),
    [run],
  );

  return { deleteTrack, deleteAlbum, deleting, deleteError };
}
