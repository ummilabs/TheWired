import { store } from "@/store";
import { signAndPublish } from "@/lib/nostr/publish";
import type { MusicTrack } from "@/types/music";
import { projectRefFor } from "./releaseListing";
import { signerForRelease } from "./sharedKey/ownership";
import { NO_PROJECT_KEY_MESSAGE, buildTrackVersion, trackParamsFrom } from "./sharedKey/releaseEdit";

/** Publish a track that was kept on this computer. It is a new version: the
 *  draft says that it is local, and is dated when it was made. */
export async function publishDraft(track: MusicTrack): Promise<void> {
  const author = await signerForRelease(track.pubkey);
  if (!author) throw new Error(NO_PROJECT_KEY_MESSAGE);
  const current = trackParamsFrom(track);
  if (!current) throw new Error("This track has no audio to publish.");
  const everyone = { visibility: "public" as const, spaceIds: [] };
  const albumRef = projectRefFor(everyone, current.albumRef, store.getState().music.albums);
  const unsigned = await buildTrackVersion(author, track, { ...current, ...everyone, albumRef });
  await signAndPublish(unsigned, undefined, { signer: author.signer });
}
