import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { Provider } from "react-redux";
import { act, renderHook } from "@testing-library/react";

vi.mock("@/lib/nostr/groupSubscriptions", () => ({ enterFriendsFeed: vi.fn(), switchSpaceChannel: vi.fn() }));
vi.mock("@/lib/nostr/feedPager", () => ({ loadMoreOf: vi.fn() }));

import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { enterFriendsFeed, switchSpaceChannel } from "@/lib/nostr/groupSubscriptions";
import { FRIENDS_FEED_ID } from "@/features/friends/friendsFeedConstants";
import { setLoaded } from "@/store/slices/feedSlice";
import { setFollowList } from "@/store/slices/identitySlice";
import { addSpace, setActiveChannel, setActiveSpace, setChannels } from "@/store/slices/spacesSlice";
import type { Space, SpaceChannel } from "@/types/space";
import { useFeedPagination } from "../useFeedPagination";

const SPACE = { id: "b", name: "B", mode: "read-write", memberPubkeys: ["pk"], feedPubkeys: [] } as unknown as Space;
const channels = [
  { id: "general", spaceId: "b", type: "chat" },
  { id: "wall", spaceId: "b", type: "notes" },
] as SpaceChannel[];

let store: ReturnType<typeof createTestStore>;
const notesPanel = () => {
  const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
  return renderHook(() => useFeedPagination("notes"), { wrapper }).result;
};

beforeEach(() => {
  vi.clearAllMocks();
  store = createTestStore();
});

describe("a feed that nothing has opened yet", () => {
  it("is left alone while another channel is on screen, whose subscription opening it would close", () => {
    store.dispatch(addSpace(SPACE));
    store.dispatch(setChannels({ spaceId: "b", channels }));
    store.dispatch(setActiveSpace("b"));
    store.dispatch(setActiveChannel("b:general"));
    // ChannelPanel keeps the notes panel of the space before this one mounted.
    const panel = notesPanel();
    expect(switchSpaceChannel).not.toHaveBeenCalled();
    expect(panel.current.meta.hasMore).toBe(false);

    act(() => { store.dispatch(setActiveChannel("b:wall")); });
    expect(vi.mocked(switchSpaceChannel).mock.calls.map(([space, type]) => [space.id, type])).toEqual([["b", "notes"]]);
    act(() => { store.dispatch(setLoaded({ contextId: "b:notes", loadedTo: 0, hasMore: true })); });
    expect(switchSpaceChannel).toHaveBeenCalledTimes(1);
  });

  it("is opened when the follow list arrives after the Friends Feed was selected", () => {
    store.dispatch(setActiveSpace(FRIENDS_FEED_ID));
    store.dispatch(setActiveChannel(`${FRIENDS_FEED_ID}:notes`));
    notesPanel();
    vi.mocked(enterFriendsFeed).mockClear();
    act(() => { store.dispatch(setFollowList({ follows: ["pk"], createdAt: 1 })); });
    expect(vi.mocked(enterFriendsFeed).mock.calls).toEqual([["notes", { refresh: true }]]);
  });
});
