import { beforeEach, describe, expect, it, vi } from "vitest";
import { Provider } from "react-redux";
import { MemoryRouter } from "react-router-dom";
import { act, render, screen, waitFor, within } from "@testing-library/react";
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
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("@/features/spaces/notes/NoteFooter", () => ({ NoteFooter: () => null }));

import { store, resetAll } from "@/store";
import { login, setFollowList } from "@/store/slices/identitySlice";
import { setFeedOrder, setFeedSource } from "@/store/slices/feedPrefsSlice";
import {
  setLoaded,
  setLoadMoreError,
  setRankedAvailable,
  setRankedMissing,
  setRankedPage,
  setRefreshFailed,
  setRefreshing,
  setWaiting,
} from "@/store/slices/feedSlice";
import { addEvent, setSpaceFeed } from "@/store/slices/eventsSlice";
import { expectNoAxeViolations } from "@/__tests__/helpers/axe";
import { VirtualViewport } from "@/__tests__/helpers/virtualList";
import { setActiveChannel, setActiveSpace } from "@/store/slices/spacesSlice";
import { UserPopoverProvider } from "@/features/profile/UserPopoverContext";
import { FRIENDS_FEED_ID, friendsFeedKey } from "../friendsFeedConstants";
import { FriendsFeedPanel } from "../FriendsFeedPanel";

const WIRED = friendsFeedKey("notes", "wired");
const picker = () => screen.getByTitle("Choose a feed");

function show() {
  return render(
    <Provider store={store}>
      <MemoryRouter>
        <UserPopoverProvider>
          <VirtualViewport>
            <FriendsFeedPanel />
          </VirtualViewport>
        </UserPopoverProvider>
      </MemoryRouter>
    </Provider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("WebSocket", class { constructor() { throw new Error("no network"); } });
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

describe("the order picker", () => {
  const orders = () => screen.queryByTitle("Choose an order");
  beforeEach(() => void store.dispatch(setFeedSource("everything")));

  it("is there only for the notes of Everything, and only when the server has other orders", () => {
    show();
    expect(orders()).toBeNull();
    act(() => void store.dispatch(setRankedAvailable(false)));
    expect(orders()).toBeNull();
    act(() => void store.dispatch(setRankedAvailable(true)));
    expect(orders()).toHaveTextContent("Live");
    act(() => void store.dispatch(setFeedSource("wired")));
    expect(orders()).toBeNull();
    act(() => void store.dispatch(setFeedSource("everything")));
    act(() => void store.dispatch(setActiveChannel(`${FRIENDS_FEED_ID}:articles`)));
    // The notes stay mounted behind them.
    const [, ofArticles] = screen.getAllByTitle("Choose a feed");
    expect(within(ofArticles.parentElement!).queryByTitle("Choose an order")).toBeNull();
  });

  it("offers live, the algorithm and three tops, with the current one marked, and says who makes them", async () => {
    store.dispatch(setRankedAvailable(true));
    store.dispatch(setFeedOrder("top-24h"));
    show();
    expect(orders()).toHaveTextContent("Top of 24 hours");
    await userEvent.click(orders()!);
    const menu = screen.getByRole("menu", { name: "Choose an order" });
    expect(menu).toHaveAccessibleDescription(/made on The Wired's server and are the same for everyone/);
    expect(within(menu).getAllByRole("menuitemradio").map((i) => [i.textContent, i.getAttribute("aria-checked")])).toEqual([
      ["Live", "false"],
      ["The algorithm", "false"],
      ["Top of 6 hours", "false"],
      ["Top of 24 hours", "true"],
      ["Top of the week", "false"],
    ]);
    await expectNoAxeViolations(menu);
  });

  it("stays when the chosen list is not there, and the Feed says what it shows instead", () => {
    store.dispatch(setRankedAvailable(true));
    store.dispatch(setFeedOrder("top-6h"));
    show();
    expect(screen.queryByText(/available right now/)).toBeNull();
    act(() => void store.dispatch(setRankedMissing("top-6h")));
    expect(orders()).toHaveTextContent("Live");
    expect(screen.getByText('"Top of 6 hours" isn\'t available right now. This is Live.')).toBeInTheDocument();
    act(() => void store.dispatch(setFeedSource("following")));
    expect(screen.queryByText(/available right now/)).toBeNull();
  });

  it("works from the keyboard: saves the choice and opens the notes in it", async () => {
    store.dispatch(setRankedAvailable(true));
    show();
    calls.open.mockClear();
    orders()!.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("menuitemradio", { name: "Live" })).toHaveFocus());
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect(store.getState().feedPrefs.order).toBe("algorithm");
    expect(calls.save).toHaveBeenCalledTimes(1);
    expect(calls.open).toHaveBeenCalledWith("notes");
    expect(orders()).toHaveTextContent("The algorithm");
    await waitFor(() => expect(orders()).toHaveFocus());
  });
});

describe("a list that the server made", () => {
  const KEY = friendsFeedKey("notes", "everything", "algorithm");
  const note = (n: number, at: number) => ({ id: String(n).repeat(64), pubkey: "c".repeat(64), created_at: at, kind: 1, tags: [], content: `note ${n}`, sig: "" });
  const page = (no: number, over: { stale?: boolean; sensitive?: string[] } = {}) =>
    setRankedPage({
      contextId: KEY,
      list: { no, builtAt: Math.floor(Date.now() / 1000) - 3 * 3600, stale: over.stale ?? false },
      hasMore: false,
      sensitive: over.sensitive ?? [],
    });
  const notes = [note(1, 5), note(2, 9), note(3, 7)];

  beforeEach(() => {
    store.dispatch(setFeedSource("everything"));
    store.dispatch(setFeedOrder("algorithm"));
    store.dispatch(setRankedAvailable(true));
    notes.forEach((n) => store.dispatch(addEvent(n)));
    store.dispatch(page(1));
    store.dispatch(setSpaceFeed({ contextId: KEY, eventIds: notes.map((n) => n.id) }));
  });

  it("is on screen in its order", async () => {
    show();
    await waitFor(() => expect(screen.getByText("note 1")).toBeInTheDocument());
    expect(screen.getAllByText(/^note \d$/).map((e) => e.textContent)).toEqual(["note 1", "note 2", "note 3"]);
    expect(screen.queryByText(/This list is/)).toBeNull();
  });

  it("covers a note that the server found sensitive, until it is shown", async () => {
    store.dispatch(page(1, { sensitive: [notes[1].id] }));
    show();
    await waitFor(() => expect(screen.getByText("note 1")).toBeInTheDocument());
    expect(screen.queryByText("note 2")).toBeNull();
    expect(screen.getByText("Content warning")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(screen.getByText("note 2")).toBeInTheDocument();
  });

  it("says how old it is when there is no newer one, or a new one could not be had", () => {
    store.dispatch(page(1, { stale: true }));
    show();
    expect(screen.getByText("This list is 3h old.")).toBeInTheDocument();
    act(() => void store.dispatch(setRefreshFailed({ contextId: KEY })));
    expect(screen.getByText("Couldn't get a new list. This list is 3h old.")).toBeInTheDocument();
  });

  it("a new one starts at its top, more of the same one does not move", async () => {
    const { container } = show();
    await waitFor(() => expect(screen.getByText("note 1")).toBeInTheDocument());
    const scroller = container.querySelector<HTMLElement>(".overflow-y-auto")!;
    scroller.scrollTop = 120;
    act(() => void store.dispatch(page(1)));
    expect(scroller.scrollTop).toBe(120);
    act(() => void store.dispatch(page(2)));
    expect(scroller.scrollTop).toBe(0);
  });

  it("says that the server is out of reach when there is none yet", async () => {
    store.dispatch(setFeedOrder("top-6h"));
    const key = friendsFeedKey("notes", "everything", "top-6h");
    store.dispatch(setLoadMoreError({ contextId: key, value: "server" }));
    show();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't reach the server");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(calls.open).toHaveBeenCalledWith("notes", { refresh: true });
  });

  it("says that it is empty in its own words", () => {
    store.dispatch(setSpaceFeed({ contextId: KEY, eventIds: [] }));
    show();
    expect(screen.getByText("No notes in this list")).toBeInTheDocument();
  });
});
