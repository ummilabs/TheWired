/**
 * A feed asks for its people's posts by name, so it has to ask again when they
 * change. Chat asks for the space and is left alone.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import "fake-indexeddb/auto";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import type { Space, SpaceChannelType } from "@/types/space";

vi.mock("@/lib/nostr/groupSubscriptions", () => ({ switchSpaceChannel: vi.fn(), refreshSpaceFeed: vi.fn() }));

import { refreshSpaceFeed, switchSpaceChannel } from "@/lib/nostr/groupSubscriptions";
import { resubscribeActiveChannel, resubscribeMemberFeed } from "../resubscribeActiveChannel";

const [A, B, C] = ["a", "b", "c"].map((c) => c.repeat(64));

function stateWith(type: SpaceChannelType, over: Partial<Space> = {}, activeSpaceId = "sp") {
  const space: Space = {
    id: "sp",
    name: "Night School",
    hostRelay: "wss://relay.test",
    mode: "read-write",
    isPrivate: false,
    adminPubkeys: [],
    memberPubkeys: [A, B],
    feedPubkeys: [],
    creatorPubkey: A,
    createdAt: 1,
    ...over,
  };
  const channel = { id: "ch", spaceId: "sp", type, label: "x", position: 0, isDefault: true, adminOnly: false, slowModeSeconds: 0, feedMode: "all" as const };
  const state = createTestStore({
    spaces: {
      list: [space],
      activeSpaceId,
      activeChannelId: `${activeSpaceId}:ch`,
      subscriptions: {},
      channels: { sp: [channel] },
      channelsLoading: {},
      categories: {},
      layoutRevision: {},
      layoutSupported: {},
      pendingInvites: [],
    },
  }).getState();
  return { state, space };
}

beforeEach(() => vi.clearAllMocks());

describe("resubscribeMemberFeed", () => {
  it.each(["notes", "articles", "music"] as const)("an open %s channel asks for the new list when someone left it", (type) => {
    const { state, space } = stateWith(type);
    resubscribeMemberFeed(state, "sp", [A, B, C]);
    expect(vi.mocked(switchSpaceChannel).mock.calls).toEqual([[space, type, "ch"]]);
    expect(refreshSpaceFeed).not.toHaveBeenCalled();
  });

  it("and when someone joined it", () => {
    const { state } = stateWith("notes");
    resubscribeMemberFeed(state, "sp", [A]);
    expect(switchSpaceChannel).toHaveBeenCalledTimes(1);
  });

  it("a media channel also asks for the notes it takes pictures from", () => {
    const { state, space } = stateWith("media");
    resubscribeMemberFeed(state, "sp", [A, B, C]);
    expect(switchSpaceChannel).toHaveBeenCalledWith(space, "media", "ch");
    expect(vi.mocked(refreshSpaceFeed).mock.calls).toEqual([[space, "notes", true]]);
  });

  it("the same people in another order are no reason to ask", () => {
    const { state } = stateWith("notes");
    resubscribeMemberFeed(state, "sp", [B, A]);
    expect(switchSpaceChannel).not.toHaveBeenCalled();
  });

  it("someone who took another's place is, though the count is the same", () => {
    const { state } = stateWith("notes");
    resubscribeMemberFeed(state, "sp", [A, C]);
    expect(switchSpaceChannel).toHaveBeenCalledTimes(1);
  });

  it("a read-only space shows its sources, whoever its members are", () => {
    const { state } = stateWith("notes", { mode: "read", feedPubkeys: [C] });
    resubscribeMemberFeed(state, "sp", [A, B, C]);
    expect(switchSpaceChannel).not.toHaveBeenCalled();
  });

  it("chat and voice, a space that isn't open and an unknown one are left alone", () => {
    for (const type of ["chat", "voice"] as const) resubscribeMemberFeed(stateWith(type).state, "sp", [A]);
    resubscribeMemberFeed(stateWith("notes", {}, "other").state, "sp", [A]);
    resubscribeMemberFeed(stateWith("notes").state, "nope", [A]);
    expect(switchSpaceChannel).not.toHaveBeenCalled();
  });
});

describe("resubscribeActiveChannel", () => {
  it("asks for the list it is given, which may be newer than the store's", () => {
    const { state, space } = stateWith("notes", { mode: "read", feedPubkeys: [C] });
    const updated = { ...space, feedPubkeys: [B, C] };
    resubscribeActiveChannel(state, updated);
    expect(switchSpaceChannel).toHaveBeenCalledWith(updated, "notes", "ch");
  });
});
