/**
 * The read state shared between a person's devices is one record that each of
 * them replaces: what goes out must hold what the others put there, and
 * nothing of another account.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { DM_READ_STATE_D_TAG, emptyDMReadState } from "@ishtarservices/core";
import type { DMReadStateRecordV2 } from "@ishtarservices/shared-types";

// "Encrypted" is the plain JSON here, so a test can read what goes out.
const decrypt = vi.hoisted(() => vi.fn(async (_pubkey: string, content: string) => content));
vi.mock("@/lib/nostr/nip44", () => ({ nip44Encrypt: async (_pubkey: string, text: string) => text, nip44Decrypt: decrypt }));
const signAndPublish = vi.hoisted(() => vi.fn<(unsigned: UnsignedEvent) => Promise<NostrEvent>>());
vi.mock("@/lib/nostr/publish", () => ({ signAndPublish }));
const relays = vi.hoisted(() => ({ onEOSE: () => {}, asked: [] as string[], close: vi.fn() }));
vi.mock("@/lib/nostr/subscriptionManager", () => ({
  subscriptionManager: {
    subscribe: (opts: { onEOSE: () => void; relayUrls: string[] }) => {
      relays.onEOSE = opts.onEOSE;
      relays.asked = opts.relayUrls;
      return "sub";
    },
    close: relays.close,
  },
}));

import { store, resetAll } from "@/store";
import { login, setDMRelayList } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import { BOOTSTRAP_RELAYS } from "@/lib/nostr/constants";
import { addEvent } from "@/store/slices/eventsSlice";
import { addDMMessage, markConversationRead, setConversationFlag } from "@/store/slices/dmSlice";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import { cancelPendingSave, flushPendingSave, loadDMReadState, startDMReadStateSync } from "../dmReadState";

const [ME, OTHER_ME, ALICE, BOB] = ["a", "e", "b", "c"].map((c) => c.repeat(64));

let ids = 0;
/** A relay delivers the record as some device of `pubkey` left it. */
function deliver(record: Partial<DMReadStateRecordV2>, { pubkey = ME, createdAt = ids + 1 } = {}) {
  const event: NostrEvent = {
    id: (++ids).toString(16).padStart(64, "0"),
    pubkey,
    created_at: createdAt,
    kind: 30078,
    tags: [["d", DM_READ_STATE_D_TAG]],
    content: JSON.stringify({ ...emptyDMReadState(), ...record }),
    sig: "0".repeat(128),
  };
  store.dispatch(addEvent(event));
}
const published = () => signAndPublish.mock.calls.map(([event]) => JSON.parse(event.content) as DMReadStateRecordV2);
const waitAMoment = () => vi.advanceTimersByTimeAsync(0);

/** Somebody writes, and I read it here. */
function read(conversation: string, createdAt: number) {
  const id = `w-${conversation[0]}-${createdAt}`;
  store.dispatch(
    addDMMessage({ partnerPubkey: conversation, myPubkey: ME, message: { id, wrapId: id, senderPubkey: conversation, content: "", createdAt } }),
  );
  store.dispatch(markConversationRead(conversation));
}

let stop = () => {};
function signIn(pubkey: string) {
  stop();
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey, signerType: "tauri_keystore" }));
  loadDMReadState();
  stop = startDMReadStateSync();
}

beforeEach(() => {
  vi.useFakeTimers();
  decrypt.mockClear();
  signAndPublish.mockReset();
  // As the real one does: what was signed is in the store at once.
  signAndPublish.mockImplementation(async (unsigned) => {
    const signed = { ...unsigned, id: (++ids).toString(16).padStart(64, "0"), sig: "0".repeat(128) };
    store.dispatch(addEvent(signed));
    return signed;
  });
  signIn(ME);
});
afterEach(() => {
  stop();
  cancelPendingSave();
  vi.useRealTimers();
});

describe("the shared read state", () => {
  it("lives on the message relays and on every default relay that is not turned off", () => {
    const [app, off, ...others] = BOOTSTRAP_RELAYS;
    store.dispatch(setDMRelayList({ relays: ["wss://inbox.example"], createdAt: 1 }));
    store.dispatch(setDisabledRelays([off]));
    loadDMReadState();
    expect(relays.asked).toEqual(["wss://inbox.example", app, ...others]);
  });

  it("takes along what another device published while this one was running", async () => {
    deliver({ lastRead: { [ALICE]: 100 } });
    relays.onEOSE();
    await waitAMoment();
    deliver({ lastRead: { [ALICE]: 300 }, pinned: { [ALICE]: 250 } });

    read(BOB, 200);
    await vi.advanceTimersByTimeAsync(11_000);

    expect(published()).toMatchObject([{ lastRead: { [ALICE]: 300, [BOB]: 200 }, pinned: { [ALICE]: 250 } }]);
  });

  it("is decrypted once per copy, and our own never", async () => {
    deliver({ lastRead: { [ALICE]: 100 } });
    relays.onEOSE();
    await waitAMoment();
    for (const at of [200, 300]) {
      read(BOB, at);
      await vi.advanceTimersByTimeAsync(11_000);
    }
    expect(published().map((r) => r.lastRead)).toEqual([{ [ALICE]: 100, [BOB]: 200 }, { [ALICE]: 100, [BOB]: 300 }]);
    expect(decrypt).toHaveBeenCalledTimes(1);
  });

  it("is dated after the copy it replaces, also when that device's clock is ahead", async () => {
    const ahead = Math.floor(Date.now() / 1000) + 30;
    deliver({ lastRead: { [ALICE]: 100 } }, { createdAt: ahead });
    read(BOB, 200);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(signAndPublish.mock.calls[0][0].created_at).toBeGreaterThan(ahead);
  });

  it("stays with its account: the next one neither takes nor publishes any of it", async () => {
    deliver({ lastRead: { [ALICE]: 100 }, muted: { [ALICE]: 4102444800 } });
    relays.onEOSE();
    await waitAMoment();
    store.dispatch(setConversationFlag({ field: "pinned", conversationId: BOB, on: true, now: 150 }));
    flushPendingSave();
    signIn(OTHER_ME);
    deliver({ lastRead: { [BOB]: 50 } }, { pubkey: OTHER_ME });
    relays.onEOSE();
    await waitAMoment();
    expect(store.getState().dm.lastReadTimestamps).toEqual({ [BOB]: 50 });
    expect(store.getState().dm.flags).toMatchObject({ muted: {}, pinned: {} });

    read(BOB, 200);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(published()).toMatchObject([{ lastRead: { [BOB]: 200 }, muted: {}, pinned: {} }]);
    expect(signAndPublish.mock.calls[0][0].pubkey).toBe(OTHER_ME);
  });

  it("read for an account that was left meanwhile changes nothing for the next one", async () => {
    let answer!: (content: string) => void;
    decrypt.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    deliver({ lastRead: { [ALICE]: 100 } });
    relays.onEOSE();
    signIn(OTHER_ME);
    answer(JSON.stringify({ ...emptyDMReadState(), lastRead: { [ALICE]: 100 } }));
    await waitAMoment();
    expect(store.getState().dm.lastReadTimestamps).toEqual({});
  });
});
