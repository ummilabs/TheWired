import type { MusicAlbum, MusicTrack } from "@/types/music";
import type { UnsignedEvent } from "@/types/nostr";
import { signAndPublish } from "@/lib/nostr/publish";
import { signerForRelease, type ReleaseSigner } from "./sharedKey/ownership";
import { albumParamsFrom, buildAlbumVersion, buildTrackVersion, trackParamsFrom } from "./sharedKey/releaseEdit";
import { spacePublishRelaysForAll } from "./spacePublish";

/** Send a new version of `item` to where `item` already is. */
export async function publishVersion(
  author: ReleaseSigner,
  item: MusicTrack | MusicAlbum,
  unsigned: UnsignedEvent,
): Promise<void> {
  const relays = item.visibility === "space" ? await spacePublishRelaysForAll(item.spaceIds) : undefined;
  await signAndPublish(unsigned, relays, { signer: author.signer });
}

/** Take a track out of a project's list, if the project is mine to republish. */
export async function takeOffProject(project: MusicAlbum, trackAddress: string): Promise<void> {
  const author = await signerForRelease(project.pubkey);
  if (!author) return;
  await publishVersion(author, project, await buildAlbumVersion(author, project, {
    ...albumParamsFrom(project),
    trackRefs: project.trackRefs.filter((ref) => ref !== trackAddress),
  }));
}

/** Publish a track without the project it names, if the track is mine to
 *  republish. The project goes on listing it. */
export async function stopNamingProject(track: MusicTrack): Promise<void> {
  const author = await signerForRelease(track.pubkey);
  const current = trackParamsFrom(track);
  if (!author || !current) return;
  await publishVersion(author, track, await buildTrackVersion(author, track, { ...current, albumRef: undefined }));
}
