import { store } from "../../store";
import { addNotification } from "../../store/slices/notificationSlice";
import { ApiRequestError } from "../../lib/api/client";
import { fetchMyStanding } from "../../lib/api/moderation";
import { getSpace } from "../../lib/api/spaces";
import { storedStateLoaded } from "../../lib/nostr/storedState";
import { isBackendBacked } from "./spaceType";
import { cleanupSpaceState } from "./spaceCleanup";

/**
 * Take a space we are no longer in off the list, and say so: kicked, banned, or
 * left on another device. The server knows which, as far as it tells: a ban and
 * its end, never who or what for.
 *
 * Nothing happens without its word (an older server, an outage), unless the
 * caller has other proof:
 *  - `refused`: the relay turned down a message of ours, and the member list
 *    doesn't name us.
 *  - `hidden`: the space answers "not found", or the server's list of our
 *    spaces lacks it. It was deleted, or we are outside it.
 *
 * While the client starts it waits for the stored state (storedState.ts), which
 * would undo it.
 *
 * Loaded on demand: it is rarely needed.
 */
export async function leaveRemovedSpace(spaceId: string, proof?: "refused" | "hidden"): Promise<void> {
  const me = store.getState().identity.pubkey;
  // Another account may be in by the time an answer comes, and in this space.
  const listed = () => {
    const { identity, spaces } = store.getState();
    return identity.pubkey === me ? spaces.list.find((s) => s.id === spaceId) : undefined;
  };
  await storedStateLoaded();
  const space = listed();
  if (!space) return;
  const standing = isBackendBacked(space) ? await fetchMyStanding(spaceId).catch(() => null) : null;
  if (standing ? standing.member : !proof) return;

  const ban = standing?.ban;
  let title = "Removed from space";
  let body = `You are no longer a member of ${space.name}.`;
  if (ban) {
    body = ban.expiresAt
      ? `You are banned from ${space.name} until ${new Date(ban.expiresAt * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}.`
      : `You are banned from ${space.name}.`;
  } else if (proof === "hidden") {
    // Anyone may ask whether a space exists.
    const exists = await getSpace(spaceId).then(
      () => true,
      (err) => (err instanceof ApiRequestError && err.status === 404 ? false : null),
    );
    if (!exists) title = "Space removed";
    if (exists === false) body = `${space.name} no longer exists.`;
    if (exists === null) body = `${space.name} no longer exists, or you are no longer in it.`;
  }
  // Several checks can get here at once. The first one tells.
  if (!listed()) return;

  cleanupSpaceState(spaceId, store.dispatch);
  store.dispatch(
    addNotification({
      id: `space-gone-${spaceId}-${Date.now()}`,
      type: "chat",
      title,
      body,
      timestamp: Date.now(),
    }),
  );
}
