/**
 * Relay-run spaces: the member list comes from the relay (kind 39002). When it
 * moves, the open feed asks again, as it does after a sync with the backend.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import "fake-indexeddb/auto";

vi.mock("@/lib/nostr/groupSubscriptions", async (orig) => ({
  ...(await orig<typeof import("@/lib/nostr/groupSubscriptions")>()),
  switchSpaceChannel: vi.fn(),
}));

import { createEventPipeline } from "@/lib/nostr/eventPipeline";
import { switchSpaceChannel } from "@/lib/nostr/groupSubscriptions";
import { store, resetAll } from "@/store";
import { setSpaces, setChannels, setActiveSpace, setActiveChannel } from "@/store/slices/spacesSlice";
import type { NostrEvent } from "@/types/nostr";
import type { Space, SpaceChannel } from "@/types/space";

const G = "g1";
const RELAY = "9".repeat(64);
const [A, B] = ["a".repeat(64), "b".repeat(64)];

const space: Space = {
  id: G,
  hostRelay: "wss://groups.example.com",
  name: "G",
  isPrivate: false,
  adminPubkeys: [],
  memberPubkeys: [A, B],
  feedPubkeys: [],
  mode: "read-write",
  creatorPubkey: "c".repeat(64),
  createdAt: 0,
  spaceType: "nip29-native",
  relayPubkey: RELAY,
};
const wall: SpaceChannel = {
  id: "wall",
  spaceId: G,
  type: "notes",
  label: "wall",
  position: 0,
  isDefault: true,
  adminOnly: false,
  slowModeSeconds: 0,
  feedMode: "all",
};

let seq = 0;
const list = (members: string[], pubkey = RELAY): NostrEvent => ({
  id: String(++seq).padStart(64, "0"),
  pubkey,
  created_at: Math.floor(Date.now() / 1000) + seq,
  kind: 39002,
  tags: [["d", G], ...members.map((m) => ["p", m])],
  content: "",
  sig: "0".repeat(128),
});

const pipeline = createEventPipeline({
  dispatch: store.dispatch,
  getState: store.getState,
  verifier: { verify: async () => true },
  persistence: { putEvent: async () => {}, deleteEvent: async () => {}, deleteAddressableEvent: async () => {} },
  profileCache: { handleProfileEvent: () => {} },
  decryptQueue: { submit: () => true, clear: () => {}, setHandler: () => {} },
});

const asked = () => vi.mocked(switchSpaceChannel).mock.calls.map(([s]) => s.memberPubkeys);

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(setSpaces([space]));
  store.dispatch(setChannels({ spaceId: G, channels: [wall] }));
  store.dispatch(setActiveSpace(G));
  store.dispatch(setActiveChannel(`${G}:wall`));
  vi.mocked(switchSpaceChannel).mockClear();
});

describe("a relay-run space's member list", () => {
  it("has the open feed ask again without someone who was removed, and not for the same list again", async () => {
    await pipeline.processIncomingEvent(list([A]), space.hostRelay);
    await pipeline.processIncomingEvent(list([A]), space.hostRelay);
    expect(asked()).toEqual([[A]]);
  });

  it("changes nothing when it isn't the relay's own", async () => {
    await pipeline.processIncomingEvent(list([A], "e".repeat(64)), space.hostRelay);
    expect(asked()).toEqual([]);
  });
});
