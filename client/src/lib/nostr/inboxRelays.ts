import { LRUCache } from "lru-cache";
import { store } from "@/store";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";
import { isSafeRelayUrl } from "../security/ssrfGuard";
import { BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "./constants";
import { parseRelayList } from "./nip65";
import { isTrustedList } from "./trustedList";
import { INDEXER_URL_SET, relayManager } from "./relayManager";
import { normalizeRelayUrl } from "./relayUrl";
import { isNewerEvent } from "./replaceable";

/**
 * Bringing an event to the people it is addressed to. People look for replies
 * and mentions on the relays they read from (NIP-65), so that is where a copy
 * goes.
 *
 * - It is an extra: the event is on its way to the sender's own relays
 *   already. Nobody waits for this, and nobody is told if it fails.
 * - The addresses are somebody else's word: none inside the sender's own
 *   network is dialed.
 * - A relay the sender turned off is neither asked nor dialed.
 * - Relays are dialed only for people who would otherwise miss it.
 */

/** Nobody waits, so every relay asked gets the whole time to answer. */
const LOOKUP_MS = 3_000;
/** From dialing a relay to its answer. */
const DELIVERY_MS = 8_000;
/** Limits for one event: people, relays tried for each, relays in all. */
const MAX_PEOPLE = 10;
const TRY_PER_PERSON = 3;
const MAX_RELAYS = 8;
/** A person counts as reached once this many of their relays have it. */
const ENOUGH = 2;

const HEX64 = /^[0-9a-f]{64}$/;

/** Account → the relays it reads from. */
const inboxes = new LRUCache<string, string[]>({ max: 500, ttl: 10 * 60_000 });

/** The relays the sender turned off. */
const turnedOff = () => store.getState().relays.disabledRelays.map((url) => normalizeRelayUrl(url) ?? url);

async function lookUp(people: string[]): Promise<void> {
  const off = turnedOff();
  const relayUrls = [...INDEXER_RELAYS, ...BOOTSTRAP_RELAYS].filter((url) => !off.includes(url));
  if (relayUrls.length === 0) return;
  const newest = new Map<string, NostrEvent>();
  const subId = relayManager.subscribe({
    filters: [{ kinds: [EVENT_KINDS.RELAY_LIST], authors: people }],
    relayUrls,
    priority: "lookup",
    onEvent: (list) => {
      const known = newest.get(list.pubkey);
      if (!people.includes(list.pubkey) || (known && !isNewerEvent(list, known))) return;
      if (isTrustedList(list, EVENT_KINDS.RELAY_LIST, list.pubkey)) newest.set(list.pubkey, list);
    },
  });
  await new Promise((resolve) => setTimeout(resolve, LOOKUP_MS));
  relayManager.closeSubscription(subId);
  for (const [person, list] of newest) {
    inboxes.set(person, parseRelayList(list).filter((r) => r.mode !== "write" && isSafeRelayUrl(r.url)).map((r) => r.url));
  }
}

/** One event over a connection of its own, closed after the answer. Never over
 *  one of the relay manager's: those to other people's relays carry private
 *  messages, and nothing on them may name the sender (docs/DM_WIRE_CONTRACT.md
 *  §1). Nothing is asked here, and a relay that wants a sign-in gets none. */
function deliver(event: NostrEvent, url: string): void {
  let socket: WebSocket;
  try {
    socket = new WebSocket(url);
  } catch {
    return; // an address the webview refuses
  }
  const timer = setTimeout(() => socket.close(), DELIVERY_MS);
  socket.onclose = () => clearTimeout(timer);
  socket.onopen = () => socket.send(JSON.stringify(["EVENT", event]));
  socket.onmessage = ({ data }) => {
    if (String(data).startsWith('["OK"')) socket.close(); // taken or not, that was it
  };
}

/** Send `event` to relays that the people named by the `p` tags of `tags` read. */
export async function sendToInboxes(event: NostrEvent, tags: readonly (readonly string[])[]): Promise<void> {
  const named = tags.filter((t) => t[0] === "p" && HEX64.test(t[1]) && t[1] !== event.pubkey).map((t) => t[1]);
  const people = [...new Set(named)].slice(0, MAX_PEOPLE);
  const unknown = people.filter((p) => !inboxes.has(p));
  if (unknown.length > 0) await lookUp(unknown);

  if (store.getState().identity.pubkey !== event.pubkey) return; // another account is signed in now

  const has = new Set(relayManager.getWriteRelays().map((c) => c.url));
  const off = new Set([...INDEXER_URL_SET, ...turnedOff()]);
  const more = new Set<string>();
  for (const person of people) {
    const theirs = (inboxes.get(person) ?? []).filter((url) => !off.has(url));
    if (theirs.filter((url) => has.has(url)).length >= ENOUGH) continue;
    for (const url of theirs.filter((u) => !has.has(u)).slice(0, TRY_PER_PERSON)) more.add(url);
  }
  for (const url of [...more].slice(0, MAX_RELAYS)) deliver(event, url);
}

/** Tests only. */
export function __forgetInboxesForTest(): void {
  inboxes.clear();
}
