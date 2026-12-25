/**
 * The views that show an event cover one tagged with a content warning:
 * before the reveal neither its words nor its media are on the page.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fireEvent, renderHook, screen, waitFor, act } from "@testing-library/react";
import { Provider } from "react-redux";
import { VirtuosoMockContext } from "react-virtuoso";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import type { NostrEvent } from "@/types/nostr";

const fixture = vi.hoisted(() => ({
  event: null as NostrEvent | null,
  media: [] as NostrEvent[],
  ids: [] as string[],
  saved: { items: [] as { key: string }[], pending: new Map() },
}));

// Names and replies are looked up over relays: these tests stay off the network.
vi.hoisted(() => {
  globalThis.WebSocket = class {
    readyState = 0;
    send() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
  } as unknown as typeof WebSocket;
});
vi.mock("@/components/content/useEmbeddedEvent", () => ({
  useEmbeddedEvent: () => ({ event: fixture.event, status: "ready", loading: false }),
}));
vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: () => {} }) }));
/** What the relays say when they are asked for statuses. */
const statuses = vi.hoisted(() => [] as NostrEvent[]);
vi.mock("@/lib/nostr/relayFetch", () => ({
  fetchPage: async () => ({ events: statuses, answered: 1, complete: true }),
}));
vi.mock("@/lib/nostr/verifyWorkerBridge", () => ({ verifyBridge: { verify: async () => true } }));
vi.mock("@/features/spaces/spaceSelectors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/spaces/spaceSelectors")>()),
  selectSpaceMediaEvents: () => fixture.media,
  selectSpaceRootNotes: () => fixture.media,
  selectSpaceRootNoteIds: () => fixture.ids,
}));
vi.mock("@/features/spaces/useFeedPagination", () => ({
  useFeedPagination: () => ({
    meta: { isRefreshing: false, isLoadingMore: false, hasMore: false, loadMoreError: null },
    refresh: () => {},
    loadMore: () => {},
  }),
}));
vi.mock("@/features/spaces/FeedToolbar", () => ({ FeedToolbar: () => null }));
vi.mock("@/features/profile/NoteComposer", () => ({ NoteComposer: () => null }));
vi.mock("@/features/saved/savedStore", () => ({
  useSaved: () => fixture.saved,
  refreshSaved: () => {},
  peekSaved: () => {},
}));

import { EmbeddedNote } from "../EmbeddedNote";
import { imageCache } from "@/lib/cache/imageCache";
import { useMessageSearch } from "@/features/search/useMessageSearch";
import type { SpaceChannel } from "@/types/space";
import { ChatMessage } from "@/features/chat/ChatMessage";
import { selectChatMessages } from "@/features/chat/chatSelectors";
import { setActiveChannel, setActiveSpace } from "@/store/slices/spacesSlice";
import { ArticleCard } from "@/features/longform/ArticleCard";
import { ArticleReader } from "@/features/longform/ArticleReader";
import { parseLongFormEvent } from "@/features/longform/useLongForm";
import { ReelsView } from "@/features/media/ReelsView";
import { PollNoteCard } from "@/features/polls/PollNoteCard";
import { NoteCard } from "@/features/profile/NoteCard";
import { MediaFeed } from "@/features/spaces/MediaFeed";
import { NotesFeed } from "@/features/spaces/NotesFeed";
import { NoteThreadPage } from "@/features/profile/NoteThreadPage";
import { SavedTab } from "@/features/saved/SavedTab";
import { ThreadView } from "@/features/spaces/notes/ThreadView";
import { UserStatusView } from "@/features/status/UserStatusView";
import { addEvent, indexChatMessage, indexEditedMessage, indexReel, indexReply } from "@/store/slices/eventsSlice";

const HOST = "secret.example";
/** No profile is loaded here, so the author's name is the start of their key. */
const AUTHOR_NAME = "abababab...";
let n = 0;

function flagged(kind: number, tags: string[][] = [], content = `hidden words https://${HOST}/a.png`): NostrEvent {
  return {
    id: (++n).toString(16).padStart(64, "0"),
    pubkey: "ab".repeat(32),
    created_at: 1_700_000_000,
    kind,
    tags: [["content-warning", "spoilers"], ...tags],
    content,
    sig: "",
  };
}

/** Pictures asked for without being on the page (`new Image()` preloads). */
const preloads: string[] = [];
class PreloadSpy {
  complete = false;
  onload = null;
  onerror = null;
  addEventListener() {}
  removeEventListener() {}
  decode() {
    return Promise.resolve();
  }
  set src(url: string) {
    preloads.push(url);
  }
}

/** The words or the media host anywhere in the markup, attributes included, or in a preload. */
function leaks(): string[] {
  const html = document.body.innerHTML + preloads.join(" ");
  return ["hidden words", HOST].filter((s) => html.includes(s));
}

function expectCovered() {
  expect(screen.getAllByText("Content warning: spoilers").length).toBeGreaterThan(0);
  expect(leaks()).toEqual([]);
  fireEvent.click(screen.getAllByRole("button", { name: "Show" })[0]);
  expect(leaks().length).toBeGreaterThan(0);
}

const inList = (ui: React.ReactElement) => (
  <VirtuosoMockContext.Provider value={{ viewportHeight: 900, itemHeight: 300 }}>{ui}</VirtuosoMockContext.Provider>
);

beforeEach(() => {
  localStorage.clear();
  fixture.event = null;
  fixture.media = [];
  fixture.ids = [];
  preloads.length = 0;
  vi.stubGlobal("Image", PreloadSpy);
});
afterEach(() => vi.unstubAllGlobals());

describe("content warning at each call site", () => {
  it("(control) a preload counts as a leak", () => {
    imageCache.preloadMany([`https://${HOST}/control.png`]);
    expect(leaks()).toEqual([HOST]);
  });

  it("note card", () => {
    renderWithProviders(<NoteCard event={flagged(1)} />);
    expectCovered();
  });

  it("space notes feed", () => {
    fixture.media = [flagged(1)];
    fixture.ids = fixture.media.map((e) => e.id);
    renderWithProviders(inList(<NotesFeed />));
    expectCovered();
  });

  it("embedded note", () => {
    fixture.event = flagged(1);
    renderWithProviders(<EmbeddedNote idRef={{ id: fixture.event.id }} />);
    expectCovered();
  });

  it("embedded article", () => {
    fixture.event = flagged(30023, [["d", "a"], ["title", "hidden words"], ["image", `https://${HOST}/c.png`]]);
    renderWithProviders(<EmbeddedNote addrRef={{ kind: 30023, pubkey: fixture.event.pubkey, identifier: "a" }} />);
    expectCovered();
  });

  it("poll in a feed", () => {
    renderWithProviders(<PollNoteCard event={flagged(1068, [["option", "a", "hidden words"], ["option", "b", "no"]])} />);
    expectCovered();
  });

  it("media grid tile, caption included", () => {
    fixture.media = [flagged(1)];
    renderWithProviders(inList(<MediaFeed />));
    expectCovered();
  });

  it("a covered media tile still names its author, once", () => {
    fixture.media = [flagged(1)];
    renderWithProviders(inList(<MediaFeed />));
    expect(screen.getAllByText(AUTHOR_NAME)).toHaveLength(1);
    expectCovered();
    expect(screen.getAllByText(AUTHOR_NAME)).toHaveLength(1);
  });

  it("a note flagged by label only is covered", () => {
    const event = { ...flagged(1), tags: [["L", "content-warning"], ["l", "spoilers", "content-warning"]] };
    renderWithProviders(<NoteCard event={event} />);
    expectCovered();
  });

  it("media grid tiles of one note open together", () => {
    fixture.media = [flagged(1, [], `hidden words https://${HOST}/a.png https://${HOST}/b.png`)];
    renderWithProviders(inList(<MediaFeed />));
    expect(screen.getAllByRole("button", { name: "Show" })).toHaveLength(2);
    expectCovered();
    expect(screen.queryByRole("button", { name: "Show" })).toBeNull();
  });

  it("embedded poll", () => {
    fixture.event = flagged(1068, [["option", "a", "hidden words"], ["option", "b", "no"]]);
    renderWithProviders(<EmbeddedNote idRef={{ id: fixture.event.id }} />);
    expectCovered();
  });

  /** A plain or flagged note with one flagged reply, in the store. */
  function thread(root: NostrEvent) {
    const store = createTestStore();
    const reply = flagged(1, [["e", root.id, "", "root"]]);
    store.dispatch(addEvent(root));
    store.dispatch(addEvent(reply));
    store.dispatch(indexReply({ parentEventId: root.id, eventId: reply.id }));
    return store;
  }
  const plain = (): NostrEvent => ({ ...flagged(1, [], "open words"), tags: [] });

  it("reply under a note in a feed", () => {
    const root = plain();
    renderWithProviders(<ThreadView note={root} expanded onToggle={() => {}} />, { store: thread(root) });
    expectCovered();
  });

  it("note page: the note and its replies, each on its own", () => {
    const root = flagged(1);
    renderWithProviders(<NoteThreadPage noteId={root.id} />, { store: thread(root) });
    expect(screen.getAllByRole("button", { name: "Show" })).toHaveLength(2);
    expectCovered();
    expect(screen.getAllByRole("button", { name: "Show" })).toHaveLength(1);
  });

  it("reel tile", () => {
    const store = createTestStore();
    const reel = flagged(22, [["title", "hidden words"], ["thumb", `https://${HOST}/t.png`]], "");
    store.dispatch(addEvent(reel));
    store.dispatch(indexReel({ contextId: "global", eventId: reel.id }));
    renderWithProviders(<ReelsView />, { store });
    expectCovered();
  });

  it("article card and reader", () => {
    const article = parseLongFormEvent(
      flagged(30023, [["d", "a"], ["title", "hidden words"], ["image", `https://${HOST}/c.png`]]),
    );
    const card = renderWithProviders(<ArticleCard article={article} onClick={() => {}} />);
    expectCovered();
    card.unmount();
    // Revealed on the card: the reader does not ask again.
    renderWithProviders(<ArticleReader article={article} onBack={() => {}} />);
    expect(leaks().length).toBeGreaterThan(0);
  });

  it("article reader opened from a link", () => {
    const article = parseLongFormEvent(
      flagged(30023, [["d", "b"], ["title", "hidden words"], ["image", `https://${HOST}/c.png`]]),
    );
    renderWithProviders(<ArticleReader article={article} onBack={() => {}} />);
    expect(screen.getAllByText(AUTHOR_NAME)).toHaveLength(1);
    expectCovered();
    expect(screen.getAllByText(AUTHOR_NAME)).toHaveLength(1);
  });

  it("saved note and article, each on its own", () => {
    const store = createTestStore();
    const note = flagged(1);
    const article = flagged(30023, [["d", "c"], ["title", "hidden words"], ["image", `https://${HOST}/c.png`]]);
    for (const e of [note, article]) store.dispatch(addEvent(e));
    fixture.saved.items = [{ key: `e:${note.id}` }, { key: `a:30023:${article.pubkey}:c` }];
    const page = { scrollParent: document.body, feedRef: null, listKey: "saved", initialAnchor: null };
    renderWithProviders(inList(<SavedTab virtual={page} />), { store });
    expect(screen.getAllByRole("button", { name: "Show" })).toHaveLength(2);
    expectCovered();
    expect(screen.getAllByRole("button", { name: "Show" })).toHaveLength(1);
  });

  const chat = {
    isEdited: false,
    isOwnMessage: false,
    canModDelete: false,
    canEdit: false,
    onDeleteForMe: () => {},
    onDeleteForEveryone: () => {},
    onModDelete: () => {},
    onEdit: () => {},
  };

  it("chat message", () => {
    const event = flagged(9);
    renderWithProviders(<ChatMessage event={event} displayContent={event.content} {...chat} />);
    expectCovered();
  });

  /** An unflagged message whose edit carries the warning, in the store. */
  function editedLater() {
    const store = createTestStore();
    const original: NostrEvent = { ...flagged(9), tags: [] };
    const edit = flagged(9, [["e", original.id, "", "edit"]]);
    for (const e of [original, edit]) store.dispatch(addEvent(e));
    store.dispatch(indexEditedMessage({ originalId: original.id, editEventId: edit.id }));
    store.dispatch(indexChatMessage({ groupId: "s1:c1", eventId: original.id }));
    return { store, original, edit };
  }

  it("chat message flagged by its edit", () => {
    const { store, original } = editedLater();
    store.dispatch(setActiveSpace("s1"));
    store.dispatch(setActiveChannel("s1:c1"));
    const [view] = selectChatMessages(store.getState());
    expect(view.event).toEqual(original);
    renderWithProviders(<ChatMessage {...chat} {...view} />, { store });
    expectCovered();
  });

  it("reply preview and search result of a message flagged by its edit", async () => {
    const { store, original } = editedLater();
    const reply: NostrEvent = { ...flagged(9, [], "me too"), tags: [["q", original.id]] };
    renderWithProviders(<ChatMessage event={reply} displayContent="me too" {...chat} />, { store });
    expect(screen.getByText("Content warning: spoilers")).toBeTruthy();
    expect(leaks()).toEqual([]);
    await expectSearchCovered(store);
  });

  async function expectSearchCovered(store: ReturnType<typeof createTestStore>) {
    const channels = [{ id: "c1", spaceId: "s1", type: "chat", label: "chat", isDefault: true }] as unknown as SpaceChannel[];
    const { result } = renderHook(() => useMessageSearch({ mode: "space", spaceId: "s1", channels }), {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });
    act(() => result.current.setQuery("hidden"));
    await waitFor(() => expect(result.current.results.map((r) => r.content)).toEqual(["Content warning: spoilers"]));
  }

  it("a search result says the warning, not the words", async () => {
    const store = createTestStore();
    const event = flagged(9);
    store.dispatch(addEvent(event));
    store.dispatch(indexChatMessage({ groupId: "s1:c1", eventId: event.id }));
    await expectSearchCovered(store);
  });

  it("the reply preview above a chat message says the warning, not the words", () => {
    const store = createTestStore();
    const target = flagged(9);
    store.dispatch(addEvent(target));
    const reply: NostrEvent = { ...flagged(9, [], "me too"), tags: [["q", target.id]] };
    renderWithProviders(<ChatMessage event={reply} displayContent="me too" {...chat} />, { store });
    expect(screen.getByText("Content warning: spoilers")).toBeTruthy();
    expect(leaks()).toEqual([]);
  });

  it("a status is left out: its one line has no room for a cover", async () => {
    const covered = { ...flagged(30315, [["d", "general"]]), sig: "0".repeat(128) };
    const open = { ...covered, id: "f".repeat(64), pubkey: "cd".repeat(32), tags: [["d", "general"]], content: "a fine status" };
    statuses.push(covered, open);
    renderWithProviders(<>{statuses.map(({ pubkey }) => <UserStatusView key={pubkey} pubkey={pubkey} on="card" />)}</>);
    expect(await screen.findByText("a fine status")).toBeTruthy();
    expect(leaks()).toEqual([]);
  });
});
