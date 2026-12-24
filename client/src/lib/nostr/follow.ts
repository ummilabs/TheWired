import { store } from "@/store";
import { endFollowOp, setFollowList, startFollowOp } from "@/store/slices/identitySlice";
import { addNotification } from "@/store/slices/notificationSlice";
import { saveUserState } from "@/lib/db/userStateStore";
import type { NostrEvent } from "@/types/nostr";
import { takeOwnList } from "./ownLists";

/** Take in a copy of the person's follow list (kind 3). The newest one they
 *  signed is what the app shows, now and at the next start. */
export function takeFollowList(event: NostrEvent, pubkey: string): void {
  const list = takeOwnList(event, pubkey);
  // A late answer after an account switch is not the list of the next one.
  if (!list || store.getState().identity.pubkey !== pubkey) return;
  const follows = list.tags.filter((t) => t[0] === "p" && t[1]).map((t) => t[1]);
  store.dispatch(setFollowList({ follows, createdAt: list.created_at }));
  void saveUserState("follow_list", follows).catch(() => {});
}

const loadWriter = () => import("./followListWrite");

/**
 * Show a follow or an unfollow at once, and save it to the list on the
 * person's relays. Answers with what went wrong, or null: the change is taken
 * back then, and it is up to the caller to say so.
 */
export async function changeFollow(target: string, on: boolean): Promise<unknown> {
  const { pubkey, followList } = store.getState().identity;
  if (!pubkey || followList.includes(target) === on) return null;

  const op = { pubkey: target, on };
  store.dispatch(startFollowOp(op));
  let failure: unknown = null;
  try {
    await (await loadWriter()).writeFollow(pubkey, op);
  } catch (err) {
    failure = err;
  }
  // Another account on screen has its own list.
  if (store.getState().identity.pubkey === pubkey) store.dispatch(endFollowOp(op));
  return failure;
}

/** The failure the person was just told about: changes saved together also fail
 *  together, and once is enough. */
let told: unknown = null;

/** Answers whether it was saved. If not, the person is told, so a caller has
 *  nothing to catch. */
async function setFollowed(target: string, on: boolean): Promise<boolean> {
  const { pubkey } = store.getState().identity;
  if (!pubkey) return false;
  told = null;
  const failure = await changeFollow(target, on);
  // After an account switch this news is not for whoever is on screen.
  if (failure && failure !== told && store.getState().identity.pubkey === pubkey) {
    told = failure;
    store.dispatch(
      addNotification({
        id: `follow-${Date.now()}`,
        type: "follow",
        title: "Your follow list was not changed",
        // `ListNotSaved` (ownListWrite) explains itself. Anything else, a
        // chunk that did not load say, would only read as noise.
        body:
          failure instanceof Error && failure.name === "ListNotSaved"
            ? failure.message
            : "Try again, or restart the app.",
        timestamp: Date.now(),
      }),
    );
  }
  return !failure;
}

/** Follow someone. This and `unfollowUser` are the one way to change who the
 *  person follows. `keepTrying` is for a follow that nobody clicked: see
 *  `followFriend`. */
export function followUser(pubkey: string, { keepTrying = false } = {}): Promise<boolean> {
  if (!keepTrying) return setFollowed(pubkey, true);
  // Before the chunk loads: the account can change meanwhile.
  const account = store.getState().identity.pubkey;
  return loadWriter()
    .then((writer) => writer.followFriend(account, pubkey))
    .catch(() => false);
}

export const unfollowUser = (pubkey: string): Promise<boolean> => setFollowed(pubkey, false);
