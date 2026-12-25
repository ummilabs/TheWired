/** A space we were removed from goes away, and we are told why, as far as the server tells. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import "fake-indexeddb/auto";

vi.mock("@/lib/api/moderation", () => ({ fetchMyStanding: vi.fn() }));
vi.mock("@/lib/nostr/groupSubscriptions", () => ({ leaveClientSpace: vi.fn(), closeBgChatSub: vi.fn() }));

import { store, resetAll } from "@/store";
import { addSpace } from "@/store/slices/spacesSlice";
import { fetchMyStanding } from "@/lib/api/moderation";
import type { Space } from "@/types/space";
import { leaveRemovedSpace } from "../leaveRemovedSpace";

const ID = "sp";
const space = (over: Partial<Space> = {}): Space => ({
  id: ID,
  name: "Night School",
  hostRelay: "wss://relay.test",
  mode: "read-write",
  isPrivate: false,
  adminPubkeys: [],
  memberPubkeys: ["a".repeat(64)],
  feedPubkeys: [],
  creatorPubkey: "b".repeat(64),
  createdAt: 1,
  ...over,
});

const server = (answer: Awaited<ReturnType<typeof fetchMyStanding>> | null) =>
  answer
    ? vi.mocked(fetchMyStanding).mockResolvedValue(answer)
    : vi.mocked(fetchMyStanding).mockRejectedValue(new Error("404"));
const listed = () => store.getState().spaces.list.length === 1;
const said = () => store.getState().notifications.notifications.map((n) => [n.title, n.body]);

beforeEach(() => {
  vi.mocked(fetchMyStanding).mockReset();
  store.dispatch(resetAll());
  store.dispatch(addSpace(space()));
});

describe("leaveRemovedSpace", () => {
  it("a ban with an end says until when", async () => {
    server({ member: false, ban: { expiresAt: Date.UTC(2031, 4, 6, 12) / 1000 } });
    await leaveRemovedSpace(ID);
    expect(listed()).toBe(false);
    expect(said()).toEqual([
      ["Removed from space", expect.stringMatching(/^You are banned from Night School until .*2031.*\.$/)],
    ]);
  });

  it("a ban without one says no time", async () => {
    server({ member: false, ban: {} });
    await leaveRemovedSpace(ID);
    expect(said()).toEqual([["Removed from space", "You are banned from Night School."]]);
  });

  it("someone who was kicked, or left on another device, is no longer a member", async () => {
    server({ member: false, ban: null });
    await leaveRemovedSpace(ID);
    expect(listed()).toBe(false);
    expect(said()).toEqual([["Removed from space", "You are no longer a member of Night School."]]);
  });

  it("a member keeps the space, whatever the caller saw", async () => {
    server({ member: true, ban: null });
    await leaveRemovedSpace(ID);
    await leaveRemovedSpace(ID, "refused");
    await leaveRemovedSpace(ID, "hidden");
    expect(listed()).toBe(true);
    expect(said()).toEqual([]);
  });

  it("without the server's word the space stays, unless there is other proof", async () => {
    server(null);
    await leaveRemovedSpace(ID);
    expect(listed()).toBe(true);
    await leaveRemovedSpace(ID, "refused");
    expect(listed()).toBe(false);
    expect(said()).toEqual([["Removed from space", "You are no longer a member of Night School."]]);
  });

  it("'not found' may be a deleted space or a closed one, and claims neither", async () => {
    for (const answer of [null, { member: false, ban: null }]) {
      store.dispatch(resetAll());
      store.dispatch(addSpace(space()));
      server(answer);
      await leaveRemovedSpace(ID, "hidden");
      expect(listed()).toBe(false);
      expect(said()).toEqual([["Space removed", "Night School no longer exists, or you are no longer in it."]]);
    }
  });

  it("'not found' because of a ban says so", async () => {
    server({ member: false, ban: {} });
    await leaveRemovedSpace(ID, "hidden");
    expect(said()).toEqual([["Removed from space", "You are banned from Night School."]]);
  });

  it("two checks at once tell once", async () => {
    server({ member: false, ban: null });
    await Promise.all([leaveRemovedSpace(ID), leaveRemovedSpace(ID, "refused")]);
    expect(said()).toHaveLength(1);
  });

  it("a space that isn't on the list, or that only its relay knows, isn't asked about", async () => {
    server({ member: false, ban: null });
    await leaveRemovedSpace("elsewhere", "refused");
    expect(said()).toEqual([]);
    store.dispatch(resetAll());
    store.dispatch(addSpace(space({ spaceType: "nip29-native" })));
    await leaveRemovedSpace(ID);
    expect(listed()).toBe(true);
    await leaveRemovedSpace(ID, "refused");
    expect(listed()).toBe(false);
    expect(fetchMyStanding).not.toHaveBeenCalled();
  });
});
