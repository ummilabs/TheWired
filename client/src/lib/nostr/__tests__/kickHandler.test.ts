import { describe, it, expect, beforeEach, vi } from "vitest";
import "fake-indexeddb/auto";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { addEvent } from "@/store/slices/eventsSlice";
import { addSpace } from "@/store/slices/spacesSlice";
import { setMembers } from "@/store/slices/spaceConfigSlice";
import type { NostrEvent } from "@/types/nostr";
import type { Space, SpaceMember } from "@/types/space";

vi.mock("@/lib/api/spaces", () => ({ fetchMySpaces: vi.fn() }));
vi.mock("@/lib/api/moderation", () => ({ fetchMyStanding: vi.fn() }));
vi.mock("@/lib/nostr/groupSubscriptions", () => ({
  enterClientSpace: vi.fn(),
  leaveClientSpace: vi.fn(),
  switchSpaceChannel: vi.fn(),
  openBgChatSub: vi.fn(),
  closeBgChatSub: vi.fn(),
  enterFriendsFeed: vi.fn(),
  leaveFriendsFeed: vi.fn(),
  switchFriendsFeedChannel: vi.fn(),
}));
vi.mock("@/lib/db/spaceStore", () => ({
  removeSpaceFromStore: vi.fn(),
  addSpaceToStore: vi.fn(),
  updateSpaceInStore: vi.fn(),
  loadSpaces: vi.fn().mockResolvedValue([]),
  saveSpaces: vi.fn(),
}));
vi.mock("@/lib/db/spaceMembersStore", () => ({
  removeMembers: vi.fn().mockResolvedValue(undefined),
  saveMembers: vi.fn().mockResolvedValue(undefined),
  loadAllMembers: vi.fn().mockResolvedValue({}),
  loadMembers: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/db/lastChannelCache", () => ({
  removeLastChannel: vi.fn(),
  getLastChannel: vi.fn(),
  setLastChannel: vi.fn(),
}));

import * as spacesApi from "@/lib/api/spaces";
import { fetchMyStanding } from "@/lib/api/moderation";
import { handlePotentialKick } from "../kickHandler";

const fetchMySpaces = vi.mocked(spacesApi.fetchMySpaces);

const ME = "a".repeat(64);
const HOST = "wss://relay.test";
const REFUSED = "auth-required: not a member of this group";
const SPACE_ID = "space-kick-1";
const EVENT_ID = "deadbeef" + "0".repeat(56);

function makeEvent(overrides: Partial<NostrEvent> = {}): NostrEvent {
  return {
    id: EVENT_ID,
    pubkey: ME,
    created_at: 1_700_000_000,
    kind: 9,
    tags: [["h", SPACE_ID]],
    content: "hello",
    sig: "f".repeat(128),
    ...overrides,
  };
}

function makeSpace(overrides: Partial<Space> = {}): Space {
  return {
    id: SPACE_ID,
    name: "My Space",
    hostRelay: HOST,
    mode: "read-write",
    isPrivate: false,
    adminPubkeys: [],
    memberPubkeys: [ME],
    feedPubkeys: [],
    creatorPubkey: "b".repeat(64),
    createdAt: 1_000_000,
    ...overrides,
  };
}

function makeMember(pubkey: string): SpaceMember {
  return { pubkey, roles: [], joinedAt: 1_000_000 };
}

/** The server's list of the spaces this account is in. */
function serverSays(...ids: string[]) {
  fetchMySpaces.mockResolvedValue({ data: ids.map((id) => ({ space: { id } })) } as never);
}

const listed = () => store.getState().spaces.list.map((s) => s.id);
const notices = () => store.getState().notifications.notifications.filter((n) => n.title === "Removed from space");

beforeEach(() => {
  store.dispatch(resetAll());
  fetchMySpaces.mockReset();
  serverSays();
  // An older server, which has no such answer.
  vi.mocked(fetchMyStanding).mockReset().mockRejectedValue(new Error("404"));
});

describe("handlePotentialKick", () => {
  it("ignores success=true OK responses (publish accepted)", async () => {
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(addEvent(makeEvent()));
    store.dispatch(addSpace(makeSpace()));

    await handlePotentialKick(EVENT_ID, true, "", HOST);

    expect(fetchMySpaces).not.toHaveBeenCalled();
    expect(store.getState().spaces.list).toHaveLength(1);
  });

  it("ignores rejections that aren't the membership-gate reason", async () => {
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(addEvent(makeEvent()));
    store.dispatch(addSpace(makeSpace()));

    // Generic relay errors must NOT trigger cleanup. NIP-42 pre-AUTH challenges
    // come back as "auth-required: " too; ensure those aren't misread as kicks.
    await handlePotentialKick(EVENT_ID, false, "auth-required: please authenticate first", HOST);
    await handlePotentialKick(EVENT_ID, false, "rate-limited: too many events", HOST);
    await handlePotentialKick(EVENT_ID, false, "blocked: spam content", HOST);

    expect(fetchMySpaces).not.toHaveBeenCalled();
    expect(store.getState().spaces.list).toHaveLength(1);
  });

  it("no-op if the rejected event isn't in our local store", async () => {
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(addSpace(makeSpace()));
    // No addEvent — we can't resolve the event → no-op.

    await handlePotentialKick(EVENT_ID, false, "auth-required: not a member of this group", HOST);

    expect(fetchMySpaces).not.toHaveBeenCalled();
    expect(store.getState().spaces.list).toHaveLength(1);
  });

  it("no-op if the event has no h-tag (not space-scoped)", async () => {
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(addEvent(makeEvent({ tags: [["p", "someone"]] })));
    store.dispatch(addSpace(makeSpace()));

    await handlePotentialKick(EVENT_ID, false, "auth-required: not a member of this group", HOST);

    expect(fetchMySpaces).not.toHaveBeenCalled();
    expect(store.getState().spaces.list).toHaveLength(1);
  });

  it("no-op if not logged in", async () => {
    store.dispatch(addEvent(makeEvent()));
    store.dispatch(addSpace(makeSpace()));
    // identity.pubkey is null

    await handlePotentialKick(EVENT_ID, false, "auth-required: not a member of this group", HOST);

    expect(fetchMySpaces).not.toHaveBeenCalled();
    expect(store.getState().spaces.list).toHaveLength(1);
  });

  it("removes the space and says so when the server no longer lists it", async () => {
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(addEvent(makeEvent()));
    store.dispatch(addSpace(makeSpace()));
    store.dispatch(setMembers({ spaceId: SPACE_ID, members: [makeMember(ME)] }));
    serverSays("some-other-space");

    await handlePotentialKick(EVENT_ID, false, REFUSED, HOST);

    expect(listed()).toEqual([]);
    expect(notices()).toHaveLength(1);
    expect(notices()[0].body).toContain("My Space");
  });

  it("says it was a ban, and until when, if the server tells", async () => {
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(addEvent(makeEvent()));
    store.dispatch(addSpace(makeSpace()));
    vi.mocked(fetchMyStanding).mockResolvedValue({ member: false, ban: { expiresAt: Date.UTC(2031, 4, 6, 12) / 1000 } });

    await handlePotentialKick(EVENT_ID, false, REFUSED, HOST);

    expect(listed()).toEqual([]);
    expect(notices().map((n) => n.body)).toEqual([
      expect.stringMatching(/^You are banned from My Space until .*2031.*\.$/),
    ]);
  });

  it("keeps the space while the server lists it, whichever relay refused the message", async () => {
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(addEvent(makeEvent()));
    store.dispatch(addSpace(makeSpace()));
    serverSays(SPACE_ID);

    await handlePotentialKick(EVENT_ID, false, REFUSED, HOST);
    await handlePotentialKick(EVENT_ID, false, REFUSED, "wss://elsewhere.test");

    expect(listed()).toEqual([SPACE_ID]);
    expect(notices()).toEqual([]);
  });

  it("keeps the space when the server cannot be asked", async () => {
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(addEvent(makeEvent()));
    store.dispatch(addSpace(makeSpace()));
    fetchMySpaces.mockRejectedValue(new Error("network"));

    await handlePotentialKick(EVENT_ID, false, REFUSED, HOST);

    expect(listed()).toEqual([SPACE_ID]);
    expect(notices()).toEqual([]);
  });

  it("an event for several spaces: only the one the server no longer lists goes", async () => {
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(addEvent(makeEvent({ kind: 31683, tags: [["h", SPACE_ID], ["h", "space-2"]] })));
    store.dispatch(addSpace(makeSpace()));
    store.dispatch(addSpace(makeSpace({ id: "space-2", name: "Second" })));
    serverSays(SPACE_ID);

    await handlePotentialKick(EVENT_ID, false, REFUSED, HOST);

    expect(listed()).toEqual([SPACE_ID]);
    expect(notices().map((n) => n.body)).toEqual(["You are no longer a member of Second."]);
  });

  it("several refused messages at once: one notification", async () => {
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(addEvent(makeEvent()));
    store.dispatch(addSpace(makeSpace()));

    await Promise.all([1, 2, 3].map(() => handlePotentialKick(EVENT_ID, false, REFUSED, HOST)));

    expect(listed()).toEqual([]);
    expect(notices()).toHaveLength(1);
  });

  it("does nothing when another account signed in while the server was asked", async () => {
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(addEvent(makeEvent()));
    store.dispatch(addSpace(makeSpace()));
    fetchMySpaces.mockImplementation(async () => {
      store.dispatch(login({ pubkey: "c".repeat(64), signerType: "nip07" }));
      return { data: [] } as never;
    });

    await handlePotentialKick(EVENT_ID, false, REFUSED, HOST);

    expect(listed()).toEqual([SPACE_ID]);
  });

  describe("a relay-native group, which no server knows", () => {
    beforeEach(() => {
      store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
      store.dispatch(addEvent(makeEvent()));
      store.dispatch(addSpace(makeSpace({ spaceType: "nip29-native" })));
    });

    it("goes when its own host relay refused the message", async () => {
      await handlePotentialKick(EVENT_ID, false, REFUSED, `${HOST}/`);

      expect(fetchMySpaces).not.toHaveBeenCalled();
      expect(listed()).toEqual([]);
      expect(notices()).toHaveLength(1);
    });

    it("stays when another relay did", async () => {
      await handlePotentialKick(EVENT_ID, false, REFUSED, "wss://elsewhere.test");

      expect(listed()).toEqual([SPACE_ID]);
    });

    it("stays while the host relay's own member list has us", async () => {
      store.dispatch(setMembers({ spaceId: SPACE_ID, members: [makeMember(ME)] }));

      await handlePotentialKick(EVENT_ID, false, REFUSED, HOST);

      expect(listed()).toEqual([SPACE_ID]);
    });
  });
});
