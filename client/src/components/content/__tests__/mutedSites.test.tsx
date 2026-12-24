/**
 * The views that show what other people wrote, with the mute list applied.
 * A conversation puts a line in the place of what is muted, and "Show" brings
 * back the real thing; a list leaves it out.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import { VirtuosoMockContext } from "react-virtuoso";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";
import type { NostrEvent } from "@/types/nostr";

const fixture = vi.hoisted(() => ({ event: null as NostrEvent | null, notes: [] as NostrEvent[] }));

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
vi.mock("@/features/spaces/useFeedPagination", () => ({
  useFeedPagination: () => ({
    meta: { isRefreshing: false, isLoadingMore: false, hasMore: false, loadMoreError: null },
    refresh: () => {},
    loadMore: () => {},
  }),
}));
vi.mock("@/features/spaces/FeedToolbar", () => ({ FeedToolbar: () => null }));
vi.mock("@/features/profile/NoteComposer", () => ({ NoteComposer: () => null }));

import { EmbeddedNote } from "../EmbeddedNote";
import { ChatMessage } from "@/features/chat/ChatMessage";
import { DMMessage } from "@/features/dm/DMMessage";
import { DMSidebar } from "@/features/dm/DMSidebar";
import { useLastMessagePreview } from "@/features/dm/useDMContacts";
import { FRIENDS_FEED_ID } from "@/features/friends/friendsFeedConstants";
import { ArticleCard } from "@/features/longform/ArticleCard";
import { ArticleReader } from "@/features/longform/ArticleReader";
import { parseLongFormEvent } from "@/features/longform/useLongForm";
import { ReelsView } from "@/features/media/ReelsView";
import { AnnotationsPanel } from "@/features/music/AnnotationsPanel";
import { MutedProfile } from "@/features/profile/MutedProfile";
import { NoteCard, ProfileNoteCard } from "@/features/profile/NoteCard";
import { NoteThreadPage } from "@/features/profile/NoteThreadPage";
import { useMessageSearch } from "@/features/search/useMessageSearch";
import { NotesFeed } from "@/features/spaces/NotesFeed";
import { ThreadView } from "@/features/spaces/notes/ThreadView";
import type { DMContact, DMMessage as DM } from "@/store/slices/dmSlice";
import { addEvent, indexChatMessage, indexReel, indexReply, indexSpaceFeed } from "@/store/slices/eventsSlice";
import { setShowReposts } from "@/store/slices/feedPrefsSlice";
import { addFriendRequest } from "@/store/slices/friendRequestSlice";
import { login, setMuteList, type MuteEntry } from "@/store/slices/identitySlice";
import { addAnnotation } from "@/store/slices/musicSlice";
import { setActiveSpace } from "@/store/slices/spacesSlice";
import type { SpaceChannel } from "@/types/space";

const ME = "11".repeat(32);
const TROLL = "ab".repeat(32);
const FRIEND = "cd".repeat(32);
const SECRET = "the butler did it";
let n = 0;

function event(kind: number, over: Partial<NostrEvent> = {}): NostrEvent {
  return {
    id: (++n).toString(16).padStart(64, "0"),
    pubkey: FRIEND,
    created_at: 1_700_000_000 + n,
    kind,
    tags: [],
    content: "open words",
    sig: "",
    ...over,
  };
}

/** The person mutes one account, one word and one hashtag. */
function mutingStore(...events: NostrEvent[]) {
  const store = createTestStore();
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  const mutes: MuteEntry[] = [
    { type: "pubkey", value: TROLL },
    { type: "word", value: "butler" },
    { type: "tag", value: "finale" },
  ];
  store.dispatch(setMuteList({ mutes, createdAt: 1 }));
  for (const e of events) store.dispatch(addEvent(e));
  return store;
}

const BY_ACCOUNT = "Blocked message";
const BY_WORD = "Hidden: has a word you muted";
const BY_HASHTAG = "Hidden: has a hashtag you muted";

function expectLine(label: string) {
  expect(screen.getAllByText(label)).toHaveLength(1);
  expect(document.body.innerHTML).not.toContain(SECRET);
}

/** A line stands in for it, and "Show" brings the words back. */
function expectHidden(label: string) {
  expectLine(label);
  fireEvent.click(screen.getByRole("button", { name: "Show" }));
  expect(document.body.textContent).toContain(SECRET);
}

const inList = (ui: React.ReactElement) => (
  <VirtuosoMockContext.Provider value={{ viewportHeight: 900, itemHeight: 300 }}>{ui}</VirtuosoMockContext.Provider>
);

beforeEach(() => {
  localStorage.clear();
  resetRetainedStateForTests();
  fixture.event = null;
});

describe("a conversation puts a line in the place of what is muted", () => {
  const troll = () => event(1, { pubkey: TROLL, content: SECRET });
  const spoiler = () => event(1, { content: SECRET });

  it("note card", () => {
    renderWithProviders(<NoteCard event={troll()} />, { store: mutingStore() });
    expectHidden(BY_ACCOUNT);
  });

  it("note card, by a word", () => {
    renderWithProviders(<NoteCard event={spoiler()} />, { store: mutingStore() });
    expectHidden(BY_WORD);
  });

  it("the note a repost repeats", () => {
    const original = troll();
    const repost = event(6, { tags: [["e", original.id]], content: "" });
    const item = { event: repost, repostedEventId: original.id, reposterPubkey: FRIEND };
    renderWithProviders(<ProfileNoteCard item={item} />, { store: mutingStore(original, repost) });
    expectHidden(BY_ACCOUNT);
  });

  it("the note above a reply on a card", () => {
    const parent = spoiler();
    const reply = event(1, { content: "so true", tags: [["e", event(1).id, "", "root"], ["e", parent.id, "", "reply"]] });
    const item = { event: reply, repostedEventId: null, reposterPubkey: null };
    renderWithProviders(<ProfileNoteCard item={item} showThreadContext />, { store: mutingStore(parent, reply) });
    fireEvent.click(screen.getByRole("button", { name: "View parent post" }));
    expect(screen.getByText("so true")).toBeTruthy();
    expectHidden(BY_WORD);
  });

  it("quoted note and quoted article", () => {
    fixture.event = troll();
    const quoted = renderWithProviders(<EmbeddedNote idRef={{ id: fixture.event.id }} />, { store: mutingStore() });
    expectHidden(BY_ACCOUNT);
    quoted.unmount();
    fixture.event = event(30023, { tags: [["d", "a"], ["title", SECRET]] });
    renderWithProviders(<EmbeddedNote addrRef={{ kind: 30023, pubkey: FRIEND, identifier: "a" }} />, { store: mutingStore() });
    expectHidden(BY_WORD);
  });

  /** A root with a reply the person muted and an answer to that reply. */
  function thread(root: NostrEvent, muted: NostrEvent) {
    const answer = event(1, { content: "well said", tags: [["e", root.id, "", "root"], ["e", muted.id, "", "reply"]] });
    const store = mutingStore(root, muted, answer);
    for (const e of [muted, answer]) store.dispatch(indexReply({ parentEventId: root.id, eventId: e.id }));
    return store;
  }

  it("replies under a note: the answers to a muted one stay", () => {
    const root = event(1);
    const store = thread(root, { ...troll(), tags: [["e", root.id, "", "root"]] });
    renderWithProviders(<ThreadView eventId={root.id} author={root.pubkey} expanded onToggle={() => {}} />, { store });
    expect(screen.getByText("well said")).toBeTruthy();
    expectHidden(BY_ACCOUNT);
  });

  it("note page: the note itself and its replies", () => {
    const root = troll();
    const store = thread(root, { ...spoiler(), tags: [["e", root.id, "", "root"]] });
    renderWithProviders(<NoteThreadPage noteId={root.id} />, { store });
    expect(screen.getByText("well said")).toBeTruthy();
    expectLine(BY_ACCOUNT);
    expectLine(BY_WORD);
    for (const show of screen.getAllByRole("button", { name: "Show" })) fireEvent.click(show);
    expect(screen.getAllByText(SECRET)).toHaveLength(2);
  });

  it("article card and reader", () => {
    const article = parseLongFormEvent(event(30023, { tags: [["d", "a"], ["title", "Review"], ["summary", SECRET]], content: "x" }));
    const card = renderWithProviders(<ArticleCard article={article} onClick={() => {}} />, { store: mutingStore() });
    expectHidden(BY_WORD);
    card.unmount();
    resetRetainedStateForTests();
    const inText = parseLongFormEvent(event(30023, { tags: [["d", "b"], ["title", SECRET]], content: "x" }));
    renderWithProviders(<ArticleReader article={inText} onBack={() => {}} />, { store: mutingStore() });
    expectHidden(BY_WORD);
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

  it("chat message, judged by the text that is shown", () => {
    const harmless = event(9);
    const edited = renderWithProviders(<ChatMessage event={harmless} displayContent={SECRET} {...chat} />, { store: mutingStore() });
    expectHidden(BY_WORD);
    edited.unmount();
    const takenBack = event(9, { content: SECRET });
    const kept = renderWithProviders(<ChatMessage event={takenBack} displayContent="never mind" {...chat} />, { store: mutingStore() });
    expect(screen.getByText("never mind")).toBeTruthy();
    kept.unmount();
    const tagged = <ChatMessage event={event(9)} displayContent="open words" editTags={[["t", "finale"]]} {...chat} />;
    renderWithProviders(tagged, { store: mutingStore() });
    expect(screen.getByText(BY_HASHTAG)).toBeTruthy();
    expect(screen.queryByText("open words")).toBeNull();
  });

  it("the line above a chat message that answers a muted one", () => {
    const target = event(9, { content: SECRET });
    const reply = event(9, { content: "me too", tags: [["q", target.id]] });
    renderWithProviders(<ChatMessage event={reply} displayContent="me too" {...chat} />, { store: mutingStore(target) });
    expect(screen.getByText("me too")).toBeTruthy();
    expectLine(BY_WORD);
  });

  const dm = (over: Partial<DM> = {}): DM => ({
    id: `m${++n}`,
    senderPubkey: FRIEND,
    content: SECRET,
    createdAt: 1_700_000_000,
    wrapId: `w${n}`,
    ...over,
  });

  it("direct message, an answer to one, and the preview in the list", () => {
    const secret = dm({ rumorId: "77".repeat(32) });
    const row = renderWithProviders(<DMMessage message={secret} partnerPubkey={FRIEND} isGrouped={false} />, { store: mutingStore() });
    expectHidden(BY_WORD);
    row.unmount();

    const answer = dm({ content: "I know", replyToWrapId: secret.rumorId });
    renderWithProviders(<DMMessage message={answer} partnerPubkey={FRIEND} isGrouped={false} allMessages={[secret, answer]} />, {
      store: mutingStore(),
    });
    expect(screen.getByText("I know")).toBeTruthy();
    expectLine(BY_WORD);

    const contact = { pubkey: FRIEND, lastMessagePreview: SECRET } as DMContact;
    const previewOf = (last: DM) => {
      const base = mutingStore().getState();
      const store = createTestStore({ identity: base.identity, dm: { ...base.dm, messages: { [FRIEND]: [last] } } });
      return renderHook(() => useLastMessagePreview(contact), {
        wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
      }).result.current;
    };
    expect(previewOf(secret)).toBe(BY_WORD);
    expect(previewOf(dm({ senderPubkey: ME }))).toBe(SECRET);
  });

  it("the text of a friend request: the request itself stays", () => {
    const store = mutingStore();
    const from = (pubkey: string, message: string) =>
      store.dispatch(addFriendRequest({ id: message, pubkey, message, createdAt: 1, status: "pending", direction: "incoming" }));
    from(FRIEND, SECRET);
    from("ef".repeat(32), "we met at the fair");
    renderWithProviders(<DMSidebar activePartner={null} onSelectContact={() => {}} />, { store });
    fireEvent.click(screen.getByRole("button", { name: /Friends/ }));
    expect(screen.getAllByRole("button", { name: "Accept" })).toHaveLength(2);
    expect(screen.getByText("we met at the fair")).toBeTruthy();
    expect(screen.queryByText(SECRET)).toBeNull();
  });

  it("nothing the person wrote is hidden from them", () => {
    const mine = event(1, { pubkey: ME, content: SECRET });
    renderWithProviders(<NoteCard event={mine} />, { store: mutingStore() });
    expect(screen.getByText(SECRET)).toBeTruthy();
  });
});

describe("a muted account's own profile", () => {
  it("holds everything back as one, and then shows everything", () => {
    const post = event(1, { pubkey: TROLL, content: SECRET });
    const byOther = event(1, { content: `${SECRET}!` });
    renderWithProviders(
      <MutedProfile pubkey={TROLL} className="">
        <NoteCard event={post} />
        <NoteCard event={byOther} />
      </MutedProfile>,
      { store: mutingStore() },
    );
    expectLine("Posts are hidden because you blocked this account");
    fireEvent.click(screen.getByRole("button", { name: "Show posts" }));
    expect(screen.getByText(SECRET)).toBeTruthy();
    expect(screen.queryByText(BY_ACCOUNT)).toBeNull();
    // Only this account was asked for.
    expect(screen.getByText(BY_WORD)).toBeTruthy();
  });

  it("changes nothing on any other profile", () => {
    renderWithProviders(<MutedProfile pubkey={FRIEND} className=""><p>posts</p></MutedProfile>, { store: mutingStore() });
    expect(screen.getByText("posts")).toBeTruthy();
  });
});

describe("a list leaves out what is muted", () => {
  const listed = () => [
    event(1, { content: "a fine post" }),
    event(1, { pubkey: TROLL, content: SECRET }),
    event(1, { content: SECRET }),
  ];
  const nothingOfIt = () => {
    expect(document.body.innerHTML).not.toContain(SECRET);
    for (const label of [BY_ACCOUNT, BY_WORD, BY_HASHTAG]) expect(screen.queryByText(label)).toBeNull();
  };

  function feedOf(spaceId: string, posts: NostrEvent[], others: NostrEvent[] = []) {
    const store = mutingStore(...posts, ...others);
    store.dispatch(setShowReposts(true));
    store.dispatch(setActiveSpace(spaceId));
    for (const e of posts) store.dispatch(indexSpaceFeed({ contextId: `${spaceId}:notes`, eventId: e.id }));
    return renderWithProviders(inList(<NotesFeed />), { store });
  }

  it("space notes", () => {
    feedOf("s1", listed());
    expect(screen.getByText("a fine post")).toBeTruthy();
    nothingOfIt();
  });

  it("a repost in the Feed, judged by the note it repeats", () => {
    const notes = listed();
    // Without its "p" tag a repost does not say whose note it is.
    const reposts = notes.map((o) => event(6, { tags: [["e", o.id]], content: "" }));
    feedOf(FRIENDS_FEED_ID, reposts, notes);
    expect(screen.getByText("a fine post")).toBeTruthy();
    expect(screen.getAllByText(/Reposted by/)).toHaveLength(1);
    nothingOfIt();
  });

  it("reels", () => {
    const reels = [event(22, { tags: [["title", "a fine reel"]] }), event(22, { tags: [["title", SECRET]] })];
    const store = mutingStore(...reels);
    for (const e of reels) store.dispatch(indexReel({ contextId: "global", eventId: e.id }));
    renderWithProviders(<ReelsView />, { store });
    expect(screen.getByText("a fine reel")).toBeTruthy();
    nothingOfIt();
  });

  it("notes on a track", () => {
    const store = mutingStore();
    const targetRef = `31683:${FRIEND}:song`;
    const annotation = (authorPubkey: string, content: string) => ({
      addressableId: `31686:${authorPubkey}:${content}`,
      eventId: content,
      targetRef,
      authorPubkey,
      content,
      isPrivate: false,
      isPinned: false,
      createdAt: 1,
    });
    for (const a of [annotation(FRIEND, "a fine note"), annotation(TROLL, `${SECRET}?`), annotation(FRIEND, SECRET)]) {
      store.dispatch(addAnnotation(a));
    }
    renderWithProviders(<AnnotationsPanel targetRef={targetRef} targetName="Song" ownerPubkey={FRIEND} />, { store });
    expect(screen.getByText("a fine note")).toBeTruthy();
    expect(screen.getByText("(1)")).toBeTruthy();
    nothingOfIt();
  });

  it("search in a space and in direct messages", async () => {
    const messages = [event(9, { content: "did it rain?" }), event(9, { content: SECRET }), event(9, { pubkey: TROLL, content: "did it" })];
    const base = mutingStore(...messages).getState();
    const dms = [
      { id: "a", senderPubkey: FRIEND, content: "did it hurt?", createdAt: 1, wrapId: "a" },
      { id: "b", senderPubkey: FRIEND, content: SECRET, createdAt: 2, wrapId: "b" },
      { id: "c", senderPubkey: ME, content: SECRET, createdAt: 3, wrapId: "c" },
    ];
    const store = createTestStore({ identity: base.identity, events: base.events, dm: { ...base.dm, messages: { [FRIEND]: dms } } });
    for (const e of messages) store.dispatch(indexChatMessage({ groupId: "s1:c1", eventId: e.id }));
    const channels = [{ id: "c1", spaceId: "s1", type: "chat", label: "chat", isDefault: true }] as unknown as SpaceChannel[];
    const wrapper = ({ children }: { children: React.ReactNode }) => <Provider store={store}>{children}</Provider>;

    const space = renderHook(() => useMessageSearch({ mode: "space", spaceId: "s1", channels }), { wrapper });
    act(() => space.result.current.setQuery("did it"));
    await waitFor(() => expect(space.result.current.results.map((r) => r.content)).toEqual(["did it rain?"]));

    const direct = renderHook(() => useMessageSearch({ mode: "dm", partnerPubkey: FRIEND }), { wrapper });
    act(() => direct.result.current.setQuery("did it"));
    await waitFor(() => expect(direct.result.current.results.map((r) => r.id).sort()).toEqual(["a", "c"]));
  });
});
