import type { UnknownAction } from "@reduxjs/toolkit";
import { buildRumor, createGiftWrappedDM, createSelfWrap } from "./giftWrap";
import { relayManager } from "./relayManager";
import { recipientTargets, selfWrapTargets, APP_RELAY_URL } from "./dmRelayList";
import { publishOutbox } from "./publishOutbox";
import { store } from "@/store";
import {
  addFriendRequest,
  applyAcceptWrap,
  declineFriendRequest,
  cancelFriendRequest,
  removeFriend,
  clearRemovedPubkey,
  clearFriendDue,
  requestOf,
} from "@/store/slices/friendRequestSlice";
import { addKnownFollower } from "@/store/slices/identitySlice";
import { decryptQueue } from "./decryptQueue";
import { evaluateFriendRequestNotification, evaluateFriendAcceptNotification } from "./notificationEvaluator";
import { followUser, unfollowUser } from "./follow";
import { BOOTSTRAP_RELAYS } from "./constants";

type FriendWrapType = "friend_request" | "friend_request_accept" | "friend_request_remove";

/**
 * Build ONE kind-14 rumor tagged `["type", <op>]`, wrap it for the partner and
 * for ourselves (self-wrap, docs/nips/NIP-XX-Friend-Requests.md), and publish
 * both. Sharing the rumor gives both wraps the same rumor id and timestamp, and
 * the returned `created_at` is what the local row is stamped with so it lines up
 * with the echo other devices (and the peer) will see.
 */
async function publishFriendWrap(
  myPubkey: string,
  partnerPubkey: string,
  type: FriendWrapType,
  content = "",
  createdAt?: number,
): Promise<{ wrapId: string; rumorId: string; createdAt: number }> {
  const rumor = await buildRumor(myPubkey, partnerPubkey, content, [["type", type]], { createdAt });
  const { wrap: recipientWrap } = await createGiftWrappedDM(content, partnerPubkey, undefined, rumor);
  const { wrap: selfWrap } = await createSelfWrap(content, partnerPubkey, undefined, rumor);

  // Same relay rules as a DM (dmService): the recipient wrap goes to their
  // kind-10050 relays ∪ the platform relay and counts only when one of those
  // accepts; the self-wrap always reaches the platform relay too (so our own
  // other devices learn about the request) and is tracked against it.
  const { targets, countAs } = await recipientTargets(partnerPubkey);
  const recipient = relayManager.publishTracked(recipientWrap, targets, { countAs });

  const selfTargets = selfWrapTargets();
  const self = relayManager.publishTracked(selfWrap, selfTargets, { countAs: [APP_RELAY_URL] });
  void self.accepted.then((relay) => {
    // The outbox re-publishes it to the platform relay on reconnect / next launch.
    if (relay === null) publishOutbox.record(selfWrap, [APP_RELAY_URL]);
  });

  // No counting relay took it: also publish to bootstrap (legacy fan-out).
  if ((await recipient.accepted) === null) {
    relayManager.publish(recipientWrap, BOOTSTRAP_RELAYS);
  }

  // What follows is about the rows of this account.
  if (store.getState().identity.pubkey !== myPubkey) throw new Error("The account was switched");
  return { wrapId: selfWrap.id, rumorId: rumor.id, createdAt: rumor.created_at };
}

/** What I asked them, and what they asked me. */
function requestsWith(pubkey: string) {
  const { friendRequests } = store.getState();
  return { mine: requestOf(friendRequests, pubkey, "outgoing"), theirs: requestOf(friendRequests, pubkey, "incoming") };
}

/**
 * Take in what was said between somebody and me: say what is new about it, and
 * have the app do its part. Everything is read from the rows, before and
 * after, so it does not matter which wrap came first.
 */
export function applyFriendChange(pubkey: string, change: UnknownAction): void {
  const before = requestsWith(pubkey);
  store.dispatch(change);
  const { mine, theirs } = requestsWith(pubkey);
  if (mine?.due || theirs?.due) {
    store.dispatch(addKnownFollower(pubkey));
    void sendWhatIsDue();
  }
  // Asking again while the last one waits for an answer is no news.
  if (theirs?.status === "pending" && before.theirs?.status !== "pending") {
    evaluateFriendRequestNotification(pubkey, theirs.message, theirs.createdAt, theirs.rumorId ?? theirs.id);
  }
  const yes = store.getState().friendRequests.claims.find((c) => c.pubkey === pubkey);
  if (yes && mine?.acceptedAt && !before.mine?.acceptedAt) {
    // What comes in after everything stored has been read was sent just now,
    // also when it has the date of my request.
    const at = decryptQueue.caughtUp ? Math.round(Date.now() / 1000) : yes.createdAt;
    evaluateFriendAcceptNotification(pubkey, at, yes.rumorId);
  }
}

/**
 * What the app sends on its own: the answer to a friend who asked as well, or
 * again, and the follow that goes with a friendship. It waits until the stored
 * wraps have been read, because a removal can be among them, and is decided
 * from the rows as they stand then. Each is tried once.
 */
export async function sendWhatIsDue(): Promise<void> {
  await decryptQueue.drained();
  for (;;) {
    const pubkey = store.getState().friendRequests.requests.find((r) => r.due)?.pubkey;
    if (!pubkey || !decryptQueue.caughtUp || !relayManager.isConnected(APP_RELAY_URL)) return;
    store.dispatch(clearFriendDue(pubkey));
    const { mine, theirs } = requestsWith(pubkey);
    try {
      // No yes since they asked, neither mine nor theirs: they wait for mine.
      if (theirs && theirs.createdAt > Math.max(theirs.acceptedAt ?? 0, mine?.acceptedAt ?? 0)) await acceptFriendRequestAction(pubkey, false);
      else await followUser(pubkey);
    } catch (err) {
      console.error("[FriendReq] The app's own part for a friend failed:", err);
    }
  }
}

/**
 * Send a friend request to a user via gift-wrapped DM.
 *
 * Auto-accept: If there's already a pending incoming request from this pubkey,
 * we accept it instead of sending a new outgoing request.
 *
 * Dedup: If there's already a pending outgoing to this pubkey, or we're already
 * friends, returns early.
 */
export async function sendFriendRequest(
  recipientPubkey: string,
  message?: string,
): Promise<void> {
  const myPubkey = store.getState().identity.pubkey;
  if (!myPubkey) throw new Error("Not logged in");

  // Clear from removed list so this pubkey can be re-friended
  store.dispatch(clearRemovedPubkey(recipientPubkey));

  const { mine, theirs } = requestsWith(recipientPubkey);
  // Auto-accept: if they already sent us a request, accept it instead
  if (theirs?.status === "pending") return acceptFriendRequestAction(recipientPubkey);
  // Dedup: already friends, or a request is already out to them — nothing to send
  if (mine || theirs?.status === "accepted") return;

  const content = message ?? "";
  const { wrapId, ...said } = await publishFriendWrap(myPubkey, recipientPubkey, "friend_request", content);

  // Optimistic local dispatch. They may have said yes before.
  applyFriendChange(
    recipientPubkey,
    addFriendRequest({ ...said, id: wrapId, pubkey: recipientPubkey, message: content, status: "pending", direction: "outgoing" }),
  );
}

/**
 * Accept an incoming friend request.
 * Sends an accept gift wrap, updates local state, and auto-follows.
 * Also syncs knownFollowers to ensure the friend appears in useFriends().
 *
 * One that the app sends on its own (not `clicked`) has the date of the
 * request it answers.
 */
export async function acceptFriendRequestAction(
  requesterPubkey: string,
  clicked = true,
): Promise<void> {
  const myPubkey = store.getState().identity.pubkey;
  if (!myPubkey) throw new Error("Not logged in");

  // Clear from removed list if previously unfriended
  store.dispatch(clearRemovedPubkey(requesterPubkey));

  const date = clicked ? undefined : requestsWith(requesterPubkey).theirs?.createdAt;
  const said = await publishFriendWrap(myPubkey, requesterPubkey, "friend_request_accept", "", date);

  // Update local state. This answers the request that is here, also when their
  // clock is ahead of ours.
  const createdAt = Math.max(said.createdAt, requestsWith(requesterPubkey).theirs?.createdAt ?? 0);
  store.dispatch(applyAcceptWrap({ ...said, createdAt, pubkey: requesterPubkey, direction: "incoming" }));
  store.dispatch(clearFriendDue(requesterPubkey));
  // A removal from after it can have come in while it was sent.
  if (requestsWith(requesterPubkey).theirs?.status !== "accepted") return;
  store.dispatch(addKnownFollower(requesterPubkey));

  // Auto-follow: friending implies following
  try {
    await followUser(requesterPubkey);
  } catch (err) {
    console.error("[FriendReq] Auto-follow failed after accept:", err);
  }
}

/**
 * Decline a friend request. Local-only — no event sent.
 */
export function declineFriendRequestAction(pubkey: string): void {
  store.dispatch(declineFriendRequest(pubkey));
}

/**
 * Cancel (unsend) a pending outgoing friend request.
 * Local-only — the gift wrap already sent to the relay cannot be retracted,
 * but removing local state resets the UI so the user can re-send later.
 */
export function cancelFriendRequestAction(pubkey: string): void {
  store.dispatch(cancelFriendRequest(pubkey));
}

/**
 * Remove a friend. Sends a remove notification wrap, auto-unfollows, then clears local state.
 * The remove wrap uses the same kind:1059 gift-wrap infrastructure so no relay changes needed.
 */
export async function removeFriendAction(pubkey: string): Promise<void> {
  const myPubkey = store.getState().identity.pubkey;
  if (!myPubkey) throw new Error("Not logged in");

  // Send remove notification to the other user so their client can sync
  try {
    await publishFriendWrap(myPubkey, pubkey, "friend_request_remove");
  } catch (err) {
    console.error("[FriendRequest] Failed to send remove wrap:", err);
    // Still proceed with local removal
  }
  if (store.getState().identity.pubkey !== myPubkey) return;

  // Unfollow
  try {
    await unfollowUser(pubkey);
  } catch (err) {
    console.error("[FriendRequest] Unfollow failed during unfriend:", err);
  }
  if (store.getState().identity.pubkey !== myPubkey) return;

  // Remove friend request state (also adds to removedPubkeys to prevent relay resurrection)
  store.dispatch(removeFriend(pubkey));
}

/**
 * Check if unfollowing this pubkey would break a friendship.
 * Used by UI to show a confirmation dialog.
 */
export function wouldBreakFriendship(pubkey: string): boolean {
  const { requests } = store.getState().friendRequests;
  return requests.some(
    (r) => r.pubkey === pubkey && r.status === "accepted",
  );
}
