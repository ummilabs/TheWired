import { useState, useCallback } from "react";
import { parseBlobUrl } from "@ishtarservices/core";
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
import { signerForRelease, type ReleaseSigner } from "./sharedKey/ownership";

type Release = MusicTrack | MusicAlbum;

/** Releases one kind 5 names: each is two targets (its event and its address),
 *  and our relay refuses a deletion with more than 100. */
const RELEASES_PER_DELETION = 50;

/** Addresses the server said once had a public version. After a failure it is
 *  asked about them again, and then it no longer knows. */
const oncePublic = new Set<string>();

const isAlbum = (release: Release): release is MusicAlbum => "trackRefs" in release;

/** Hashes of the stored files a release plays and shows. */
function filesOf(release: Release): string[] {
  const variants = isAlbum(release) ? [] : release.variants;
  const urls = [release.imageUrl, ...variants.map((v) => v.url)];
  return [...variants.map((v) => v.hash), ...urls.map((url) => url && parseBlobUrl(url)?.sha256)].filter(
    (sha): sha is string => !!sha && /^[0-9a-f]{64}$/.test(sha),
  );
}

/** Files that the releases which stay still use. Our server looks for itself,
 *  but it cannot see a draft on this computer, what is inside a private
 *  release, or a release that is only on a space's own relay. */
function filesStillUsed(going: Release[]): Set<string> {
  const { tracks, albums } = store.getState().music;
  const addresses = new Set(going.map((r) => r.addressableId));
  return new Set(
    [...Object.values(tracks), ...Object.values(albums)]
      .filter((r) => !addresses.has(r.addressableId))
      .flatMap(filesOf),
  );
}

/** The relays that hold a private or space release; undefined for a public
 *  one, which went to the usual write relays. */
function gatedRelaysOf(release: Release): string[] | undefined {
  const tags = release.spaceIds.map((id) => ["h", id]);
  if (release.visibility === "private") tags.push(["visibility", "private"]);
  return resolvePublishTargets(tags, undefined, store.getState().spaces.list);
}

/** What each kind 5 names: releases that are on the same relays. The last
 *  release stays last. It is the project whose panel shows an error, and from
 *  which the rest can be deleted. */
function deletionBatches(releases: Release[]): { relays: string[] | undefined; releases: Release[] }[] {
  const batches: { relays: string[] | undefined; releases: Release[] }[] = [];
  for (const release of releases) {
    const relays = gatedRelaysOf(release);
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
 *  1. Sign the kind 5. A signer that refuses has then changed nothing.
 *  2. Delete on our server. It finds a release's files through our relay's copy
 *     of the release, and the kind 5 removes that copy.
 *  3. Tell the relays. Only those that have the release: its address is made
 *     from its title, so a private one must not reach the public relays, unless
 *     an earlier version of it was public.
 *
 * A failure at step 2 throws before anything is sent. What is left is still
 * here to try again, and a release the server has already deleted passes.
 */
async function takeDown(releases: Release[], author: ReleaseSigner, keep: Set<string>): Promise<void> {
  const auth = { signer: author.signer };
  const signDeletion = (named: Release[]) =>
    signWith(
      buildDeletionEvent(author.pubkey, {
        eventIds: named.map((r) => r.eventId),
        addressableIds: named.map((r) => r.addressableId),
      }),
      auth,
    );

  for (const batch of deletionBatches(releases)) {
    const deletion = await signDeletion(batch.releases);

    for (const release of batch.releases) {
      const slug = release.addressableId.split(":").slice(2).join(":");
      const kept = [...new Set(filesOf(release))].filter((sha) => keep.has(sha));
      const wasPublic = await deleteMusic(isAlbum(release) ? "album" : "track", author.pubkey, slug, auth, kept);
      if (wasPublic) oncePublic.add(release.addressableId);
    }

    const messages = [{ deletion, relays: batch.relays }];
    if (batch.relays) {
      const exposed = batch.releases.filter((r) => oncePublic.has(r.addressableId));
      const writeRelays = relayManager.getWriteRelays().map((c) => c.url);
      if (exposed.length === batch.releases.length) {
        messages[0].relays = [...new Set([...batch.relays, ...writeRelays])];
      } else if (exposed.length > 0) {
        // The deletion above names the others too, so these get one of their
        // own. It is signed before anything is sent: a refusal can be retried.
        messages.push({ deletion: await signDeletion(exposed), relays: writeRelays });
      }
      for (const url of batch.relays) relayManager.connect(url, "read+write");
    }
    for (const message of messages) await publishSigned(message.deletion, message.relays);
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
      await takeDown(published, author, filesStillUsed(releases));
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
