import { store } from "@/store";
import { setPinnedNotes } from "@/store/slices/identitySlice";
import { saveUserState } from "@/lib/db/userStateStore";
import type { NostrEvent } from "@/types/nostr";
import { pinnedIdsFromTags } from "./pinList";

/** Show `list`, the newest copy of the person's pin list, in the app. */
export function adoptPinList(list: NostrEvent): void {
  const noteIds = pinnedIdsFromTags(list.tags);
  store.dispatch(setPinnedNotes({ noteIds, createdAt: list.created_at }));
  void saveUserState("pinned_notes", noteIds).catch(() => {});
}
