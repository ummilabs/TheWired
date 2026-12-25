/**
 * How often a mounted view renders while events it does not show stream in.
 *
 * Every incoming event gives `state.events.entities` a new reference, so a
 * component that selects the whole map (or a selector that hands back a fresh
 * array each time it changes) renders once per event. Each view here is
 * mounted, sent EVENTS unrelated events one dispatch at a time, and must not
 * render at all; then it is sent one event it does show, and must.
 */
import { Profiler, useState, type ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { nip19 } from "nostr-tools";
import { renderWithProviders } from "./helpers/renderWithProviders";
import { createTestStore, type TestStore } from "./helpers/createTestStore";
import {
  addEvent,
  indexChatMessage,
  indexLongForm,
  indexReel,
  indexReply,
  removeEvent,
} from "@/store/slices/eventsSlice";
import { addAlbum, addPlaylist, setActiveDetailId } from "@/store/slices/musicSlice";
import { setSidebarMode } from "@/store/slices/uiSlice";
import { addSpace, setActiveChannel, setActiveSpace, setChannels } from "@/store/slices/spacesSlice";
import { login, setPinnedNotes } from "@/store/slices/identitySlice";
import type { NostrEvent } from "@/types/nostr";
import type { MusicAlbum, MusicPlaylist } from "@/types/music";
import type { Space, SpaceChannel } from "@/types/space";

vi.mock("@/lib/nostr/subscriptionManager", () => ({
  subscriptionManager: { subscribe: vi.fn(() => "sub"), subscribeOnce: vi.fn(async () => {}), close: vi.fn() },
}));
vi.mock("@/lib/nostr/relayManager", () => ({
  // Nothing here may open a socket: every method is a no-op.
  relayManager: new Proxy({}, { get: () => () => undefined }),
  INDEXER_URL_SET: new Set(),
}));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null, loading: false }) }));
vi.mock("@/features/spaces/useFeedPagination", () => ({
  useFeedPagination: () => ({ meta: {}, refresh: () => {}, loadMore: () => {} }),
}));
vi.mock("@/lib/content/parseContent", async (original) => {
  const actual = await original<typeof import("@/lib/content/parseContent")>();
  return { ...actual, parseContent: vi.fn(actual.parseContent) };
});
vi.mock("@/features/wallet/walletManager", () => ({ loadWalletsForAccount: vi.fn(async () => {}), resetWalletManager: vi.fn() }));
vi.mock("@/features/wallet/ZapModal", () => ({ ZapModal: () => <div data-testid="zap" /> }));
vi.mock("@/features/profile/UserPopoverCard", () => ({ UserPopoverCard: () => <div data-testid="popover" /> }));
vi.mock("@/features/music/SearchInput", () => ({ SearchInput: () => null }));
vi.mock("@/features/search/UserSearchInput", () => ({ UserSearchInput: () => null }));
vi.mock("@/features/notifications/NotificationBell", () => ({ NotificationBell: () => null }));
vi.mock("@/components/layout/ThemeQuickPicker", () => ({ ThemeQuickPicker: () => null }));
vi.mock("@/components/layout/useRightPanelContext", () => ({
  useRightPanelContext: () => ({ context: "none", isOpen: false, toggle: () => {} }),
}));

import { parseContent } from "@/lib/content/parseContent";
import { SpaceMusicView } from "@/features/music/SpaceMusicView";
import { ReelsView } from "@/features/media/ReelsView";
import { NoteThreadPage } from "@/features/profile/NoteThreadPage";
import { ProfileNoteCard } from "@/features/profile/NoteCard";
import { usePinnedNotes } from "@/features/profile/usePinnedNotes";
import { useProfileFeed } from "@/features/profile/useProfileNotes";
import { useNoteThread } from "@/features/spaces/useNoteThread";
import { useMessageSearch } from "@/features/search/useMessageSearch";
import { useChat } from "@/features/chat/useChat";
import { useArticle } from "@/features/longform/useArticle";
import { useEmbeddedEvent } from "@/components/content/useEmbeddedEvent";
import { TopBar } from "@/components/layout/TopBar";
import { RichContent } from "@/components/content/RichContent";
import { UserPopoverProvider, useUserPopover } from "@/features/profile/UserPopoverContext";
import { WalletProvider, useZap } from "@/features/wallet/WalletProvider";

const EVENTS = 50;
const ME = "a".repeat(64);
const BO = "b".repeat(64);
const STRANGER = "c".repeat(64);
const SPACE = "space-1";
const CHAT = `${SPACE}:chat-1`;
const MUSIC = `${SPACE}:music-1`;

let serial = 0;
const nextId = () => (++serial).toString(16).padStart(64, "0");

function event(over: Partial<NostrEvent> = {}): NostrEvent {
  return { id: nextId(), pubkey: BO, kind: 1, created_at: 1000 + serial, tags: [], content: "x", sig: "s", ...over };
}

/** Commits of the wrapped tree. */
function counter() {
  let commits = 0;
  return {
    wrap: (children: ReactNode) => <Profiler id="view" onRender={() => { commits++; }}>{children}</Profiler>,
    reset: () => { commits = 0; },
    get commits() { return commits; },
  };
}

function mount(ui: ReactNode, store: TestStore) {
  const count = counter();
  const view = renderWithProviders(<UserPopoverProvider><WalletProvider>{count.wrap(ui)}</WalletProvider></UserPopoverProvider>, { store });
  count.reset();
  return { count, view };
}

/** Render a hook and show what it returned as text, so a test can read it. */
function Probe<T>({ use, show }: { use: () => T; show: (value: T) => string }) {
  return <output data-testid="probe">{show(use())}</output>;
}
const probe = () => screen.getByTestId("probe").textContent;

function send(store: TestStore, e: NostrEvent, ...index: Parameters<TestStore["dispatch"]>[0][]) {
  act(() => {
    store.dispatch(addEvent(e));
    for (const action of index) store.dispatch(action);
  });
}

/** Notes, chat, articles and videos by someone else, somewhere else. */
function stream(store: TestStore) {
  const kinds = [1, 9, 30023, 34236];
  for (let i = 0; i < EVENTS; i++) {
    const e = event({ pubkey: STRANGER, kind: kinds[i % kinds.length], tags: [["d", `s${i}`]] });
    const index = [
      indexReply({ parentEventId: "elsewhere", eventId: e.id }),
      indexChatMessage({ groupId: "other:chat", eventId: e.id }),
      indexLongForm({ contextId: "global", eventId: e.id }),
      indexReel({ contextId: "other", eventId: e.id }),
    ][i % kinds.length];
    send(store, e, index);
  }
}

function spaceStore(channel: string) {
  const store = createTestStore();
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  store.dispatch(addSpace({
    id: SPACE, name: "Space", hostRelay: "wss://host.example", mode: "read-write",
    isPrivate: false, adminPubkeys: [], memberPubkeys: [], feedPubkeys: [], creatorPubkey: ME, createdAt: 1,
  } as unknown as Space));
  store.dispatch(setChannels({
    spaceId: SPACE,
    channels: [
      { id: "chat-1", spaceId: SPACE, type: "chat", label: "#chat", position: 0, isDefault: true },
      { id: "music-1", spaceId: SPACE, type: "music", label: "#music", position: 1 },
    ] as unknown as SpaceChannel[],
  }));
  store.dispatch(setActiveSpace(SPACE));
  store.dispatch(setActiveChannel(channel));
  return store;
}

beforeEach(() => {
  serial = 0;
  localStorage.clear();
});

describe(`renders during ${EVENTS} unrelated events`, () => {
  it("note thread (space feeds)", () => {
    const store = createTestStore();
    const root = event();
    const first = event({ content: "first" });
    send(store, root);
    send(store, first, indexReply({ parentEventId: root.id, eventId: first.id }));
    const { count } = mount(
      <Probe use={() => useNoteThread(root.id, true)} show={(v) => v.replies.map((r) => r.content).join()} />, store);
    stream(store);
    expect(count.commits).toBe(0);
    const older = event({ content: "older", created_at: 1 });
    send(store, older, indexReply({ parentEventId: root.id, eventId: older.id }));
    expect(probe()).toBe("older,first");
  });

  it("note page", () => {
    const store = createTestStore();
    const root = event({ content: "root note" });
    const first = event({ content: "first reply", tags: [["e", root.id, "", "root"]] });
    send(store, root);
    send(store, first, indexReply({ parentEventId: root.id, eventId: first.id }));
    const { count } = mount(<NoteThreadPage noteId={root.id} />, store);
    stream(store);
    expect(count.commits).toBe(0);
    const second = event({ content: "second reply", tags: [["e", root.id, "", "root"]] });
    send(store, second, indexReply({ parentEventId: root.id, eventId: second.id }));
    expect(screen.getByText("second reply")).toBeInTheDocument();
  });

  it("inline replies under a note card", () => {
    const store = createTestStore();
    const root = event({ content: "root note" });
    const first = event({ content: "first reply", tags: [["e", root.id, "", "root"]] });
    send(store, root);
    send(store, first, indexReply({ parentEventId: root.id, eventId: first.id }));
    const { count } = mount(
      <ProfileNoteCard item={{ event: root, repostedEventId: null, reposterPubkey: null }} />, store);
    fireEvent.click(screen.getByText(/View 1/));
    expect(screen.getByText("first reply")).toBeInTheDocument();
    count.reset();
    stream(store);
    expect(count.commits).toBe(0);
    const second = event({ content: "second reply", tags: [["e", root.id, "", "root"]] });
    send(store, second, indexReply({ parentEventId: root.id, eventId: second.id }));
    expect(screen.getByText("second reply")).toBeInTheDocument();
  });

  it("chat messages", () => {
    const store = spaceStore(CHAT);
    const first = event({ kind: 9, content: "hi" });
    send(store, first, indexChatMessage({ groupId: CHAT, eventId: first.id }));
    const { count } = mount(
      <Probe use={useChat} show={(v) => v.messages.map((m) => m.displayContent).join()} />, store);
    stream(store);
    expect(count.commits).toBe(0);
    const second = event({ kind: 9, content: "there" });
    send(store, second, indexChatMessage({ groupId: CHAT, eventId: second.id }));
    expect(probe()).toBe("hi,there");
  });

  it("message search with a query", () => {
    let setQuery = () => {};
    vi.useFakeTimers();
    try {
      const store = spaceStore(CHAT);
      const channels = store.getState().spaces.channels[SPACE];
      const hit = event({ kind: 9, content: "needle one" });
      send(store, hit, indexChatMessage({ groupId: CHAT, eventId: hit.id }));
      const { count } = mount(
        <Probe
          use={() => {
            const search = useMessageSearch({ mode: "space", spaceId: SPACE, channels });
            return { ...search, open: () => search.setQuery("needle") };
          }}
          show={(v) => {
            setQuery = v.open;
            return `${v.isSearching ? "searching " : ""}${v.results.map((r) => r.content).join()}`;
          }}
        />, store);
      act(() => setQuery());
      act(() => { vi.advanceTimersByTime(250); });
      expect(probe()).toBe("needle one");
      count.reset();
      stream(store);
      expect(count.commits).toBe(0);
      // The result list stays live: a new match shows up, a removed one goes.
      const later = event({ kind: 9, content: "needle two" });
      send(store, later, indexChatMessage({ groupId: CHAT, eventId: later.id }));
      act(() => { vi.advanceTimersByTime(250); });
      expect(probe()).toBe("needle two,needle one");
      act(() => { store.dispatch(removeEvent(hit.id)); });
      act(() => { vi.advanceTimersByTime(250); });
      expect(probe()).toBe("needle two");
    } finally {
      vi.useRealTimers();
    }
  });
  it("space music shelf", () => {
    const store = spaceStore(MUSIC);
    const { count } = mount(<SpaceMusicView />, store);
    stream(store);
    expect(count.commits).toBe(0);
    const post = event({ kind: 9, content: "listen", tags: [["h", SPACE], ["r", "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC"]] });
    send(store, post, indexChatMessage({ groupId: MUSIC, eventId: post.id }));
    expect(screen.queryByText(/Nothing on this shelf|No music yet/)).toBeNull();
  });

  it("reels", () => {
    const store = createTestStore();
    store.dispatch(setActiveSpace(SPACE));
    const { count } = mount(<ReelsView />, store);
    expect(screen.getByText("No videos yet")).toBeInTheDocument();
    stream(store);
    expect(count.commits).toBe(0);
    const reel = event({ kind: 34236, tags: [["d", "r"], ["title", "A reel"]] });
    send(store, reel, indexReel({ contextId: SPACE, eventId: reel.id }));
    expect(screen.queryByText("No videos yet")).toBeNull();
  });

  it("pinned notes", () => {
    const store = createTestStore();
    const [one, two] = [event({ content: "one" }), event({ content: "two" })];
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(setPinnedNotes({ noteIds: [one.id, two.id], createdAt: 5 }));
    send(store, one);
    const { count } = mount(
      <Probe use={() => usePinnedNotes(ME)} show={(v) => v.pinnedEvents.map((e) => e.content).join()} />, store);
    stream(store);
    expect(count.commits).toBe(0);
    send(store, two);
    expect(probe()).toBe("two,one");
  });

  it("profile articles", () => {
    const store = createTestStore();
    const article = (title: string, at: number) =>
      event({ kind: 30023, created_at: at, tags: [["d", title], ["title", title]] });
    const first = article("first", 10);
    send(store, first, indexLongForm({ contextId: "global", eventId: first.id }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { count } = mount(
      <Probe use={() => useProfileFeed(BO)} show={(v) => v.articles.map((a) => a.title).join()} />, store);
    // react-redux warns once per selector that returns something new for the same state.
    expect(warn.mock.calls.filter(([m]) => String(m).includes("different result"))).toEqual([]);
    warn.mockRestore();
    count.reset();
    for (let i = 0; i < EVENTS; i++) send(store, event({ pubkey: STRANGER }));
    expect(count.commits).toBe(0);
    const second = article("second", 20);
    send(store, second, indexLongForm({ contextId: "global", eventId: second.id }));
    expect(probe()).toBe("second,first");
  });

  it("article reader by address", () => {
    const store = createTestStore();
    const naddr = nip19.naddrEncode({ kind: 30023, pubkey: BO, identifier: "slug", relays: [] });
    send(store, event({ kind: 30023, created_at: 10, content: "v1", tags: [["d", "slug"]] }));
    const { count } = mount(<Probe use={() => useArticle(naddr)} show={(v) => v.raw?.content ?? "none"} />, store);
    stream(store);
    expect(count.commits).toBe(0);
    send(store, event({ kind: 30023, created_at: 20, content: "v2", tags: [["d", "slug"]] }));
    expect(probe()).toBe("v2");
    send(store, event({ kind: 30023, created_at: 5, content: "v0", tags: [["d", "slug"]] }));
    expect(probe()).toBe("v2");
  });

  it("embedded addressable note", () => {
    const store = createTestStore();
    const ref = { kind: 30023, pubkey: BO, identifier: "slug" };
    const { count } = mount(<Probe use={() => useEmbeddedEvent(ref)} show={(v) => v.event?.content ?? "none"} />, store);
    stream(store);
    expect(count.commits).toBe(0);
    send(store, event({ kind: 30023, content: "v1", tags: [["d", "slug"]] }));
    expect(probe()).toBe("v1");
  });
});

describe("renders during other unrelated updates", () => {
  const album = (n: string) => ({ addressableId: `33123:${BO}:${n}`, title: n, pubkey: BO, eventId: n }) as unknown as MusicAlbum;
  const playlist = (n: string) => ({ addressableId: `30119:${BO}:${n}`, title: n, pubkey: BO, eventId: n }) as unknown as MusicPlaylist;

  it("top bar, while albums and playlists load", () => {
    const store = createTestStore();
    store.dispatch(setSidebarMode("music"));
    store.dispatch(setActiveDetailId({ view: "album-detail", id: album("Open").addressableId }));
    const { count } = mount(<TopBar sidebarExpanded onToggleSidebar={() => {}} />, store);
    for (let i = 0; i < EVENTS; i++) {
      act(() => { store.dispatch(i % 2 ? addAlbum(album(`a${i}`)) : addPlaylist(playlist(`p${i}`))); });
    }
    expect(count.commits).toBe(0);
    act(() => { store.dispatch(addAlbum(album("Open"))); });
    expect(screen.getByText("Open")).toBeInTheDocument();
  });

  it("consumers of the popover and zap contexts, when one opens", () => {
    const consumer = counter();
    function Consumer() {
      const { openUserPopover } = useUserPopover();
      const { openZap } = useZap();
      return (
        <>
          <button onClick={(e) => openUserPopover(BO, e.currentTarget)}>popover</button>
          <button onClick={() => openZap({ recipientPubkey: BO })}>zap</button>
        </>
      );
    }
    // The same element on every render: only a context change can re-render it.
    const element = consumer.wrap(<Consumer />);
    renderWithProviders(<UserPopoverProvider><WalletProvider>{element}</WalletProvider></UserPopoverProvider>);
    consumer.reset();
    fireEvent.click(screen.getByText("popover"));
    fireEvent.click(screen.getByText("zap"));
    expect(screen.getByTestId("popover")).toBeInTheDocument();
    expect(consumer.commits).toBe(0);
  });

  it("rich content, when its card renders again", () => {
    const e = event({ content: "body text", tags: [["emoji", "x", "https://example.com/x.png"]] });
    const noop = () => {};
    function Card() {
      const [n, setN] = useState(0);
      return (
        <>
          <button onClick={() => setN(n + 1)}>again {n}</button>
          {/* The arrays are built inline, as the chat row and note card do. */}
          <RichContent
            content={e.content}
            event={e}
            emojiTags={e.tags.filter((t) => t[0] === "emoji")}
            suppressEventIds={["q"]}
            onMentionClick={noop}
          />
        </>
      );
    }
    renderWithProviders(<Card />);
    vi.mocked(parseContent).mockClear();
    for (let i = 0; i < EVENTS; i++) fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText(`again ${EVENTS}`)).toBeInTheDocument();
    expect(vi.mocked(parseContent).mock.calls.length).toBe(0);
  });
});

describe("the whole event map stays out of components", () => {
  const sources = import.meta.glob(["../**/*.{ts,tsx}", "!../**/__tests__/**"], {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;
  // `useAppSelector((s) => s.events)`, `… => s.events.entities)`, `selectAll(…)`.
  const WHOLE_MAP = /useAppSelector\(\s*\(?(\w+)(?:\s*:\s*\w+)?\)?\s*=>\s*(?:\{\s*return\s+)?(?:\1\.events(?:\.entities)?\s*[,;)}]|eventsSelectors\.select(?:All|Entities)\b)/;

  it("recognises the shapes it looks for", () => {
    for (const bad of [
      "useAppSelector((s) => s.events)",
      "useAppSelector((state) => state.events.entities)",
      "useAppSelector((s) => s.events.entities, shallowEqual)",
      "useAppSelector((s: RootState) => s.events.entities)",
      "useAppSelector((s) => { return s.events; })",
      "useAppSelector((s) => eventsSelectors.selectAll(s.events))",
    ]) expect(bad).toMatch(WHOLE_MAP);
    expect("useAppSelector((s) => s.events.entities[id])").not.toMatch(WHOLE_MAP);
    expect("useAppSelector((s) => s.events.replies[id])").not.toMatch(WHOLE_MAP);
  });

  it("no hook selects it: use useEventsByIds, selectById or selectEventByAddress", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(500);
    expect(Object.keys(sources).filter((file) => WHOLE_MAP.test(sources[file]))).toEqual([]);
  });
});
