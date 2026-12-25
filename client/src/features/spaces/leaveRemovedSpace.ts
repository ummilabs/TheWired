import { store } from "../../store";
import { addNotification } from "../../store/slices/notificationSlice";
import { fetchMyStanding } from "../../lib/api/moderation";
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
 *  - `hidden`: the space answers "not found". It was deleted, or it is private
 *    and we are outside it.
 *
 * Loaded on demand: it is rarely needed.
 */
export async function leaveRemovedSpace(spaceId: string, proof?: "refused" | "hidden"): Promise<void> {
  const listed = () => store.getState().spaces.list.find((s) => s.id === spaceId);
  const space = listed();
  if (!space) return;
  const standing = isBackendBacked(space) ? await fetchMyStanding(spaceId).catch(() => null) : null;
  if (standing ? standing.member : !proof) return;
  // Several checks can get here at once. The first one tells.
  if (!listed()) return;

  const ban = standing?.ban;
  let title = "Removed from space";
  let body = `You are no longer a member of ${space.name}.`;
  if (ban) {
    body = ban.expiresAt
      ? `You are banned from ${space.name} until ${new Date(ban.expiresAt * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}.`
      : `You are banned from ${space.name}.`;
  } else if (proof === "hidden") {
    title = "Space removed";
    body = `${space.name} no longer exists, or you are no longer in it.`;
  }

  cleanupSpaceState(spaceId, store.dispatch);
  store.dispatch(
    addNotification({
      id: `space-gone-${spaceId}-${Date.now()}`,
      type: "chat",
      title,
      body,
      timestamp: Math.floor(Date.now() / 1000),
    }),
  );
}
