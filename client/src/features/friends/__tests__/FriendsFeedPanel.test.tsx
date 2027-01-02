import { beforeEach, describe, expect, it, vi } from "vitest";
import { Provider } from "react-redux";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const calls = vi.hoisted(() => ({ open: vi.fn(), save: vi.fn(), showWaiting: vi.fn(), loadMore: vi.fn() }));
vi.mock("@/lib/nostr/groupSubscriptions", () => ({
  enterFriendsFeed: calls.open,
  switchFriendsFeedChannel: calls.open,
  switchSpaceChannel: vi.fn(),
}));
vi.mock("@/lib/nostr/feedPager", () => ({ loadMoreOf: calls.loadMore, showWaiting: calls.showWaiting }));
vi.mock("../feedPrefsPersistence", () => ({ persistCurrentFeedPrefs: calls.save }));
vi.mock("@/features/profile/NoteComposer", () => ({ NoteComposer: () => null }));

import { store, resetAll } from "@/store";
import { login, setFollowList } from "@/store/slices/identitySlice";
import { setFeedSource } from "@/store/slices/feedPrefsSlice";
import { setLoaded, setLoadMoreError, setRefreshing, setWaiting } from "@/store/slices/feedSlice";
import { addEvent } from "@/store/slices/eventsSlice";
import { setActiveChannel, setActiveSpace } from "@/store/slices/spacesSlice";
import { FRIENDS_FEED_ID, friendsFeedKey } from "../friendsFeedConstants";
import { FriendsFeedPanel } from "../FriendsFeedPanel";

const WIRED = friendsFeedKey("notes", "wired");
const picker = () => screen.getByTitle("Choose a feed");

function show() {
  return render(
    <Provider store={store}>
      <FriendsFeedPanel />
    </Provider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: "a".repeat(64), signerType: "nip07" }));
  store.dispatch(setFollowList({ follows: ["b".repeat(64)], createdAt: 1 }));
  store.dispatch(setActiveSpace(FRIENDS_FEED_ID));
  store.dispatch(setActiveChannel(`${FRIENDS_FEED_ID}:notes`));
});

describe("the feed picker", () => {
  it("names the feed on screen and offers all three, with the current one marked", async () => {
    show();
    expect(picker()).toHaveTextContent("Following");
    await userEvent.click(picker());
    const items = within(screen.getByRole("menu", { name: "Choose a feed" })).getAllByRole("menuitemradio");
    expect(items.map((i) => [i.querySelector("span span")?.textContent, i.getAttribute("aria-checked")])).toEqual([
      ["Following", "true"],
      ["The Wired", "false"],
      ["Everything", "false"],
    ]);
  });

  it("switches, saves the choice and opens the channel that is on screen", async () => {
    show();
    calls.open.mockClear();
    await userEvent.click(picker());
    await userEvent.click(screen.getByRole("menuitemradio", { name: /The Wired/ }));
    expect(store.getState().feedPrefs.source).toBe("wired");
    expect(picker()).toHaveTextContent("The Wired");
    expect(calls.open).toHaveBeenCalledWith("notes");
    expect(calls.save).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes when its button is pressed again", async () => {
    show();
    await userEvent.click(picker());
    await userEvent.click(picker());
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("works from the keyboard", async () => {
    show();
    picker().focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("menuitemradio", { name: /Following/ })).toHaveFocus());
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(store.getState().feedPrefs.source).toBe("everything");
  });
});

describe("somebody who follows nobody", () => {
  it("can still choose, and is shown the way to The Wired", async () => {
    store.dispatch(setFollowList({ follows: [], createdAt: 2 }));
    show();
    expect(screen.getByText("You don't follow anyone yet")).toBeInTheDocument();
    expect(picker()).toHaveTextContent("Following");
    await userEvent.click(screen.getByRole("button", { name: "See what's on The Wired" }));
    expect(picker()).toHaveTextContent("The Wired");
    expect(screen.queryByText("You don't follow anyone yet")).toBeNull();
  });
});

describe("a feed with nothing to show", () => {
  beforeEach(() => void store.dispatch(setFeedSource("wired")));

  it("says that it is loading, not that it is empty", () => {
    store.dispatch(setRefreshing({ contextId: WIRED, value: true }));
    show();
    expect(screen.getByText("Loading notes")).toBeInTheDocument();
    expect(screen.queryByText("No notes on The Wired yet")).toBeNull();
  });

  it("says that it is empty once the relay has answered", () => {
    store.dispatch(setLoaded({ contextId: WIRED, loadedTo: 0, hasMore: false }));
    show();
    expect(screen.getByText("No notes on The Wired yet")).toBeInTheDocument();
    expect(screen.queryByText("No more to load")).toBeNull();
  });

  it("offers the next page when the first held nothing that shows", async () => {
    store.dispatch(setLoaded({ contextId: WIRED, loadedTo: 50, hasMore: true }));
    show();
    expect(screen.queryByText("No notes on The Wired yet")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(calls.loadMore).toHaveBeenCalledWith(WIRED);
  });

  it("says that the relay is out of reach, and tries again", async () => {
    store.dispatch(setLoaded({ contextId: WIRED, loadedTo: 0, hasMore: true }));
    store.dispatch(setLoadMoreError({ contextId: WIRED, value: "unreachable" }));
    show();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't reach The Wired's relay");
    calls.open.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(calls.open).toHaveBeenCalledWith("notes", { refresh: true });
  });
});

describe("posts that wait", () => {
  it("are counted on a button that asks for them", async () => {
    store.dispatch(setFeedSource("wired"));
    store.dispatch(setLoaded({ contextId: WIRED, loadedTo: 0, hasMore: false }));
    const event = { id: "1".repeat(64), pubkey: "c".repeat(64), created_at: 5, kind: 1, tags: [], content: "hi", sig: "" };
    store.dispatch(addEvent(event));
    store.dispatch(setWaiting({ contextId: WIRED, ids: [event.id] }));
    show();
    await userEvent.click(screen.getByRole("button", { name: "1 new note" }));
    expect(calls.showWaiting).toHaveBeenCalledWith(WIRED);
  });
});
