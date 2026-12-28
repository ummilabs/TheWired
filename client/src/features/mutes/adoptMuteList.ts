import { store } from "@/store";
import { setMuteList, type MuteEntry } from "@/store/slices/identitySlice";
import { getActivePubkey, saveUserState } from "@/lib/db/userStateStore";
import { muteEntries, sameMute } from "@/lib/nostr/muteList";
import type { NostrEvent } from "@/types/nostr";

/** The copy on screen. Every relay sends its own; the same one again changes nothing. */
let shown: NostrEvent | null = null;

/** Show `list`, the newest trusted copy of the person's mute list, in the app.
 *  `again` also when it is on screen: its encrypted half may open by now. */
export function adoptMuteList(list: NostrEvent, again = false): void {
  const { pubkey, muteList, muteListCreatedAt, pendingMutes } = store.getState().identity;
  if (list.pubkey !== pubkey || (!again && list === shown && list.created_at === muteListCreatedAt)) return;
  shown = list;

  const open = muteEntries(list.tags);
  const show = (hidden: MuteEntry[]) => {
    const mutes = [...open, ...hidden.filter((m) => !open.some((o) => sameMute(o, m)))];
    store.dispatch(setMuteList({ mutes, createdAt: list.created_at }));
    void saveUserState("mute_list", mutes);
  };
  if (!list.content) return show([]);
  // The encrypted half takes a moment. What was known of it holds until then,
  // and also if the signer cannot open it. An unmute that is not saved yet took
  // its entry off the screen, not off the list.
  const known = [...muteList, ...pendingMutes.map((op) => op.entry)];
  show(known.filter((m) => m.private));
  void import("@/lib/nostr/ownListWriters")
    .then(({ openPrivateHalf }) => openPrivateHalf(pubkey, list.content))
    .then((tags) => {
      // The signer can take a while, and the account may be on its way out.
      const isOurs = store.getState().identity.pubkey === pubkey && getActivePubkey() === pubkey;
      if (tags && shown === list && isOurs) {
        show(muteEntries(tags).map((m) => ({ ...m, private: true as const })));
      }
    })
    .catch(() => {}); // the chunk did not load
}
