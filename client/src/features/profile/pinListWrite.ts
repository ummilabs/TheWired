import { APP_RELAY } from "@/lib/nostr/constants";
import { changeOwnList, keptEntries, type ListContent, type Reading } from "@/lib/nostr/ownListRelays";
import { saveUserState } from "@/lib/db/userStateStore";
import { adoptPinList } from "./adoptPinList";
import { PIN_LIST_KIND, pinnedIdFromTag } from "./pinList";

/** Writing the pin list (kind 10001). How a list is changed without losing
 *  what another client saved in it: `lib/nostr/ownListRelays`. */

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

async function firstList(pubkey: string, reading: Reading): Promise<ListContent> {
  const kept = await keptEntries<string>(pubkey, "pinned_notes", reading);
  return { tags: kept.map((id) => ["e", id]), content: "" };
}

/** Pin or unpin one note on `pubkey`'s profile. Resolves once a relay took
 *  the new list or the list already says so; rejects when nothing was
 *  published, so the caller can roll its optimistic state back. */
export async function updatePinnedNotes(pubkey: string, op: PinOp): Promise<void> {
  const list = await changeOwnList({
    pubkey,
    kind: PIN_LIST_KIND,
    needsOwnRelay: true,
    change: async (base, reading) => {
      const { tags, content } = base ?? (await firstList(pubkey, reading));
      return { tags: applyPinOps(tags, [op], APP_RELAY), content };
    },
    adopt: adoptPinList,
  });
  // There is no list, and nothing is left of what an earlier version had kept.
  if (!list) await saveUserState("pinned_notes", []);
}
