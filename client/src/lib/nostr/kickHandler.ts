import { store } from "../../store";
import { eventsSelectors } from "../../store/slices/eventsSlice";
import { addNotification } from "../../store/slices/notificationSlice";
import { fetchMySpaces } from "../api/spaces";
import { cleanupSpaceState } from "../../features/spaces/spaceCleanup";
import { isBackendBacked } from "../../features/spaces/spaceType";
import type { Space } from "../../types/space";
import { normalizeRelayUrl } from "./relayUrl";

/**
 * Pattern matching the relay's publish-gate rejection reason. The relay
 * (services/relay/src/nostr/membership_gate.rs) returns
 * `"auth-required: not a member of this group"` when a kicked user tries to
 * post an h-tagged event. Other `auth-required:` rejections (e.g. NIP-42
 * pre-AUTH) must NOT trigger this — hence the explicit "not a member" check.
 */
const KICKED_RE = /^auth-required:.*not a member/i;

/**
 * Reactive handler for the "you were kicked" relay rejection.
 *
 * Wired into the global `onOK` callback in `login/relayBridge.ts`. An event
 * goes to several relays, and any of them can answer this, so the answer is
 * only a reason to ask whoever decides:
 *
 *   - Our server keeps the members of a platform space. The space goes when
 *     the server's list of this account's spaces no longer has it. If the
 *     server cannot be asked, the space stays.
 *   - A relay-native group has no server: its own host relay decides. Another
 *     relay's answer counts for nothing, and neither does one that contradicts
 *     the member list the host relay published.
 *
 * A removed space gets the cleanup of a deleted one (`cleanupSpaceState`) and
 * an in-app notification.
 */
export async function handlePotentialKick(
  eventId: string,
  success: boolean,
  message: string,
  relayUrl: string,
): Promise<void> {
  if (success) return;
  if (!KICKED_RE.test(message)) return;

  const event = eventsSelectors.selectById(store.getState().events, eventId);
  const me = store.getState().identity.pubkey;
  if (!event || !me) return;

  // A release can go to several spaces at once, and the relay does not say
  // which one it refused.
  const named = new Set(event.tags.filter((t) => t[0] === "h").map((t) => t[1]));
  const spaces = store.getState().spaces.list.filter((s) => named.has(s.id));

  const mine = spaces.some(isBackendBacked) ? await askServer() : undefined;
  if (store.getState().identity.pubkey !== me) return;

  for (const space of spaces) {
    const removed = isBackendBacked(space)
      ? mine !== undefined && !mine.has(space.id)
      : isHostRelay(space, relayUrl) && !isListedMember(space.id, me);
    if (removed) removeSpace(space);
  }
}

/** The ids of the spaces this account is in, or undefined without an answer. */
async function askServer(): Promise<Set<string> | undefined> {
  try {
    return new Set((await fetchMySpaces()).data.map((entry) => entry.space.id));
  } catch {
    return undefined;
  }
}

function isHostRelay(space: Space, relayUrl: string): boolean {
  const host = normalizeRelayUrl(space.hostRelay);
  return host !== null && host === normalizeRelayUrl(relayUrl);
}

function isListedMember(spaceId: string, pubkey: string): boolean {
  return store.getState().spaceConfig.members[spaceId]?.some((m) => m.pubkey === pubkey) ?? false;
}

function removeSpace(space: Space): void {
  // Several refused messages can end here for the same space.
  if (!store.getState().spaces.list.some((s) => s.id === space.id)) return;
  cleanupSpaceState(space.id, store.dispatch);
  store.dispatch(
    addNotification({
      id: `kicked-${space.id}-${Date.now()}`,
      type: "chat",
      title: "Removed from space",
      body: `You are no longer a member of ${space.name}.`,
      timestamp: Math.floor(Date.now() / 1000),
    }),
  );
}
