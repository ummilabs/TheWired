import { store } from "@/store";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";
import type { RelayListEntry } from "@/types/relay";
import { saveUserState } from "../db/userStateStore";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "./constants";
import { takeRelayList } from "./loginFlow";
import { parseRelayList } from "./nip65";
import { changeOwnList, ListNotSaved, ownRelaysKnown } from "./ownListRelays";
import { DISABLED_KEY } from "./relayList";
import { relayManager } from "./relayManager";
import { normalizeRelayUrl } from "./relayUrl";

/** The relays in use: the person's own, or the default ones while they have
 *  listed none. */
export const relaysInUse = (listed: RelayListEntry[]): RelayListEntry[] =>
  listed.length > 0 ? listed : BOOTSTRAP_RELAYS.map((url) => ({ url, mode: "read+write" }));

/** Toggle a relay's local-only disabled state. Applies immediately: persists
 *  per-account, disconnects/reconnects the relay. Does NOT touch the published
 *  NIP-65 list — disabled relays stay published; use publishRelayList to edit
 *  that. */
export async function setRelayDisabled(url: string, disabled: boolean): Promise<void> {
  const k = normalizeRelayUrl(url);
  if (!k) return;

  const current = store.getState().relays.disabledRelays;
  const next = disabled
    ? current.includes(k) ? current : [...current, k]
    : current.filter((u) => u !== k);

  store.dispatch(setDisabledRelays(next));
  relayManager.setUserDisabledRelays(next);
  await saveUserState(DISABLED_KEY, next);

  if (disabled) {
    relayManager.disconnect(k);
  } else {
    const inUse = [...relaysInUse(store.getState().identity.relayList), { url: APP_RELAY, mode: "read+write" as const }];
    const entry = inUse.find((r) => normalizeRelayUrl(r.url) === k);
    // Any other is dialed when something needs it, and gets no posts.
    if (entry) relayManager.connect(k, entry.mode);
  }
}

const relaysIn = (tags: string[][]) => parseRelayList({ kind: EVENT_KINDS.RELAY_LIST, tags } as NostrEvent);
const byUrl = (relays: RelayListEntry[]) =>
  new Map(relays.map((relay) => [normalizeRelayUrl(relay.url) ?? relay.url, relay.mode]));
const tagOf = (url: string, mode: RelayListEntry["mode"]) => (mode === "read+write" ? ["r", url] : ["r", url, mode]);

/** The edits that made `wanted` out of `seen`, made on the tags of a relay
 *  list. Tags that nobody has touched stay as they are, unknown ones included. */
function editTags(tags: string[][], seen: RelayListEntry[], wanted: RelayListEntry[]): string[][] {
  const [was, is] = [byUrl(seen), byUrl(wanted)];
  const there = new Set<string>();
  const kept = tags.flatMap((tag) => {
    const url = relaysIn([tag])[0]?.url;
    if (!url) return [tag];
    const isRepeated = there.has(url);
    there.add(url);
    const mode = is.get(url);
    if (mode === was.get(url)) return [tag];
    return mode && !isRepeated ? [tagOf(url, mode)] : [];
  });
  const added = [...is].filter(([url]) => !there.has(url) && !was.has(url));
  return [...kept, ...added.map(([url, mode]) => tagOf(url, mode))];
}

/** The same for the rows of a form: `wanted` was made from `seen`, and `newest`
 *  is the list by now. */
export function applyRelayEdits(
  newest: RelayListEntry[],
  seen: RelayListEntry[],
  wanted: RelayListEntry[],
): RelayListEntry[] {
  return relaysIn(editTags(newest.map(({ url, mode }) => tagOf(url, mode)), seen, wanted));
}

/**
 * Save the person's relay list (NIP-65, kind 10002). `seen` is the list that
 * `wanted` was made from: if another device has changed it meanwhile, the same
 * edits are made on the newer one. Rejects with a `ListNotSaved`, whose message
 * is for the person.
 */
export async function publishRelayList(seen: RelayListEntry[], wanted: RelayListEntry[]): Promise<void> {
  const { pubkey } = store.getState().identity;
  if (!pubkey) throw new Error("Not logged in");
  const list = { pubkey, kind: EVENT_KINDS.RELAY_LIST };
  await changeOwnList({
    ...list,
    // Where it is looked up, and the relays that are new on it. Not
    // `needsOwnRelay`: whoever replaces relays that are all gone needs none.
    alsoOn: [
      ...INDEXER_RELAYS,
      ...BOOTSTRAP_RELAYS,
      ...wanted.filter((relay) => relay.mode !== "read").map((relay) => relay.url),
    ],
    change(base) {
      const { tags, content } = base ?? { tags: [], content: "" };
      // Without a list the form shows the default relays: all of them are new.
      const next = editTags(tags, relaysIn(tags).length > 0 ? seen : [], wanted);
      if (relaysIn(next).length === 0) throw new ListNotSaved("Must have at least one relay");
      return { tags: next, content };
    },
    // Also hangs up the relays that were taken off. By then they have been sent
    // the new list.
    adopt: (newest) => void takeRelayList(pubkey, newest),
  });
  // This computer notes that this is the newest one now.
  await ownRelaysKnown(list).catch(() => {});
}
