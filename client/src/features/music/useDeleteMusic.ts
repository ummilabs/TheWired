import { useState, useCallback } from "react";
import { store } from "@/store";
import { removeTrack, removeAlbum } from "@/store/slices/musicSlice";
import { forgetLocally } from "@/lib/nostr/publish";
import { deleteAddressableEvent } from "@/lib/db/eventStore";
import { getLocalEventIds, persistMusicLibraryFrom } from "@/lib/db/musicStore";
import { deleteMusic } from "@/lib/api/deleteMusic";
import { removeCachedAudio } from "@/lib/db/audioCache";
import type { MusicTrack, MusicAlbum } from "@/types/music";
import type { NostrEvent } from "@/types/nostr";
import { MAX_TARGETS, homesOf, sendDeletions, signDeletion } from "./releaseDeletion";
import { fileLists, filesStillUsed, isAlbum, storedVersions, type Release } from "./releaseFiles";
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
 */
async function takeDown(
  releases: Release[],
  author: ReleaseSigner,
  stored: NostrEvent[],
  used: Set<string> | null,
): Promise<void> {
  const auth = { signer: author.signer };
  for (const batch of deletionBatches(releases)) {
    const deletions = await signDeletion(batch.releases, batch.relays, stored, auth);
    for (const release of batch.releases) {
      const slug = release.addressableId.split(":").slice(2).join(":");
      const lists = await fileLists(release, stored, used);
      await deleteMusic(isAlbum(release) ? "album" : "track", author.pubkey, slug, auth, lists);
    }
    await sendDeletions(deletions);
    for (const release of batch.releases) await forgetHere(release);
  }
}

/** Delete releases, all by one author: from our server and the relays if they
 *  were published, and here. */
export async function deleteReleases(releases: Release[]): Promise<void> {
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
