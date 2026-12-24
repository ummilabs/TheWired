/**
 * Relays, a signer and a key store for the saved-list tests. Signatures and
 * NIP-44 are real; how each relay and the signer behave is set by hand.
 *
 * Use it with one `vi.mock` per module:
 *   vi.mock("@/lib/nostr/relayManager", async () => (await import("./fakeRelays")).relayManagerModule);
 */
import * as nip44 from "nostr-tools/nip44";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent, NostrFilter, UnsignedEvent } from "@/types/nostr";

export const APP = "wss://app.test";
export const BOOT = "wss://boot.test";
export const INDEXER = "wss://indexer.test";

export interface FakeRelay {
  /** The copy it holds. */
  list?: NostrEvent;
  /** False: connected, but it never answers. */
  answers?: boolean;
  /** Closes the request without an answer. */
  refuses?: boolean;
  /** False: takes no event. */
  accepts?: boolean;
  status?: "connected" | "connecting" | "disconnected" | "error";
}

interface Subscription {
  filters: NostrFilter[];
  relayUrls: string[];
  onEvent: (event: NostrEvent, url: string) => void;
  onEOSE?: (subId: string, url: string) => void;
}

function initial() {
  const sk = generateSecretKey();
  return {
    sk,
    pubkey: getPublicKey(sk),
    /** Every relay there is. One that is missing here behaves as `{}`. */
    relays: {} as Record<string, FakeRelay>,
    /** Relays the app holds a write connection to, besides those asked. */
    connected: [] as string[],
    open: new Map<string, Subscription>(),
    asked: [] as string[][],
    published: [] as { event: NostrEvent; to: string[] }[],
    /** Signer: what it does before it answers, and what it refuses. */
    beforeSign: null as (() => void | Promise<void>) | null,
    beforeDecrypt: null as (() => void | Promise<void>) | null,
    refuses: null as "sign" | "encrypt" | "decrypt" | null,
    /** Runs between a publish and the relays' answer to it. */
    beforeAccept: null as (() => void | Promise<void>) | null,
    signs: 0,
    decrypts: 0,
    /** The key store: rows as `<active pubkey>:<key>`. */
    active: null as string | null,
    rows: new Map<string, unknown>(),
  };
}

export const fake = initial();

export function resetFake(): void {
  Object.assign(fake, initial());
  fake.active = fake.pubkey;
}

const key = () => nip44.getConversationKey(fake.sk, getPublicKey(fake.sk));
export const seal = (text: string): string => nip44.encrypt(text, key());

/** A signed list. `content` given as is replaces the encrypted `privateTags`. */
export function makeList(
  privateTags: string[][],
  o: { publicTags?: string[][]; at?: number; content?: string; sk?: Uint8Array } = {},
): NostrEvent {
  return finalizeEvent(
    {
      kind: 10003,
      created_at: o.at ?? 1_000,
      tags: o.publicTags ?? [],
      content: o.content ?? (privateTags.length > 0 ? seal(JSON.stringify(privateTags)) : ""),
    },
    o.sk ?? fake.sk,
  );
}

/** The private half of a published list, decrypted. */
export function privateTagsOf(event: NostrEvent): string[][] {
  return event.content ? (JSON.parse(nip44.decrypt(event.content, key())) as string[][]) : [];
}

/** Another device saves: every relay holds the copy, open requests get it. */
export function saveElsewhere(list: NostrEvent): void {
  for (const sub of fake.open.values()) {
    for (const url of sub.relayUrls) {
      (fake.relays[url] ??= {}).list = list;
      sub.onEvent(list, url);
    }
  }
}

let subs = 0;

export const relayManagerModule = {
  INDEXER_URL_SET: new Set([INDEXER]),
  relayManager: {
    getAllConnections: () =>
      new Map(
        [...new Set([...fake.asked.flat(), ...Object.keys(fake.relays)])].map((url) => [
          url,
          {
            getStatus: () => fake.relays[url]?.status ?? "connected",
            hasSubscription: () => !fake.relays[url]?.refuses,
          },
        ]),
      ),
    getWriteRelays: () => fake.connected.map((url) => ({ url })),
    subscribe: (sub: Subscription) => {
      const id = `sub-${++subs}`;
      fake.open.set(id, sub);
      fake.asked.push([...sub.relayUrls]);
      for (const url of sub.relayUrls) {
        queueMicrotask(() => {
          const { list, answers = true, refuses, status = "connected" } = fake.relays[url] ?? {};
          if (!fake.open.has(id) || !answers || refuses || status !== "connected") return;
          if (list) sub.onEvent(list, url);
          sub.onEOSE?.(id, url);
        });
      }
      return id;
    },
    closeSubscription: (id: string) => void fake.open.delete(id),
    publishTracked: (event: NostrEvent, to: string[]) => {
      fake.published.push({ event, to: [...to].sort() });
      const takers = to.filter((url) => fake.relays[url]?.accepts !== false);
      for (const url of takers) (fake.relays[url] ??= {}).list = event;
      const accepted = Promise.resolve(fake.beforeAccept?.()).then(() => takers[0] ?? null);
      return { sent: to.length, accepted };
    },
  },
};

export const constantsModule = { APP_RELAY: APP, BOOTSTRAP_RELAYS: [APP, BOOT] };

export const publishModule = {
  signWithAccount: async (unsigned: UnsignedEvent) => {
    fake.signs++;
    await fake.beforeSign?.();
    if (fake.refuses === "sign") throw new Error("rejected");
    return finalizeEvent(unsigned, fake.sk);
  },
};

export const nip44Module = {
  nip44Encrypt: async (peer: string, text: string) => {
    if (fake.refuses === "encrypt") throw new Error("rejected");
    return nip44.encrypt(text, nip44.getConversationKey(fake.sk, peer));
  },
  nip44Decrypt: async (peer: string, text: string) => {
    fake.decrypts++;
    const { sk } = fake;
    await fake.beforeDecrypt?.();
    if (fake.refuses === "decrypt") throw new Error("rejected");
    return nip44.decrypt(text, nip44.getConversationKey(sk, peer));
  },
};

export const userStateModule = {
  getActivePubkey: () => fake.active,
  getUserState: async (name: string) => fake.rows.get(`${fake.active}:${name}`),
  saveUserState: async (name: string, data: unknown) => void fake.rows.set(`${fake.active}:${name}`, data),
};
