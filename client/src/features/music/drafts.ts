import { store } from "@/store";
import { signAndPublish, signAndSaveLocally } from "@/lib/nostr/publish";
import type { MusicTrack } from "@/types/music";
import { EVENT_KINDS, type UnsignedEvent } from "@/types/nostr";
import { parseAlbumEvent } from "./albumParser";
import { fileLists, filesStillUsed, storedVersions } from "./releaseFiles";
import { projectRefFor } from "./releaseListing";
import { addressOf } from "./sharedKey/members";
import { signerForRelease, type ReleaseSigner } from "./sharedKey/ownership";
import { NO_PROJECT_KEY_MESSAGE, buildTrackVersion, trackParamsFrom } from "./sharedKey/releaseEdit";
import { parseTrackEvent } from "./trackParser";
import { takeDown } from "./useDeleteMusic";

/** Publish a track that was kept on this computer. It is a new version: the
 *  draft says that it is local, and is dated when it was made. */
export async function publishDraft(track: MusicTrack): Promise<void> {
  const author = await signerForRelease(track.pubkey);
  if (!author) throw new Error(NO_PROJECT_KEY_MESSAGE);
  const current = trackParamsFrom(track);
  if (!current) throw new Error("This track has no audio to publish.");
  const everyone = { visibility: "public" as const, spaceIds: [] };
  const albumRef = projectRefFor(everyone, current.albumRef, store.getState().music.albums, track);
  const unsigned = await buildTrackVersion(author, track, { ...current, ...everyone, albumRef });
  await signAndPublish(unsigned, undefined, { signer: author.signer });
}

function parsed(version: UnsignedEvent) {
  const event = { ...version, id: "", sig: "" };
  return version.kind === EVENT_KINDS.MUSIC_ALBUM ? parseAlbumEvent(event) : parseTrackEvent(event);
}

/** Save new versions of releases on this computer only. What is published at
 *  their addresses is taken down, or it would stay up unseen: the newer draft
 *  covers it here. */
export async function keepOnlyHere(versions: readonly UnsignedEvent[], author: ReleaseSigner): Promise<void> {
  const { tracks, albums } = store.getState().music;
  const published = versions
    .flatMap((version) => tracks[addressOf(version)] ?? albums[addressOf(version)] ?? [])
    .filter((release) => release.visibility !== "local");
  if (published.length > 0) {
    try {
      const stored = await storedVersions();
      const used = await filesStillUsed(published, stored);
      // The drafts go on using their files.
      for (const version of versions) {
        const { files } = await fileLists(parsed(version), [], new Set());
        for (const sha of files) used?.add(sha);
      }
      await takeDown(published, author, stored, used, versions);
    } catch (err) {
      console.error("[music] Couldn't take down a published version:", err);
      throw new Error("Couldn't take down what is published. Try again in a moment.");
    }
  }
  const saved = new Set(published.map((release) => release.addressableId));
  for (const version of versions) {
    if (!saved.has(addressOf(version))) await signAndSaveLocally(version, { signer: author.signer });
  }
}
