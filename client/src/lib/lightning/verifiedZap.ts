import { LRUCache } from "lru-cache";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";
import { store } from "@/store";
import { fetchPage } from "@/features/notifications/activity/relayFetch";
import { PROFILE_RELAYS } from "@/lib/nostr/constants";
import { profileCache } from "@/lib/nostr/profileCache";
import { relayManager } from "@/lib/nostr/relayManager";
import { verifyBridge } from "@/lib/nostr/verifyWorkerBridge";
import { resolveZapEndpoint } from "./lnurl";
import { readZapReceipt } from "./zapReceipt";

/**
 * Whether a kind:9735 receipt is true. Anyone can publish one that names any person and
 * any amount, so every zap that is counted or announced went through here:
 *  - its parts agree with each other (`readZapReceipt`);
 *  - it is signed by the key that the recipient's own Lightning provider announces
 *    (`nostrPubkey`, NIP-57 Appendix F), looked up from the address in their profile;
 *  - the request in it is really signed by the zapper it names.
 * Somebody without a Lightning address cannot be zapped, so no receipt for them is true.
 *
 * What this cannot see: a person who runs their own provider can sign receipts for
 * payments that were never made to them.
 */
export interface VerifiedZap {
  receiptId: string;
  /** Who signed the request, in lower case. The receipt's own author is a provider. */
  zapper: string;
  msat: number;
  comment: string;
  /** The zapped note; undefined for a zap on the profile. */
  noteId?: string;
}

/** `unknown`: that takes the provider's key, which is not known yet. Try again later. */
export type ZapVerdict = VerifiedZap | null | "unknown";

export async function verifyZap(receipt: NostrEvent, recipient: string): Promise<ZapVerdict> {
  const claim = readZapReceipt(receipt, recipient);
  if (!claim) return null;

  const key = await providerKey(recipient);
  if (receipt.pubkey !== key) {
    // Only the relays' copy of a profile settles which provider is theirs.
    return isProfileCurrent(recipient) && key !== undefined ? null : "unknown";
  }

  const { request, msat, noteId, comment } = claim;
  try {
    if (!(await verifyBridge.verify(request))) return null;
  } catch {
    return "unknown"; // the worker did not answer
  }
  return { receiptId: receipt.id, zapper: request.pubkey.toLowerCase(), msat, comment, noteId };
}

// ── The provider's key ───────────────────────────────────────────────────────

const KEY_TTL_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 60 * 1000;
/** Lookups at a time, mine not counted. A feed of zapped notes needs many keys at once. */
const MAX_LOOKUPS = 4;

interface Address {
  lud16?: string;
  lnurl?: string;
}

/**
 * What the provider of an address said: its key, null when it does no Nostr zaps,
 * undefined when it could not be reached. Kept per address and not per provider, because
 * a provider may give every customer another key, or let them choose it.
 */
const answers = new LRUCache<string, { key: string | null | undefined; at: number }>({ max: 500 });
const asking = new Map<string, Promise<string | null | undefined>>();

let lookups = 0;
const queue: (() => void)[] = [];

/** A person's Lightning address; null = their profile has none; undefined = not known
 *  yet (still loading, or only a saved copy of my own that has none). */
function lightningAddress(pubkey: string): Address | null | undefined {
  const { identity } = store.getState();
  const isMe = identity.pubkey === pubkey;
  const profile = (isMe && identity.profile) || profileCache.getCached(pubkey);
  if (profile?.lud16) return { lud16: profile.lud16 };
  if (profile?.lud06) return { lnurl: profile.lud06 };
  return (isMe ? identity.profileChecked : profile) ? null : undefined;
}

/** The key that signs true receipts for this person; null = nothing does, undefined = not
 *  known yet. */
export async function providerKey(pubkey: string): Promise<string | null | undefined> {
  const address = lightningAddress(pubkey);
  if (!address) return address;
  const id = address.lud16 ?? address.lnurl ?? "";
  const known = answers.get(id);
  if (known && Date.now() - known.at < (known.key === undefined ? RETRY_MS : KEY_TTL_MS)) {
    return known.key;
  }
  // Mine has its own request. A stranger's can be kept waiting by other strangers, whose
  // providers may take their time on purpose, also when it names the same address.
  const isMe = store.getState().identity.pubkey === pubkey;
  const lookup = isMe ? `me ${id}` : id;
  let answer = asking.get(lookup);
  if (!answer) {
    answer = (isMe ? askProvider(address) : inTurn(() => askProvider(address))).then((key) => {
      answers.set(id, { key, at: Date.now() });
      asking.delete(lookup);
      return key;
    });
    asking.set(lookup, answer);
  }
  return answer;
}

/** Run when fewer than `MAX_LOOKUPS` others are. */
async function inTurn<T>(run: () => Promise<T>): Promise<T> {
  if (lookups < MAX_LOOKUPS) lookups++;
  else await new Promise<void>((go) => queue.push(go)); // takes over a finished one's place
  try {
    return await run();
  } finally {
    const next = queue.shift();
    if (next) next();
    else lookups--;
  }
}

async function askProvider(address: Address): Promise<string | null | undefined> {
  try {
    const { allowsNostr, nostrPubkey } = await resolveZapEndpoint(address);
    return (allowsNostr && nostrPubkey) || null;
  } catch {
    return undefined;
  }
}

// ── The profile that names the provider ──────────────────────────────────────

/** Longer than the notes of a feed take to be looked at. */
const BATCH_MS = 200;
const READ_MS = 5_000;
const MAX_PROFILES = 100;

/** Whose profile was compared with the relays' copy in this session. */
const current = new LRUCache<string, true>({ max: 2_000 });
const wanted = new Set<string>();
let reading = false;

/**
 * Whether a profile is what the relays have. One that is only saved on this device can be
 * old (reading it is enough to keep it), and name a provider that the person has left. Then
 * the relays are asked, once per person and session, so that a later look can tell.
 */
function isProfileCurrent(pubkey: string): boolean {
  const { identity } = store.getState();
  if (identity.pubkey === pubkey) return identity.profileChecked;
  if (current.has(pubkey)) return true;
  if (profileCache.getCached(pubkey)) {
    wanted.add(pubkey);
    if (!reading) void readProfiles();
  } // else it is on its way from there
  return false;
}

/** One request at a time, for everybody who is wanted by then. */
async function readProfiles(): Promise<void> {
  reading = true;
  try {
    while (wanted.size > 0) {
      await new Promise((resolve) => setTimeout(resolve, BATCH_MS));
      const authors = [...wanted].slice(0, MAX_PROFILES);
      const relays = [...PROFILE_RELAYS, ...relayManager.getReadRelays().map((r) => r.url)];
      const filter = { kinds: [EVENT_KINDS.METADATA], authors };
      const { events, complete } = await fetchPage(filter, relays, READ_MS, () => {});
      for (const event of events) {
        if (!(await verifyBridge.verify(event).catch(() => false))) continue;
        profileCache.handleProfileEvent(event);
        current.set(event.pubkey, true);
      }
      for (const author of authors) {
        wanted.delete(author);
        if (complete) current.set(author, true); // there is no other copy
      }
    }
  } finally {
    reading = false; // or nobody would be looked up again
  }
}

/** Test seam: forget what providers and relays said. */
export function forgetProviderKeys(): void {
  answers.clear();
  asking.clear();
  current.clear();
}
