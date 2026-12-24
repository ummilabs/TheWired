import type { AnnotationLabel, MusicAlbum, MusicAnnotation, MusicTrack } from "@/types/music";
import { store } from "@/store";
import { removeAnnotation } from "@/store/slices/musicSlice";
import { buildDeletionEvent } from "@/lib/nostr/eventBuilder";
import { signAndPublish, signAndSaveLocally } from "@/lib/nostr/publish";
import { resolvePublishTargets } from "@/lib/nostr/gatedTargets";
import { relayManager } from "@/lib/nostr/relayManager";
import { deleteAddressableEvent, deleteEvent } from "@/lib/db/eventStore";
import { getLocalEventIds, removeLocalEventId } from "@/lib/db/musicStore";
import { buildAnnotationEvent } from "./musicEventBuilder";
import { grantedPubkeys, type ReleasePeople } from "./releaseAccess";

/**
 * Who a note on a release can be for:
 * - `public`: anyone. Only on a public release, since a note names the release
 *   it is about and often says what is in it.
 * - `release`: whoever the release itself is for.
 * - `space`: the members of one space.
 * - `me`: nobody else. The note is kept on this device and never sent.
 */
export type NoteAudience = "public" | "release" | "space" | "me";

type Release = ReleasePeople & Pick<MusicTrack | MusicAlbum, "visibility" | "spaceIds" | "channelId">;

/** The audiences a note on `release` can have, the usual one first. */
export function noteAudiences(release: Pick<Release, "visibility"> | undefined, hasSpaces: boolean): NoteAudience[] {
  if (!release || release.visibility === "local") return ["me"];
  if (release.visibility !== "public") return ["release", "me"];
  return hasSpaces ? ["public", "space", "me"] : ["public", "me"];
}

type NoteScope = Pick<MusicAnnotation, "isPrivate" | "viewers" | "spaceIds" | "channelId">;

/** The scope of a note for whoever `release` is for. A relay takes a note for
 *  several spaces only from a member of all of them, so it names the ones I am
 *  in; without any, it is for the people named on the release. The release's
 *  channel goes along, since not every member may be able to open it. It is one
 *  of the first space's, and another space would hide a note that names it. */
export function releaseNoteScope(release: Release, mySpaces: readonly { id: string }[]): NoteScope {
  const spaceIds = (release.spaceIds ?? []).filter((id) => mySpaces.some((space) => space.id === id));
  if (release.visibility === "space" && spaceIds.length > 0) {
    const channelId = spaceIds[0] === release.spaceIds[0] ? release.channelId : undefined;
    return { isPrivate: false, spaceIds, channelId };
  }
  return { isPrivate: true, viewers: [release.pubkey, ...grantedPubkeys(release)] };
}

export interface NoteDraft {
  targetRef: string;
  content: string;
  label?: AnnotationLabel;
  customLabel?: string;
  audience: NoteAudience;
  /** The space, for the `space` audience. */
  spaceId: string | null;
}

export async function postNote(me: string, draft: NoteDraft): Promise<void> {
  const { music, spaces } = store.getState();
  const release = music.tracks[draft.targetRef] ?? music.albums[draft.targetRef];
  // The release may have changed its audience while the note was being written.
  if (!noteAudiences(release, true).includes(draft.audience)) {
    throw new Error("Who can see this release has changed. Choose who the note is for again.");
  }
  let scope: NoteScope = { isPrivate: draft.audience === "me" };
  if (draft.audience === "release") scope = releaseNoteScope(release, spaces.list);
  else if (draft.audience === "space" && draft.spaceId) scope.spaceIds = [draft.spaceId];
  const unsigned = buildAnnotationEvent(me, {
    annotationId: crypto.randomUUID().slice(0, 12),
    targetRef: draft.targetRef,
    content: draft.content,
    label: draft.label,
    customLabel: draft.customLabel,
    ...scope,
  });
  await (draft.audience === "me" ? signAndSaveLocally(unsigned) : signAndPublish(unsigned));
}

async function isOnThisDeviceOnly(note: MusicAnnotation): Promise<boolean> {
  return (await getLocalEventIds()).has(note.eventId);
}

/** Pin or unpin one of my notes. A note kept on this device stays there. */
export async function setNotePinned(me: string, note: MusicAnnotation, pinned: boolean): Promise<void> {
  const unsigned = buildAnnotationEvent(me, {
    annotationId: note.addressableId.split(":").slice(2).join(":").replace(/^ann:/, ""),
    targetRef: note.targetRef,
    content: note.content,
    label: note.label,
    customLabel: note.customLabel,
    isPrivate: note.isPrivate,
    viewers: note.viewers,
    spaceIds: note.spaceIds,
    channelId: note.channelId,
    isPinned: pinned,
  });
  if (await isOnThisDeviceOnly(note)) {
    await signAndSaveLocally(unsigned);
    await deleteEvent(note.eventId);
    await removeLocalEventId(note.eventId);
  } else {
    await signAndPublish(unsigned);
  }
}

/** Delete one of my notes: from this device, and from the relays it went to. */
export async function deleteNote(me: string, note: MusicAnnotation): Promise<void> {
  store.dispatch(removeAnnotation({ targetRef: note.targetRef, addressableId: note.addressableId }));
  if (await isOnThisDeviceOnly(note)) {
    const [kind, author, ...d] = note.addressableId.split(":");
    await deleteAddressableEvent(Number(kind), author, d.join(":"));
    await removeLocalEventId(note.eventId);
    return;
  }
  // The deletion doesn't say who the note was for, so where it goes is read
  // from the note.
  const scope = note.isPrivate ? [["visibility", "private"]] : (note.spaceIds ?? []).map((id) => ["h", id]);
  const relays = resolvePublishTargets(scope, undefined, store.getState().spaces.list);
  relays?.forEach((url) => relayManager.connect(url, "read+write"));
  await signAndPublish(buildDeletionEvent(me, { addressableIds: [note.addressableId] }), relays);
}
