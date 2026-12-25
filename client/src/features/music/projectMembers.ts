import { store } from "@/store";
import type { MusicAlbum } from "@/types/music";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import { signAndPublish } from "@/lib/nostr/publish";
import { nip44Decrypt, nip44Encrypt } from "@/lib/nostr/nip44";
import { ownedChildTrackRefs, planAddMember, planRemoveMember, spaceIdsOf } from "./accessGrant";
import { isKnownSpaceMember } from "./listenRequestActions";
import { listenRequestActions } from "./listenRequests";
import { isSharedRelease } from "./sharedKey/members";
import { signerForRelease } from "./sharedKey/ownership";
import { NO_PROJECT_KEY_MESSAGE } from "./sharedKey/releaseEdit";
import { spacePublishRelaysForAll } from "./spacePublish";

/**
 * The Members panel of a project: put someone on it, or take them off. Works
 * on the newest published events, not on what this app parsed from them, so
 * nothing else about the project or its tracks changes.
 */
async function republish(
  album: MusicAlbum,
  plan: (project: NostrEvent, childTracks: NostrEvent[]) => UnsignedEvent[] | Promise<UnsignedEvent[]>,
): Promise<void> {
  const author = await signerForRelease(album.pubkey);
  if (!author) {
    throw new Error(isSharedRelease(album) ? NO_PROJECT_KEY_MESSAGE : "Only the owner can change who is on this project.");
  }
  const latest = (ref: string) => listenRequestActions.latestOwnEvent(store.getState(), ref);
  const project = await latest(album.addressableId);
  if (!project) throw new Error("Couldn't load this project to update it. Try again in a moment.");
  const childTracks = (await Promise.all(ownedChildTrackRefs(project).map(latest))).filter((ev) => ev !== null);

  for (const unsigned of await plan(project, childTracks)) {
    await signAndPublish(unsigned, await spacePublishRelaysForAll(spaceIdsOf(unsigned)), { signer: author.signer });
  }
}

export function addProjectMember(album: MusicAlbum, pubkey: string): Promise<void> {
  return republish(album, (project, childTracks) =>
    planAddMember({
      project,
      pubkey,
      childTracks,
      isSpaceMember: (ids) => isKnownSpaceMember(store.getState(), ids, pubkey),
      crypto: {
        decryptSelf: (ciphertext) => nip44Decrypt(album.pubkey, ciphertext),
        encryptFor: (recipient, plaintext) => nip44Encrypt(recipient, plaintext),
      },
    }),
  );
}

export function removeProjectMember(album: MusicAlbum, pubkey: string): Promise<void> {
  return republish(album, (project, childTracks) => planRemoveMember({ project, pubkey, childTracks }));
}
