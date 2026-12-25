/**
 * "5 minutes ago" has to move on while nothing on screen changes. These views
 * once stayed fresh by accident, because every incoming event re-rendered them;
 * they no longer do, so each label keeps its own time (`TimeAgo`).
 */
import { Profiler, type ReactNode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "./helpers/renderWithProviders";
import { createTestStore, type TestStore } from "./helpers/createTestStore";
import { VirtualViewport, virtualListSettled } from "./helpers/virtualList";
import { addEvent, indexChatMessage, indexReply } from "@/store/slices/eventsSlice";
import { addNotification } from "@/store/slices/notificationSlice";
import { login } from "@/store/slices/identitySlice";
import { addSpace, setActiveChannel, setActiveSpace } from "@/store/slices/spacesSlice";
import type { LongFormArticle } from "@/types/media";
import type { NostrEvent } from "@/types/nostr";
import type { Space, SpaceChannel } from "@/types/space";

vi.mock("@/lib/nostr/subscriptionManager", () => ({
  subscriptionManager: { subscribe: vi.fn(() => "sub"), subscribeOnce: vi.fn(async () => {}), close: vi.fn() },
}));
vi.mock("@/lib/nostr/relayManager", () => ({ relayManager: new Proxy({}, { get: () => () => undefined }) }));
vi.mock("@/lib/nostr/profileCache", () => ({ profileCache: { warmPubkeys: () => {}, searchCached: () => [] } }));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null, loading: false }) }));
vi.mock("@/features/wallet/walletManager", () => ({ loadWalletsForAccount: vi.fn(async () => {}), resetWalletManager: vi.fn() }));
vi.mock("@/features/chat/ChatInput", () => ({ ChatInput: () => null }));
vi.mock("@/features/spaces/usePermissions", () => ({ usePermissions: () => ({ can: () => true, permissions: [] }) }));

import { ChatView } from "@/features/chat/ChatView";
import { EmbeddedNote } from "@/components/content/EmbeddedNote";
import { ArticleCard } from "@/features/longform/ArticleCard";
import { ListenRequestRow } from "@/features/music/ListenRequestRow";
import { ShelfAttributionLine } from "@/features/music/ShelfAttribution";
import { NotificationPanel } from "@/features/notifications/NotificationPanel";
import { ProfileNoteCard } from "@/features/profile/NoteCard";
import { NoteThreadPage } from "@/features/profile/NoteThreadPage";
import { SearchPanel } from "@/features/search/SearchPanel";
import { UserPopoverProvider } from "@/features/profile/UserPopoverContext";
import { WalletProvider } from "@/features/wallet/WalletProvider";

const NOW = 1_760_000_000;
const ME = "a".repeat(64);
const BO = "b".repeat(64);
const SPACE = "space-1";
const CHAT = `${SPACE}:chat-1`;

const CHANNELS = [
  { id: "chat-1", spaceId: SPACE, type: "chat", label: "#chat", position: 0, isDefault: true },
] as unknown as SpaceChannel[];

let serial = 0;
function event(over: Partial<NostrEvent> = {}): NostrEvent {
  const id = (++serial).toString(16).padStart(64, "0");
  return { id, pubkey: BO, kind: 1, created_at: NOW, tags: [], content: "x", sig: "s", ...over };
}

const mount = (ui: ReactNode, store: TestStore) =>
  renderWithProviders(<UserPopoverProvider><WalletProvider>{ui}</WalletProvider></UserPopoverProvider>, { store });

function chatStore() {
  const store = createTestStore();
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  store.dispatch(addSpace({
    id: SPACE, name: "Space", hostRelay: "wss://host.example", mode: "read-write",
    isPrivate: false, adminPubkeys: [], memberPubkeys: [], feedPubkeys: [], creatorPubkey: ME, createdAt: 1,
  } as unknown as Space));
  store.dispatch(setActiveSpace(SPACE));
  store.dispatch(setActiveChannel(CHAT));
  return store;
}

function say(store: TestStore, content: string, created_at = NOW) {
  const e = event({ kind: 9, content, created_at });
  store.dispatch(addEvent(e));
  store.dispatch(indexChatMessage({ groupId: CHAT, eventId: e.id }));
}

/** Minutes go by; each brings a note from elsewhere. */
function minutes(store: TestStore, n: number) {
  for (let i = 0; i < n; i++) {
    act(() => {
      vi.advanceTimersByTime(60_000);
      store.dispatch(addEvent(event({ pubkey: "c".repeat(64) })));
    });
  }
}

beforeEach(() => {
  serial = 0;
  localStorage.clear();
  // Only the clock and the shared interval, which also run by themselves: the
  // virtual list needs both to settle.
  vi.useFakeTimers({ now: NOW * 1000, shouldAdvanceTime: true, toFake: ["Date", "setInterval", "clearInterval"] });
});
afterEach(() => { vi.useRealTimers(); });

describe("a quiet chat channel while notes arrive elsewhere", () => {
  const openChat = (store: TestStore, onRender = () => {}) =>
    mount(
      <VirtualViewport height={600} rowHeight={50}>
        <Profiler id="chat" onRender={onRender}><ChatView /></Profiler>
      </VirtualViewport>, store);

  it("moves each message's time on", async () => {
    const store = chatStore();
    say(store, "hello");
    openChat(store);
    await virtualListSettled();
    expect(screen.getByText("just now")).toBeInTheDocument();
    minutes(store, 5);
    expect(screen.getByText("5 minutes ago")).toBeInTheDocument();
    minutes(store, 35);
    expect(screen.getByText("40 minutes ago")).toBeInTheDocument();
  });

  it("renders once a minute for a new message, never for old ones, and stops when closed", async () => {
    const store = chatStore();
    for (let day = 10; day < 200; day++) say(store, `old ${day}`, NOW - day * 86_400);
    const commits = vi.fn();
    const view = openChat(store, commits);
    await virtualListSettled();
    expect(vi.getTimerCount()).toBe(1); // one interval for all rows
    commits.mockClear();
    minutes(store, 10);
    expect(commits).not.toHaveBeenCalled();
    act(() => say(store, "new"));
    commits.mockClear();
    minutes(store, 10);
    expect(commits).toHaveBeenCalledTimes(10);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("other views that show an age", () => {
  const show = (ui: ReactNode, store = createTestStore()) => {
    mount(ui, store);
    return store;
  };

  it("note page: replies", () => {
    const store = createTestStore();
    const root = event();
    const reply = event({ content: "reply", tags: [["e", root.id, "", "root"]] });
    store.dispatch(addEvent(root));
    store.dispatch(addEvent(reply));
    store.dispatch(indexReply({ parentEventId: root.id, eventId: reply.id }));
    show(<NoteThreadPage noteId={root.id} />, store);
    expect(screen.getByText("just now")).toBeInTheDocument();
    minutes(store, 5);
    expect(screen.getByText("5m ago")).toBeInTheDocument();
  });

  it("note card, and the parent note it opens", () => {
    const store = createTestStore();
    const root = event();
    const reply = event({ content: "reply", tags: [["e", root.id, "", "root"]] });
    store.dispatch(addEvent(root));
    show(<ProfileNoteCard showThreadContext item={{ event: reply, repostedEventId: null, reposterPubkey: null }} />, store);
    fireEvent.click(screen.getByText("View parent post"));
    expect(screen.getAllByText("just now")).toHaveLength(2);
    minutes(store, 5);
    expect(screen.getAllByText("5m ago")).toHaveLength(2);
  });

  it("quoted note", () => {
    const store = createTestStore();
    const quoted = event();
    store.dispatch(addEvent(quoted));
    show(<EmbeddedNote idRef={{ id: quoted.id }} />, store);
    minutes(store, 5);
    expect(screen.getByText(/5m$/)).toBeInTheDocument();
  });

  it("article card", () => {
    const store = show(
      <ArticleCard article={{ title: "T", publishedAt: NOW, hashtags: [] } as unknown as LongFormArticle} />);
    minutes(store, 5);
    expect(screen.getByText("5 minutes ago")).toBeInTheDocument();
  });

  it("who posted a track to a space", () => {
    const store = show(<ShelfAttributionLine postedBy={[{ pubkey: BO, at: NOW }] as never} />);
    minutes(store, 5);
    expect(screen.getByText(/5m ago/)).toBeInTheDocument();
  });

  it("who asked to listen", () => {
    const group = { key: "g", proposerPubkey: BO, targetRef: `31683:${ME}:t`, createdAt: NOW, rowIds: ["1"] };
    const store = show(<ListenRequestRow group={group as never} />);
    minutes(store, 5);
    expect(screen.getByText("5 minutes ago")).toBeInTheDocument();
  });

  it("notification list", () => {
    const store = createTestStore();
    store.dispatch(addNotification({ id: "n", type: "mention", title: "T", body: "B", timestamp: NOW * 1000 } as never));
    show(<NotificationPanel onClose={() => {}} />, store);
    minutes(store, 5);
    expect(screen.getByText("5m ago")).toBeInTheDocument();
  });

  it("message search results", async () => {
    const store = chatStore();
    say(store, "needle");
    show(<SearchPanel mode="space" spaceId={SPACE} channels={CHANNELS} onClose={() => {}} onJumpToMessage={() => {}} />, store);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "needle" } });
    expect(await screen.findByText("just now")).toBeInTheDocument();
    // The results arrive outside act: on a slow machine a label is on screen
    // for a moment before it listens to the clock (its interval).
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    minutes(store, 5);
    expect(screen.getByText("5 minutes ago")).toBeInTheDocument();
  });
});
