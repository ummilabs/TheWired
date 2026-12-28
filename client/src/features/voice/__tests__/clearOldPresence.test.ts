/**
 * What versions up to 0.8.3 left public about voice channels is taken back
 * once (clearOldPresence.ts). Real signatures and the real per-account store;
 * the relays are a map from address to the one event each of them holds.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";

// Node's macrotask scheduler (jsdom's DOM typings do not declare it).
declare function setImmediate(callback: () => void): unknown;

interface FakeRelay {
  holds?: NostrEvent;
  /** Never answers a request, or a publish. */
  silent?: boolean;
  /** Answers a publish with a no. */
  refuses?: boolean;
}

const h = vi.hoisted(() => ({
  relays: {} as Record<string, FakeRelay>,
  /** Relays asked for an event, in order. */
  asked: [] as string[],
  published: [] as Array<{ event: NostrEvent; to: string[] }>,
  sk: new Uint8Array(32) as Uint8Array,
  signed: [] as UnsignedEvent[],
  whileSigning: undefined as undefined | (() => void),
}));

vi.mock("@/store", async () => {
  const { createTestStore } = await import("@/__tests__/helpers/createTestStore");
  return { store: createTestStore() };
});
vi.mock("@/lib/nostr/relayManager", () => ({
  INDEXER_URL_SET: new Set<string>(),
  isIndexerSafe: () => false,
  relayManager: {
    isSessionDropped: () => false,
    getWriteRelays: () => Object.keys(h.relays).map((url) => ({ url })),
    closeSubscription: () => {},
    subscribe: (opts: {
      filters: Array<{ kinds: number[]; authors: string[] }>;
      relayUrls: string[];
      onEvent: (e: NostrEvent, url: string) => void;
      onEOSE: (id: string, url: string) => void;
    }) => {
      expect(opts.filters).toEqual([{ kinds: [10312], authors: [expect.any(String)], limit: 1 }]);
      for (const url of opts.relayUrls) {
        h.asked.push(url);
        const relay = h.relays[url];
        if (relay.silent) continue;
        queueMicrotask(() => {
          if (relay.holds) opts.onEvent(relay.holds, url);
          opts.onEOSE("sub", url);
        });
      }
      return "sub";
    },
    publishTracked: (event: NostrEvent, to: string[]) => {
      h.published.push({ event, to });
      const byRelay: Record<string, string> = {};
      for (const url of to) {
        const relay = h.relays[url];
        byRelay[url] = relay.silent ? "silent" : relay.refuses ? "refused" : "accepted";
        if (byRelay[url] === "accepted") relay.holds = event;
      }
      return { sent: to.length, accepted: Promise.resolve(null), outcome: Promise.resolve({ acceptedBy: null, byRelay }) };
    },
  },
}));
vi.mock("@/lib/nostr/publish", () => ({
  signWithAccount: async (unsigned: UnsignedEvent) => {
    h.signed.push(unsigned);
    h.whileSigning?.();
    return finalizeEvent({ ...unsigned }, h.sk);
  },
}));

import { store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { setActivePubkey } from "@/lib/db/userStateStore";
import { clearOldPresence, clearOldPresenceLater } from "../clearOldPresence";

const NOW = 1_800_000_000;
const A = "wss://a.test";
const B = "wss://b.test";
const C = "wss://c.test";

let me: string;

function presence(tags: string[][], created_at = NOW - 86_400): NostrEvent {
  return finalizeEvent({ kind: 10312, created_at, tags, content: "" }, h.sk) as NostrEvent;
}
/** What every version up to 0.8.3 published on joining a channel. */
const inChannel = (created_at?: number) => presence([["a", "30312:4f1c09aa73be:Yb3kQ0c9dLwz"]], created_at);

function signIn(signerType: "tauri_keystore" | "nip07" | "nip46" = "tauri_keystore") {
  h.sk = generateSecretKey();
  me = getPublicKey(h.sk);
  store.dispatch(login({ pubkey: me, signerType }));
  setActivePubkey(me);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(NOW * 1000);
  Object.assign(h, { relays: {}, asked: [], published: [], signed: [], whileSigning: undefined });
  signIn();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Let storage answer: it runs in real time. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(() => r()));
}
/** Wait for a run, moving the clock only while the run waits for it. */
async function finish(job: Promise<void>): Promise<void> {
  let done = false;
  const watched = job.finally(() => {
    done = true;
  });
  await settle();
  while (!done) {
    vi.advanceTimersByTime(1_000);
    await settle();
  }
  await watched;
}
const run = () => finish(clearOldPresence(me));

describe("clearOldPresence", () => {
  it("replaces an event that still names a channel with an empty one, only where it is, and once", async () => {
    h.relays = { [A]: { holds: inChannel() }, [B]: { holds: presence([]) }, [C]: {} };
    await run();
    expect(h.published).toHaveLength(1);
    const [{ event, to }] = h.published;
    expect(to).toEqual([A]);
    expect(event).toMatchObject({ kind: 10312, pubkey: me, tags: [], content: "" });
    expect(event.created_at).toBeGreaterThanOrEqual(NOW);

    h.asked = [];
    await run();
    expect(h.asked).toEqual([]);
    expect(h.published).toHaveLength(1);
  });

  it("is newer than the old one, even if that was made by a clock that ran ahead", async () => {
    h.relays = { [A]: { holds: inChannel(NOW + 500) }, [B]: { holds: inChannel(NOW + 90) } };
    await run();
    expect(h.published.map((p) => [p.to, p.event.created_at])).toEqual([[[A, B], NOW + 501]]);
  });

  it("signs nothing when there is nothing of ours: no event, an empty one, or another app's", async () => {
    // NIP-53: the room's host comes second. The kind is one per person, so
    // emptying it would take them out of a room in that app.
    const elsewhere = presence([["a", `30312:${"ab".repeat(32)}:friday-jam`, "wss://nests.test"], ["hand", "1"]]);
    h.relays = { [A]: {}, [B]: { holds: presence([]) }, [C]: { holds: elsewhere } };
    await run();
    expect(h.signed).toEqual([]);
    expect(h.published).toEqual([]);
  });

  it("does nothing with a remote signer, which may ask its owner about it", async () => {
    signIn("nip46");
    h.relays = { [A]: { holds: inChannel() } };
    await run();
    expect(h.asked).toEqual([]);
    expect(h.signed).toEqual([]);
  });

  it("comes back to a relay that did not answer or did not take it, and only to that one", async () => {
    h.relays = { [A]: { holds: inChannel() }, [B]: { holds: inChannel(), refuses: true }, [C]: { silent: true } };
    await run();
    expect(h.published.map((p) => p.to)).toEqual([[A, B]]);

    h.asked = [];
    h.relays[B].refuses = false;
    h.relays[C] = { holds: inChannel() };
    await run();
    expect(h.asked).toEqual([B, C]);
    expect(h.published.map((p) => p.to)).toEqual([[A, B], [B, C]]);

    h.asked = [];
    await run();
    expect(h.asked).toEqual([]);
  });

  it("remembers per account", async () => {
    h.relays = { [A]: {} };
    await run();
    signIn();
    h.relays = { [A]: { holds: inChannel() } };
    await run();
    expect(h.published.map((p) => p.event.pubkey)).toEqual([me]);
  });

  it("signs nothing because of an event the account did not make", async () => {
    const forged = { ...inChannel(), created_at: NOW + 10 ** 9 };
    const stranger = finalizeEvent(
      { kind: 10312, created_at: NOW, tags: [["a", "30312:4f1c09aa73be:Yb3kQ0c9dLwz"]], content: "" },
      generateSecretKey(),
    ) as NostrEvent;
    h.relays = { [A]: { holds: forged }, [B]: { holds: stranger }, [C]: { holds: { id: "x" } as NostrEvent } };
    await run();
    expect(h.signed).toEqual([]);
  });

  it("publishes nothing once another account is signed in", async () => {
    h.relays = { [A]: { holds: inChannel() } };
    // While the relays are asked …
    const asking = clearOldPresence(me);
    signIn();
    await finish(asking);
    expect(h.signed).toEqual([]);

    // … or while the signer is busy.
    h.relays = { [A]: { holds: inChannel() } };
    h.whileSigning = () => signIn();
    await run();
    expect(h.signed).toHaveLength(1);
    expect(h.published).toEqual([]);
  });

  it("starts some time after the login, for the account signed in last", async () => {
    h.relays = { [A]: { holds: inChannel() } };
    clearOldPresenceLater(me);
    signIn();
    h.relays = { [A]: { holds: inChannel() } };
    clearOldPresenceLater(me);
    vi.advanceTimersByTime(29_000);
    await settle();
    expect(h.asked).toEqual([]);
    vi.advanceTimersByTime(1_000);
    await vi.waitFor(() => expect(h.published.map((p) => p.event.pubkey)).toEqual([me]));
    expect(h.asked).toEqual([A]);
  });
});
