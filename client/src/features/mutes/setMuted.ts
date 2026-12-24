import { store } from "@/store";
import { endMuteOp, startMuteOp, type MuteEntry } from "@/store/slices/identitySlice";
import { addNotification } from "@/store/slices/notificationSlice";
import { unfollowUser } from "@/lib/nostr/follow";
import { muteEntry, sameMute } from "@/lib/nostr/muteList";

/**
 * Mute or unmute an account, a word, a hashtag or a thread. The one way to
 * change the mute list.
 *
 * It shows at once and is then saved to the list on the person's relays.
 * Answers whether that worked. If not, the change is undone and the person is
 * told, so a caller has nothing to catch.
 */
export async function setMuted(type: MuteEntry["type"], value: string, on: boolean): Promise<boolean> {
  const { pubkey, muteList } = store.getState().identity;
  const wanted = muteEntry(type, value);
  if (!pubkey || !wanted.value) return false;
  const known = muteList.find((m) => sameMute(m, wanted));
  if (!!known === on) return true;

  const op = { entry: known ?? wanted, on };
  store.dispatch(startMuteOp(op));
  let problem: string | null = null;
  try {
    const { writeMute } = await import("@/lib/nostr/ownListWriters");
    await writeMute(pubkey, op.entry, on);
  } catch (err) {
    // `ListNotSaved` (ownListWrite) explains itself. Anything else, a chunk
    // that did not load say, would only read as noise.
    problem = err instanceof Error && err.name === "ListNotSaved" ? err.message : "Try again, or restart the app.";
  }
  // Another account on screen has its own list, and this news is not for it.
  if (store.getState().identity.pubkey === pubkey) {
    store.dispatch(endMuteOp({ ...op, saved: !problem }));
    if (problem) {
      store.dispatch(
        addNotification({
          id: `mute-${Date.now()}`,
          type: "chat",
          title: "Your mute list was not changed",
          body: problem,
          timestamp: Date.now(),
        }),
      );
    }
  }
  return !problem;
}

/** Block an account: mute it and, once that is saved, stop following it. */
export async function blockAccount(pubkey: string): Promise<void> {
  const saved = await setMuted("pubkey", pubkey, true);
  if (saved && store.getState().identity.followList.includes(pubkey)) {
    await unfollowUser(pubkey).catch(() => {}); // it rolled itself back
  }
}
