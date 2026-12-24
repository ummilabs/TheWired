import { store } from "@/store";
import { setPinnedNotes } from "@/store/slices/identitySlice";
import { APP_RELAY } from "@/lib/nostr/constants";
import { changeOwnList, refuseIfUnknown, sameTags } from "@/lib/nostr/ownListWrite";
import { saveUserState } from "@/lib/db/userStateStore";
import type { NostrEvent } from "@/types/nostr";
import { PIN_LIST_KIND, pinnedIdFromTag, pinnedIdsFromTags } from "./pinList";

/** Writing the pin list (kind 10001). How a list is changed without losing
 *  what another client saved in it: `lib/nostr/ownListWrite`. */

export interface PinOp {
  id: string;
  pin: boolean;
}

/** `ops` applied in order to a list's tags. A pin appends `["e", id, hint]`
 *  unless the list already holds it (its tag, hint and place stay); an unpin
 *  drops every `e` tag for the id. Nothing else changes. */
export function applyPinOps(
  tags: readonly string[][],
  ops: readonly PinOp[],
  relayHint?: string,
): string[][] {
  let out = tags.map((tag) => [...tag]);
  for (const op of ops) {
    const has = out.some((tag) => pinnedIdFromTag(tag) === op.id);
    if (op.pin && !has) {
      out.push(relayHint ? ["e", op.id, relayHint] : ["e", op.id]);
    } else if (!op.pin && has) {
      out = out.filter((tag) => pinnedIdFromTag(tag) !== op.id);
    }
  }
  return out;
}

/** Pin or unpin one note on `pubkey`'s profile. Resolves once a relay took
 *  the new list or the list already says so; rejects when nothing was
 *  published, so the caller can roll its optimistic state back. */
export function updatePinnedNotes(pubkey: string, op: PinOp): Promise<void> {
  return changeOwnList({
    pubkey,
    kind: PIN_LIST_KIND,
    change: (base, silent) => {
      if (!base) refuseIfUnknown(silent);
      const before = base?.tags ?? [];
      const tags = applyPinOps(before, [op], APP_RELAY);
      // Already true (pinned on another device), or an unpin of something no
      // list holds: nothing to publish, and never an empty list.
      return sameTags(tags, before) ? null : { tags, content: base?.content ?? "" };
    },
    adopt: showPins,
  });
}

function showPins(list: NostrEvent): void {
  const noteIds = pinnedIdsFromTags(list.tags);
  store.dispatch(setPinnedNotes({ noteIds, createdAt: list.created_at }));
  void saveUserState("pinned_notes", noteIds);
}
