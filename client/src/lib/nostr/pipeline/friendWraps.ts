import { sortDate, type DMWireEvent } from "@ishtarservices/core";
import { addFriendRequest, applyAcceptWrap, applyRemoveWrap } from "../../../store/slices/friendRequestSlice";
import { applyFriendChange } from "../friendRequest";

type FriendWrap = Extract<DMWireEvent, { type: "friend_request" | "friend_request_accept" | "friend_request_remove" }>;

/**
 * Friend-request rumors that arrive inside gift wraps: request, accept,
 * removal. Called by the gift-wrap handler once a rumor is parsed.
 */
export function handleFriendWrap(w: FriendWrap, myPubkey: string, nowSec: number): void {
  const { sender, wrapId, rumorId } = w;
  const own = sender === myPubkey;
  // The other party: the sender, or for our own self-wrap echo the non-self `p` tag.
  const pubkey = own ? (w.tags.find((t) => t[0] === "p" && t[1] !== myPubkey)?.[1] ?? sender) : sender;
  // The rumor's date: the wrap's own is randomised per NIP-59.
  const said = { pubkey, rumorId, createdAt: sortDate(w.createdAt, nowSec, []) };

  applyFriendChange(
    pubkey,
    w.type === "friend_request"
      ? addFriendRequest({ ...said, id: wrapId, message: w.content, status: "pending", direction: own ? "outgoing" : "incoming" })
      : w.type === "friend_request_accept"
        ? // Mine, given on another device, answers THEIR request. Theirs answers mine.
          applyAcceptWrap({ ...said, wrapId, direction: own ? "incoming" : "outgoing" })
        : applyRemoveWrap({ ...said, wrapId }),
  );
}
