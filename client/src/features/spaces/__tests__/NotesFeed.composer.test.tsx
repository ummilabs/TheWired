/**
 * A space's notes channel is a feed of its authors' public notes. Someone
 * whose note would show up in it gets a composer there, and the composer says
 * the note is public: inside a space it would otherwise read as "post to this
 * space".
 */
import { useImperativeHandle, type Ref } from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import type { Space } from "@/types/space";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { FRIENDS_FEED_ID } from "@/features/friends/friendsFeedConstants";
import { identitySlice } from "@/store/slices/identitySlice";
import { spacesSlice } from "@/store/slices/spacesSlice";

const ME = "a".repeat(64);
const OTHER = "b".repeat(64);

const h = vi.hoisted(() => ({ space: null as unknown, opened: 0 }));

vi.mock("../spaceSelectors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../spaceSelectors")>()),
  selectSpaceRootNotes: () => [],
  selectSpaceRootNoteIds: () => [],
  selectActiveSpace: () => h.space,
}));
vi.mock("@/features/friends/friendsFeedSelectors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/friends/friendsFeedSelectors")>()),
  selectFriendsFeedNotes: () => [],
  selectFriendsFeedNoteIds: () => [],
}));
vi.mock("../useFeedPagination", () => ({
  useFeedPagination: () => ({
    meta: { isRefreshing: false, isLoadingMore: false, hasMore: false },
    refresh: () => {},
    loadMore: () => {},
  }),
}));
vi.mock("@/features/profile/engagementCollector", () => ({ useEngagementRange: () => () => {} }));
vi.mock("../FeedToolbar", () => ({ FeedToolbar: () => null }));
vi.mock("@/hooks/usePlaybackBarSpacing", () => ({
  usePlaybackBarSpacing: () => ({ scrollPaddingClass: "" }),
}));
vi.mock("@/features/friends/FeedPrefsButton", () => ({ FeedPrefsButton: () => null }));
vi.mock("@/features/profile/NoteComposer", () => ({
  NoteComposer: ({
    prompt,
    notice,
    handleRef,
  }: {
    prompt?: string;
    notice?: string;
    handleRef?: Ref<{ open: () => void }>;
  }) => {
    useImperativeHandle(handleRef, () => ({ open: () => void h.opened++ }), []);
    return (
      <div data-testid="composer">
        <span data-testid="prompt">{prompt ?? ""}</span>
        <span data-testid="notice">{notice ?? ""}</span>
      </div>
    );
  },
}));

import { NotesFeed } from "../NotesFeed";

function space(over: Partial<Space>): Space {
  return {
    id: "s1",
    hostRelay: "wss://relay.test",
    name: "Night Shift",
    isPrivate: false,
    adminPubkeys: [],
    memberPubkeys: [ME, OTHER],
    feedPubkeys: [],
    mode: "read-write",
    creatorPubkey: OTHER,
    createdAt: 0,
    ...over,
  } as Space;
}

function renderIn(active: Space | null, activeSpaceId: string | null = active?.id ?? null) {
  h.space = active;
  return renderWithProviders(<NotesFeed />, {
    preloadedState: {
      identity: { ...identitySlice.getInitialState(), pubkey: ME },
      spaces: {
        ...spacesSlice.getInitialState(),
        activeSpaceId,
        activeChannelId: activeSpaceId ? `${activeSpaceId}:notes` : null,
      },
    },
  });
}

beforeEach(() => {
  h.space = null;
  h.opened = 0;
});

describe("NotesFeed composer", () => {
  it("a member can post from the feed, told that the post is public and why it shows here", () => {
    renderIn(space({}));
    expect(screen.getByTestId("prompt").textContent).toBe("Write a public post");
    expect(screen.getByTestId("notice").textContent).toBe(
      "Public post. It goes on your profile, and shows here because you are a member of Night Shift.",
    );
  });

  it("an empty feed explains itself and offers to write the first post", () => {
    renderIn(space({}));
    expect(screen.getByText("No posts here yet")).toBeTruthy();
    expect(screen.getByText(/shows public posts from people in Night Shift/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Write a post" }));
    expect(h.opened).toBe(1);
  });

  it("no composer for someone whose notes would not show up here", () => {
    renderIn(space({ memberPubkeys: [OTHER] }));
    expect(screen.queryByTestId("composer")).toBeNull();
    expect(screen.queryByRole("button", { name: "Write a post" })).toBeNull();
    expect(screen.getByText("No notes yet from space members")).toBeTruthy();
  });

  it("a read-only space offers it to its feed sources only, members or not", () => {
    const { unmount } = renderIn(space({ mode: "read", feedPubkeys: [OTHER] }));
    expect(screen.queryByTestId("composer")).toBeNull();
    unmount();

    renderIn(space({ mode: "read", memberPubkeys: [], feedPubkeys: [ME] }));
    expect(screen.getByTestId("notice").textContent).toBe(
      "Public post. It goes on your profile, and shows here because you are one of Night Shift's feed sources.",
    );
  });

  it("an encrypted space never offers a public composer", () => {
    renderIn(space({ id: `e2e1-${"0".repeat(32)}` }));
    expect(screen.queryByTestId("composer")).toBeNull();
  });

  it("the personal Feed keeps its plain composer", () => {
    renderIn(null, FRIENDS_FEED_ID);
    expect(screen.getByTestId("composer")).toBeTruthy();
    expect(screen.getByTestId("prompt").textContent).toBe("");
    expect(screen.getByTestId("notice").textContent).toBe("");
  });
});
