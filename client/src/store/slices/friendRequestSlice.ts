import { createSlice, type PayloadAction } from "@reduxjs/toolkit";

export interface FriendRequest {
  id: string;
  /** The request's own id, the same on every device. */
  rumorId?: string;
  pubkey: string;
  message: string;
  /** Rumor `created_at` of the wrap that produced this row (seconds). Used to
   *  order relay replays against removals — NOT the local receive time. */
  createdAt: number;
  status: "pending" | "accepted" | "declined";
  direction: "incoming" | "outgoing";
  /** When this request got its yes (rumor seconds): mine if it is theirs,
   *  theirs if it is mine. 0: it has none. */
  acceptedAt?: number;
  /** Friends, and the app has not done its own part yet (`sendWhatIsDue`). */
  due?: boolean;
}

/** Somebody said yes to me. It counts once there is a request of mine. */
interface AcceptClaim {
  pubkey: string;
  rumorId: string;
  createdAt: number;
}

export interface FriendRequestState {
  requests: FriendRequest[];
  /** The newest yes of each person. One that answers no request of mine is
   *  shown nowhere. */
  claims: AcceptClaim[];
  processedWrapIds: string[];
  /** Pubkeys whose friendship was explicitly removed or cancelled.
   *  Prevents relay re-delivery from resurrecting removed friendships. */
  removedPubkeys: string[];
  /** When (rumor seconds) each pubkey was last removed. A wrap older than this
   *  is a stale replay; a newer one is a genuine new cycle.
   *  Pubkeys persisted before this field existed have no entry and keep the
   *  legacy "always stale" behaviour. */
  removedAt: Record<string, number>;
}

const initialState: FriendRequestState = {
  requests: [],
  claims: [],
  processedWrapIds: [],
  removedPubkeys: [],
  removedAt: {},
};

const MAX_WRAP_IDS = 3000;
const TRIM_WRAP_IDS_TO = 2000;
const MAX_CLAIMS = 1000;

const nowSec = () => Math.round(Date.now() / 1000);

function trackWrapId(state: FriendRequestState, id: string): boolean {
  if (state.processedWrapIds.includes(id)) return false;
  state.processedWrapIds.push(id);
  if (state.processedWrapIds.length > MAX_WRAP_IDS) {
    state.processedWrapIds = state.processedWrapIds.slice(-TRIM_WRAP_IDS_TO);
  }
  return true;
}

/** What I asked them (`outgoing`), or they asked me (`incoming`). */
export function requestOf(
  state: Pick<FriendRequestState, "requests">,
  pubkey: string,
  direction: FriendRequest["direction"],
): FriendRequest | undefined {
  return state.requests.find((r) => r.pubkey === pubkey && r.direction === direction);
}

/** An accepted row that does not say when (from an earlier version): when it
 *  was made, as far as anybody can tell. */
const dated = (r: FriendRequest): FriendRequest => ({
  ...r,
  acceptedAt: r.acceptedAt ?? (r.status === "accepted" ? r.createdAt : 0),
});

/**
 * Are we friends? If I said yes to them, or if I asked and they said yes or
 * asked as well. This follows from what was said and when, never from the order
 * the wraps came in: what a removal ended is not in the state any more.
 */
function settle(state: FriendRequestState, pubkey: string): void {
  const mine = requestOf(state, pubkey, "outgoing");
  const theirs = requestOf(state, pubkey, "incoming");
  const claim = state.claims.find((c) => c.pubkey === pubkey);
  if (mine && claim) mine.acceptedAt = Math.max(mine.acceptedAt ?? 0, claim.createdAt);
  const friends = !!(theirs?.acceptedAt || (mine && (mine.acceptedAt || (theirs && theirs.status !== "declined"))));
  for (const r of [mine, theirs]) {
    if (!r || friends === (r.status === "accepted")) continue;
    r.status = friends ? "accepted" : "pending";
    r.due = friends;
  }
}

/** Keep a yes. When there are too many, one that a request of mine has used
 *  makes room (the row says it by then), or else the oldest. */
function keepClaim(state: FriendRequestState, claim: AcceptClaim): void {
  const claims = state.claims.filter((c) => c.pubkey !== claim.pubkey);
  if (claims.length >= MAX_CLAIMS) {
    const asked = new Set(state.requests.filter((r) => r.direction === "outgoing").map((r) => r.pubkey));
    claims.splice(Math.max(0, claims.findIndex((c) => asked.has(c.pubkey))), 1);
  }
  state.claims = [...claims, claim];
}

/** A removal ends what was said before it, also what comes in later. */
function markRemoved(state: FriendRequestState, pubkey: string, at: number): void {
  if (!state.removedPubkeys.includes(pubkey)) state.removedPubkeys.push(pubkey);
  state.removedAt[pubkey] = Math.max(at, state.removedAt[pubkey] ?? 0);
  state.claims = state.claims.filter((c) => c.pubkey !== pubkey || c.createdAt > at);
}

/**
 * Is a wrap with this rumor timestamp a stale replay from before the pubkey
 * was removed? False when the pubkey was never removed, or when the wrap is
 * newer than the removal (a genuine re-friend cycle).
 */
export function isStaleAfterRemoval(
  state: Pick<FriendRequestState, "removedPubkeys" | "removedAt">,
  pubkey: string,
  createdAt: number,
): boolean {
  const at = state.removedAt[pubkey];
  // A legacy entry has no timestamp.
  return at === undefined ? state.removedPubkeys.includes(pubkey) : createdAt <= at;
}

export const friendRequestSlice = createSlice({
  name: "friendRequests",
  initialState,
  reducers: {
    /** One row per pubkey+direction. A newer request replaces an older one
     *  (sent again, or asked again after a no) and keeps the yes it got. An
     *  OLDER one is a relay replay and changes nothing. */
    addFriendRequest(state, action: PayloadAction<FriendRequest>) {
      const req = action.payload;
      if (!trackWrapId(state, req.id) || isStaleAfterRemoval(state, req.pubkey, req.createdAt)) return;
      const row = requestOf(state, req.pubkey, req.direction);
      if (!row) state.requests.push(dated(req));
      else if (req.createdAt > row.createdAt) Object.assign(row, req);
      settle(state, req.pubkey);
    },

    declineFriendRequest(state, action: PayloadAction<string>) {
      const req = requestOf(state, action.payload, "incoming");
      if (req?.status === "pending") req.status = "declined";
    },

    /**
     * Apply a `friend_request_accept`. `direction` names the row it answers:
     * "incoming" for mine (given here, or on another device), which makes the
     * row already accepted when the request is not here (yet). "outgoing" for
     * theirs, which is only a claim while there is no request of mine.
     */
    applyAcceptWrap(
      state,
      action: PayloadAction<AcceptClaim & { direction: FriendRequest["direction"]; wrapId: string }>,
    ) {
      const { pubkey, rumorId, createdAt, direction, wrapId } = action.payload;
      if (!trackWrapId(state, wrapId) || isStaleAfterRemoval(state, pubkey, createdAt)) return;
      if (direction === "incoming") {
        let row = requestOf(state, pubkey, direction);
        if (!row) {
          state.requests.push({ id: wrapId, pubkey, message: "", createdAt, status: "pending", direction });
          row = requestOf(state, pubkey, direction)!;
        }
        row.acceptedAt = Math.max(row.acceptedAt ?? 0, createdAt);
      } else if (!state.claims.some((c) => c.pubkey === pubkey && c.createdAt >= createdAt)) {
        keepClaim(state, { pubkey, rumorId, createdAt });
      }
      settle(state, pubkey);
    },

    /**
     * Apply a `friend_request_remove` wrap (ours from another device, or the
     * peer's). What is newer than the removal belongs to a later re-friend cycle
     * and survives; everything older is cleared. The removal time is recorded
     * so older replays of requests/accepts are recognised as stale.
     */
    applyRemoveWrap(state, action: PayloadAction<{ pubkey: string; createdAt: number; wrapId: string }>) {
      const { pubkey, createdAt, wrapId } = action.payload;
      if (!trackWrapId(state, wrapId)) return;
      markRemoved(state, pubkey, createdAt);
      state.requests = state.requests.filter((r) => {
        if (r.pubkey !== pubkey) return true;
        if ((r.acceptedAt ?? 0) <= createdAt) r.acceptedAt = 0;
        return r.createdAt > createdAt || (r.direction === "incoming" && !!r.acceptedAt);
      });
      settle(state, pubkey);
    },

    cancelFriendRequest(state, action: PayloadAction<string>) {
      const pubkey = action.payload;
      state.requests = state.requests.filter(
        (r) => !(r.pubkey === pubkey && r.direction === "outgoing" && r.status === "pending"),
      );
      // Track so relay re-delivery doesn't resurrect the cancelled request
      markRemoved(state, pubkey, nowSec());
    },

    /** Remove friend — clears ALL requests for this pubkey (both directions, any status)
     *  and tracks pubkey to prevent relay resurrection */
    removeFriend(state, action: PayloadAction<string>) {
      const pubkey = action.payload;
      state.requests = state.requests.filter((r) => r.pubkey !== pubkey);
      markRemoved(state, pubkey, nowSec());
    },

    /** Clear a pubkey from the removed list (when user explicitly re-sends a
     *  request). What was said before the removal stays stale. The removal is in
     *  the past, whatever the clock of the other side says (and not in this
     *  second, or the request of this second would count as stale). */
    clearRemovedPubkey(state, action: PayloadAction<string>) {
      const pubkey = action.payload;
      state.removedPubkeys = state.removedPubkeys.filter((pk) => pk !== pubkey);
      const at = state.removedAt[pubkey];
      if (at) state.removedAt[pubkey] = Math.min(at, nowSec() - 2);
    },

    /** The app did its own part for this friend. */
    clearFriendDue(state, action: PayloadAction<string>) {
      for (const r of state.requests) if (r.pubkey === action.payload) r.due = false;
    },

    restoreFriendRequestState(state, action: PayloadAction<Partial<FriendRequestState>>) {
      Object.assign(state, action.payload);
      state.requests = state.requests.map(dated);
    },
  },
});

export const {
  addFriendRequest,
  declineFriendRequest,
  applyAcceptWrap,
  applyRemoveWrap,
  cancelFriendRequest,
  removeFriend,
  clearRemovedPubkey,
  clearFriendDue,
  restoreFriendRequestState,
} = friendRequestSlice.actions;
