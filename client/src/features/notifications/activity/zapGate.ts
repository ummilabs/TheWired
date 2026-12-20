import type { NostrEvent } from "@/types/nostr";
import { validateReceiptShape } from "@/lib/lightning/zapReceipt";
import { resolveZapEndpoint } from "@/lib/lightning/lnurl";
import { verifyEventSync } from "@/lib/nostr/verifyEvent";
import { profileCache } from "@/lib/nostr/profileCache";
import { store } from "@/store";

/**
 * "X zapped you N sats" names a person and an amount, and anyone can publish
 * a kind-9735 receipt that names me. A receipt is believed only when:
 *  - its shape holds (bolt11 amount > 0, the embedded kind-9734 request
 *    names me and the same note, the amounts agree: `validateReceiptShape`);
 *  - the embedded request is really signed by the zapper it names;
 *  - the receipt is signed by the key my own Lightning provider announces
 *    (`nostrPubkey`, NIP-57 Appendix F), looked up from my profile's address.
 * Without a Lightning address on my profile no zap can reach me, so none is
 * shown.
 */
export interface VerifiedZap {
  receiptId: string;
  zapper: string;
  sats: number;
  comment: string;
  /** The zapped note; undefined for a zap on my profile. */
  noteId?: string;
}

/** `unknown`: my provider's key could not be looked up yet; try again later. */
export type ZapVerdict = VerifiedZap | null | "unknown";

const KEY_TTL_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 60 * 1000;

interface ProviderKey {
  pubkey: string;
  address: string;
  /** The provider's key; null when it does not do Nostr zaps. */
  key: string | null;
  at: number;
}

let cached: ProviderKey | null = null;
let lastFailure: { pubkey: string; address: string; at: number } | null = null;
/** Lookups under way, per address: one account's answer never serves another's. */
const inFlight = new Map<string, Promise<string | null | undefined>>();

/** Test seam: forget what was looked up. */
export function resetZapGate(): void {
  cached = null;
  lastFailure = null;
  inFlight.clear();
}

/** Is my own profile still the copy saved on this device (the relays have
 *  not answered for it yet)? It may lack an address added elsewhere. */
function ownProfileUnchecked(me: string): boolean {
  const identity = store.getState().identity;
  return identity.pubkey === me && !identity.profileChecked;
}

/** My Lightning address; null = my profile has none; undefined = not known
 *  yet (still loading, or only a saved copy that has none). */
function myAddress(me: string): { lud16?: string; lnurl?: string } | null | undefined {
  const identity = store.getState().identity;
  const own = identity.pubkey === me ? identity.profile : null;
  const p = own ?? profileCache.getCached(me);
  if (p?.lud16) return { lud16: p.lud16 };
  if (p?.lud06) return { lnurl: p.lud06 };
  if (ownProfileUnchecked(me)) return undefined;
  return null;
}

/** My provider's receipt key; null = none (no address, or no Nostr zaps);
 *  undefined = not known yet. */
async function providerKey(me: string): Promise<string | null | undefined> {
  const address = myAddress(me);
  if (address === undefined) return undefined;
  if (!address) return null;
  const addr = address.lud16 ?? address.lnurl ?? "";
  const now = Date.now();
  if (cached && cached.pubkey === me && cached.address === addr && now - cached.at < KEY_TTL_MS) {
    return cached.key;
  }
  if (lastFailure && lastFailure.pubkey === me && lastFailure.address === addr && now - lastFailure.at < RETRY_MS) {
    return undefined;
  }
  const asking = inFlight.get(addr);
  if (asking) return asking;
  const lookup = resolveZapEndpoint(address)
    .then((ep) => {
      const key = ep.allowsNostr && ep.nostrPubkey ? ep.nostrPubkey : null;
      cached = { pubkey: me, address: addr, key, at: Date.now() };
      return key;
    })
    .catch(() => {
      lastFailure = { pubkey: me, address: addr, at: Date.now() };
      return undefined;
    })
    .finally(() => {
      inFlight.delete(addr);
    });
  inFlight.set(addr, lookup);
  return lookup;
}

function embeddedRequest(receipt: NostrEvent): NostrEvent | null {
  const desc = receipt.tags.find((t) => t[0] === "description")?.[1];
  if (!desc) return null;
  try {
    const req = JSON.parse(desc) as NostrEvent;
    return req && typeof req === "object" ? req : null;
  } catch {
    return null;
  }
}

export async function verifyZapToMe(receipt: NostrEvent, me: string): Promise<ZapVerdict> {
  if (receipt.kind !== 9735) return null;
  const noteId = receipt.tags.find((t) => t[0] === "e")?.[1];
  const shape = validateReceiptShape(receipt, { targetEventId: noteId, recipientPubkey: me });
  if (!shape || shape.zapper === me) return null;

  const req = embeddedRequest(receipt);
  if (!req || req.pubkey !== shape.zapper || !verifyEventSync(req)) return null;

  const key = await providerKey(me);
  if (key === undefined) return "unknown";
  if (key === null || receipt.pubkey !== key) {
    // A saved profile may carry an address since changed: hold the receipt
    // until the relays' copy of the profile settles which provider is mine.
    return ownProfileUnchecked(me) ? "unknown" : null;
  }

  return {
    receiptId: receipt.id,
    zapper: shape.zapper,
    sats: Math.floor(shape.msat / 1000),
    comment: shape.comment,
    noteId,
  };
}
