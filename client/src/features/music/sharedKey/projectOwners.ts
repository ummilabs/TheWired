// Adding a co-owner to a shared project (soot docs/collab-shared-key.md §1-2):
// declare them with an `owner` tag on the project AND on every track the
// project key signed, then send them the key. Gating is per event, so on a
// private project an owner missing from a track's tags couldn't read it.

import type { MusicAlbum, MusicMember, MusicTrack } from "@/types/music";
import { signAndPublish } from "@/lib/nostr/publish";
import { buildAlbumEvent, buildTrackEvent } from "../musicEventBuilder";
import { signerForRelease } from "./ownership";
import { NO_PROJECT_KEY_MESSAGE, albumParamsFrom, joinedMembers, trackParamsFrom } from "./releaseEdit";
import { shareHeldProjectKey } from "./projectKeySender";

export async function addProjectOwner(
  album: MusicAlbum,
  tracks: Readonly<Record<string, MusicTrack>>,
  owner: string,
): Promise<void> {
  const author = await signerForRelease(album.pubkey);
  if (!author?.signer) throw new Error(NO_PROJECT_KEY_MESSAGE);
  const auth = { signer: author.signer };
  const added: MusicMember[] = [{ pubkey: owner, role: "owner" }];

  if (!(album.owners ?? []).includes(owner)) {
    const params = albumParamsFrom(album);
    await signAndPublish(
      buildAlbumEvent(album.pubkey, { ...params, members: joinedMembers(params.members, added) }),
      undefined,
      auth,
    );
  }

  // Keyless contributors' tracks keep their own authors and tags.
  for (const ref of album.trackRefs) {
    const track = tracks[ref];
    if (!track || track.pubkey !== album.pubkey || (track.owners ?? []).includes(owner)) continue;
    const params = trackParamsFrom(track);
    if (!params) continue;
    await signAndPublish(
      buildTrackEvent(track.pubkey, { ...params, members: joinedMembers(params.members, added) }),
      undefined,
      auth,
    );
  }

  await shareHeldProjectKey(album.pubkey, owner);
}
