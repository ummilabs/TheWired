import { describe, it, expect, vi, beforeEach } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { getConversationKey, encrypt, decrypt } from "nostr-tools/nip44";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";

// The quiet marker (docs/DM_WIRE_CONTRACT.md §1, 1.7.0) as the desktop sends
// it. The giftWrap shim and core run for real, with a local key behind the
// NIP-07 surface; only the sockets are stubbed. So what is asserted is the
// kind-1059 event that would reach the relay — the one thing the push backend
// can read.
const h = vi.hoisted(() => ({
  sk: null as Uint8Array | null,
  published: [] as Array<{ event: { id: string; kind: number; tags: string[][] }; relays: unknown }>,
}));

vi.mock("@/lib/nostr/loginFlow", () => ({
  getSigner: () => ({
    signEvent: async (unsigned: UnsignedEvent) =>
      finalizeEvent(unsigned as Parameters<typeof finalizeEvent>[0], h.sk!) as unknown as NostrEvent,
  }),
}));
vi.mock("@/lib/nostr/relayManager", () => {
  const record = (event: unknown, relays: unknown) => {
    h.published.push({ event: event as { id: string; kind: number; tags: string[][] }, relays });
    return 1;
  };
  const base: Record<string, unknown> = {
    publish: record,
    publishTracked: (event: unknown, relays: unknown) => ({
      sent: record(event, relays),
      accepted: Promise.resolve("ws://localhost:7777"),
      outcome: Promise.resolve({ acceptedBy: "ws://localhost:7777", byRelay: { "ws://localhost:7777": "accepted" } }),
    }),
    getWriteRelays: () => [{ url: "wss://w" }],
  };
  const relayManager = new Proxy(base, { get: (t, k: string) => (k in t ? t[k] : () => undefined) });
  return { relayManager };
});
vi.mock("@/lib/nostr/dmRelayList", () => ({
  APP_RELAY_URL: "ws://localhost:7777",
  recipientTargets: async () => ({ targets: ["wss://peer", "ws://localhost:7777"], countAs: ["wss://peer", "ws://localhost:7777"] }),
  selfWrapTargets: () => ["wss://own", "ws://localhost:7777"],
}));
vi.mock("@/lib/nostr/publish", () => ({ signAndPublish: vi.fn(async () => {}) }));
vi.mock("@/lib/nostr/publishOutbox", () => ({ publishOutbox: { record: vi.fn() } }));
vi.mock("@/lib/nostr/follow", () => ({ followUser: vi.fn(async () => {}), unfollowUser: vi.fn(async () => {}) }));

import { unwrapGiftWrap as coreUnwrap, missedCallTtl, signalTtlFor } from "@ishtarservices/core";
import { store, resetAll } from "@/store";
import { login, setFollowList } from "@/store/slices/identitySlice";
import { addFriendRequest } from "@/store/slices/friendRequestSlice";
import {
  sendDM,
  editDM,
  deleteDMForEveryone,
  reactToDM,
  removeDMReaction,
  sendTyping,
  sendReceipt,
  createRoom,
} from "../dmService";
import { __resetDMPrefsForTest } from "../dmPrefs";
import { sendFriendRequest, acceptFriendRequestAction, removeFriendAction } from "@/lib/nostr/friendRequest";
import { buildRumor, createGiftWrappedDM } from "@/lib/nostr/giftWrap";

const TARGET = "c".repeat(64);
const QUIET = ["quiet"];

let me: { sk: Uint8Array; pubkey: string };
let peer: { sk: Uint8Array; pubkey: string };
let third: { sk: Uint8Array; pubkey: string };

const identity = () => {
  const sk = generateSecretKey();
  return { sk, pubkey: getPublicKey(sk) };
};
const codecOf = (sk: Uint8Array) => ({
  nip44Decrypt: async (from: string, ciphertext: string) => decrypt(ciphertext, getConversationKey(sk, from)),
});
const wrapsTo = (pubkey: string) => h.published.map((p) => p.event).filter((e) => e.tags.some((t) => t[0] === "p" && t[1] === pubkey));
const isQuiet = (e: { tags: string[][] }) => e.tags.some((t) => t[0] === "quiet");
/** The one wrap the last action sent to `pubkey`. */
const only = (pubkey: string) => {
  const wraps = wrapsTo(pubkey);
  expect(wraps).toHaveLength(1);
  return wraps[0];
};

beforeEach(() => {
  store.dispatch(resetAll());
  __resetDMPrefsForTest();
  h.published.length = 0;
  me = identity();
  peer = identity();
  third = identity();
  h.sk = me.sk;
  // NIP-07 surface over the local key: the nip44 shim calls window.nostr.
  (window as unknown as { nostr: unknown }).nostr = {
    getPublicKey: async () => me.pubkey,
    nip44: {
      encrypt: async (to: string, text: string) => encrypt(text, getConversationKey(me.sk, to)),
      decrypt: async (from: string, text: string) => decrypt(text, getConversationKey(me.sk, from)),
    },
  };
  store.dispatch(login({ pubkey: me.pubkey, signerType: "nip07" }));
  // Typing and receipts go only to friends.
  store.dispatch(setFollowList({ follows: [peer.pubkey], createdAt: 1 }));
  store.dispatch(addFriendRequest({ id: "fr", pubkey: peer.pubkey, message: "", createdAt: 1, status: "accepted", direction: "incoming" }));
});

describe("desktop marks wraps that must never push", () => {
  it("a receipt: the recipient wrap is quiet and still unwraps to the receipt", async () => {
    expect(await sendReceipt(peer.pubkey, "read", [TARGET])).toBe(true);
    const wrap = only(peer.pubkey);
    expect(wrap.kind).toBe(1059);
    expect(wrap.tags[0]).toEqual(["p", peer.pubkey]);
    expect(wrap.tags[1][0]).toBe("expiration");
    expect(wrap.tags[2]).toEqual(QUIET);
    expect(wrapsTo(me.pubkey)).toHaveLength(0); // no self-wrap for a receipt

    const dm = await coreUnwrap(codecOf(peer.sk), wrap as NostrEvent);
    expect(dm.kind).toBe(20015);
    expect(dm.tags).toContainEqual(["status", "read"]);
    expect(dm.tags).toContainEqual(["e", TARGET]);
  });

  it("typing is quiet too (it was already short-lived)", async () => {
    await sendTyping(peer.pubkey);
    expect(isQuiet(only(peer.pubkey))).toBe(true);
  });

  it.each([
    ["an edit", () => editDM(peer.pubkey, TARGET, "fixed", Math.floor(Date.now() / 1000) - 60)],
    ["a delete for everyone", () => deleteDMForEveryone(peer.pubkey, TARGET)],
    ["an un-react", () => removeDMReaction(peer.pubkey, TARGET, "🔥")],
    ["a friend accept", () => acceptFriendRequestAction(peer.pubkey)],
    ["a friend remove", () => removeFriendAction(peer.pubkey)],
  ])("%s: quiet for the recipient, the self-wrap stays bare", async (_name, act) => {
    await act();
    expect(only(peer.pubkey).tags).toEqual([["p", peer.pubkey], QUIET]);
    expect(only(me.pubkey).tags).toEqual([["p", me.pubkey]]);
  });

  it.each([
    ["a text", () => sendDM(peer.pubkey, "hello")],
    ["a reaction", () => reactToDM(peer.pubkey, TARGET, "🔥")],
  ])("%s is what a push is for: never marked", async (_name, act) => {
    await act();
    expect(only(peer.pubkey).tags).toEqual([["p", peer.pubkey]]);
    expect(isQuiet(only(me.pubkey))).toBe(false);
  });

  it("a friend request alerts its recipient: never marked", async () => {
    // To someone who is not a friend yet.
    await sendFriendRequest(third.pubkey, "hi");
    expect(only(third.pubkey).tags).toEqual([["p", third.pubkey]]);
    expect(isQuiet(only(me.pubkey))).toBe(false);
  });

  it("call control and media keys, as callService and mediaKeySender build them", async () => {
    // callService.sendCallStatus: no shared rumor, the type rides as an extra tag.
    const decline = await createGiftWrappedDM("", peer.pubkey, [["type", "call_decline"]], undefined, {
      ttl: signalTtlFor("call_control"),
    });
    expect(decline.wrap.tags.map((t) => t[0])).toEqual(["p", "expiration", "quiet"]);
    // A missed call is meant to reach the phone (1.8.0): unmarked, and it
    // outlives the backend's 60-s signal line by a week.
    const before = Math.floor(Date.now() / 1000);
    const missed = await createGiftWrappedDM('{"callType":"video"}', peer.pubkey, [["type", "call_missed"]], undefined, {
      ttl: missedCallTtl(),
    });
    expect(isQuiet(missed.wrap)).toBe(false);
    const exp = Number(missed.wrap.tags.find((t) => t[0] === "expiration")?.[1]);
    expect(exp - before).toBeGreaterThanOrEqual(7 * 24 * 3600);
    // callService.startCall: the invite is the ring.
    const invite = await createGiftWrappedDM("{}", peer.pubkey, [["type", "call_invite"]], undefined, {
      expiration: Math.floor(Date.now() / 1000) + 120,
    });
    expect(isQuiet(invite.wrap)).toBe(false);
    // mediaKeySender: a kind-20016 rumor.
    const rumor = await buildRumor(me.pubkey, peer.pubkey, "{}", [], { kind: 20016 });
    const key = await createGiftWrappedDM("{}", peer.pubkey, undefined, rumor, { ttl: signalTtlFor("media_key") });
    expect(isQuiet(key.wrap)).toBe(true);
  });

  it("rooms: an edit marks every member's wrap, a message none", async () => {
    const roomId = createRoom([peer.pubkey, third.pubkey], "room");
    await editDM(roomId, TARGET, "fixed", Math.floor(Date.now() / 1000) - 60);
    expect(isQuiet(only(peer.pubkey))).toBe(true);
    expect(isQuiet(only(third.pubkey))).toBe(true);
    expect(isQuiet(only(me.pubkey))).toBe(false);

    h.published.length = 0;
    await sendDM(roomId, "hi all");
    expect(h.published).toHaveLength(3);
    expect(h.published.some((p) => isQuiet(p.event))).toBe(false);
  });
});
