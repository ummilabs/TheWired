import { useState, useCallback } from "react";
import { store } from "@/store";
import { removeTrack, removeAlbum } from "@/store/slices/musicSlice";
import { forgetLocally, saveSigned, signWith } from "@/lib/nostr/publish";
import { deleteAddressableEvent } from "@/lib/db/eventStore";
import { getLocalEventIds, persistMusicLibraryFrom } from "@/lib/db/musicStore";
import { deleteMusic } from "@/lib/api/deleteMusic";
import { removeCachedAudio } from "@/lib/db/audioCache";
import type { MusicTrack, MusicAlbum } from "@/types/music";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import { MAX_TARGETS, homesOf, publishedAmong, sendDeletions, signDeletion } from "./releaseDeletion";
import { fileLists, filesStillUsed, isAlbum, storedVersions, type Release } from "./releaseFiles";
import { addressOf } from "./sharedKey/members";
import { signerForRelease, type ReleaseSigner } from "./sharedKey/ownership";

/** Each release is two targets: its event and its address. */
const RELEASES_PER_DELETION = MAX_TARGETS / 2;

/** Releases that are on the same relays. */
interface Batch {
  relays: string[];
  releases: Release[];
}

/** What each kind 5 names. The last release stays last. It is the project whose
 *  panel shows an error, and from which the rest can be deleted. */
function deletionBatches(releases: Release[]): Batch[] {
  const batches: Batch[] = [];
  for (const release of releases) {
    const relays = homesOf(release);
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

/**
 * Take published releases down, in an order that leaves nothing behind:
 *
 *  1. Sign the kind 5s. A signer that refuses has then changed nothing.
 *  2. Delete on our server. It finds a release's files through our relay's copy
 *     of the release, and the kind 5 removes that copy.
 *  3. Tell the relays.
 *  4. Forget the release here.
 *
 * A failure at step 2 throws before anything is sent. What is left is still
 * here to try again, and a release the server has already deleted passes.
 *
 * A release with a new version in `drafts` is not forgotten: it stays on this
 * computer as that draft.
 */
export async function takeDown(
  releases: Release[],
  author: ReleaseSigner,
  stored: NostrEvent[],
  used: Set<string> | null,
  drafts: readonly UnsignedEvent[] = [],
): Promise<void> {
  const auth = { signer: author.signer };
  for (const batch of deletionBatches(releases)) {
    const deletions = await signDeletion(batch.releases, batch.relays, stored, auth);
    // A kind 5 covers every version up to its own date.
    const after = Math.max(...deletions.map(({ event }) => event.created_at)) + 1;
    const addresses = new Set(batch.releases.map((r) => r.addressableId));
    const staying: NostrEvent[] = [];
    for (const draft of drafts.filter((d) => addresses.has(addressOf(d)))) {
      staying.push(await signWith({ ...draft, created_at: Math.max(draft.created_at, after) }, auth));
      addresses.delete(addressOf(draft));
    }
    for (const release of batch.releases) {
      const slug = release.addressableId.split(":").slice(2).join(":");
      const lists = await fileLists(release, stored, used);
      await deleteMusic(isAlbum(release) ? "album" : "track", author.pubkey, slug, auth, lists);
    }
    // Before the kind 5: that removes a release here which has no newer version.
    for (const draft of staying) await saveSigned(draft);
    await sendDeletions(deletions);
    for (const release of batch.releases) {
      if (addresses.has(release.addressableId)) await forgetHere(release);
    }
  }
}

/** Delete releases, all by one author: from our server and the relays if they
 *  were published, and here. */
export async function deleteReleases(releases: Release[]): Promise<void> {
  const draftIds = await getLocalEventIds();
  const drafts = releases.filter((r) => draftIds.has(r.eventId));
  const stored = await storedVersions();
  // Nobody is told about a draft, unless a relay still has a version of it that
  // was published before.
  const known = await publishedAmong(drafts, stored.filter((event) => !draftIds.has(event.id)));
  try {
    const published = releases.filter((r) => !drafts.includes(r) || known.includes(r));
    if (published.length > 0) {
      // My account's releases, or a shared project's (signed by its key).
      const author = await signerForRelease(published[0].pubkey);
      if (!author) throw new Error("no key for this release");
      await takeDown(published, author, stored, await filesStillUsed(releases, stored));
    }
    for (const draft of drafts) {
      await forgetLocally(draft.eventId);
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
