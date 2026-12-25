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

const fixture = vi.hoisted(() => ({
  event: null as NostrEvent | null,
  notes: [] as NostrEvent[],
  trending: [] as NostrEvent[],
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
const saved = vi.hoisted(() => ({ items: [] as { key: string }[], pending: new Map() }));
vi.mock("@/features/saved/savedStore", () => ({
  useSaved: () => saved,
  refreshSaved: () => {},
  peekSaved: () => {},
}));
vi.mock("@/features/spaces/useFeedPagination", () => ({
  useFeedPagination: () => ({
    meta: { isRefreshing: false, isLoadingMore: false, hasMore: false, loadMoreError: null },
    refresh: () => {},
    loadMore: () => {},
  }),
}));
vi.mock("@/lib/api/feeds", () => ({
  getTrending: async () => ({ data: fixture.trending.map((event) => ({ engaged: true, event })) }),
}));
vi.mock("@/features/spaces/FeedToolbar", () => ({ FeedToolbar: () => null }));
vi.mock("@/features/profile/NoteComposer", () => ({ NoteComposer: () => null }));

import { EmbeddedNote } from "../EmbeddedNote";
import { MusicPostMedia } from "../MusicPostMedia";
import { ChatMessage } from "@/features/chat/ChatMessage";
import { DMMessage } from "@/features/dm/DMMessage";
import { DMSidebar } from "@/features/dm/DMSidebar";
import { useLastMessagePreview } from "@/features/dm/useDMContacts";
import { PostsSegment } from "@/features/discover/PostsSegment";
import { FRIENDS_FEED_ID } from "@/features/friends/friendsFeedConstants";
import { ArticleCard } from "@/features/longform/ArticleCard";
import { ArticleReader } from "@/features/longform/ArticleReader";
import { parseLongFormEvent } from "@/features/longform/useLongForm";
import { ReelsView } from "@/features/media/ReelsView";
import { AnnotationsPanel } from "@/features/music/AnnotationsPanel";
import { buildTrackEvent } from "@/features/music/musicEventBuilder";
import { parseTrackEvent } from "@/features/music/trackParser";
import { PollCard } from "@/features/polls/PollCard";
import { MutedProfile } from "@/features/profile/MutedProfile";
import { NoteCard, ProfileNoteCard } from "@/features/profile/NoteCard";
import { NoteThreadPage } from "@/features/profile/NoteThreadPage";
import { SavedTab } from "@/features/saved/SavedTab";
import { useMessageSearch } from "@/features/search/useMessageSearch";
import { NotesFeed } from "@/features/spaces/NotesFeed";
import { ThreadView } from "@/features/spaces/notes/ThreadView";
import { forgetStatuses } from "@/features/status/statusStore";
import { UserStatusView } from "@/features/status/UserStatusView";
import { ZapSummary } from "@/features/wallet/ZapSummary";
import { store as appStore } from "@/store";
import type { DMContact, DMMessage as DM } from "@/store/slices/dmSlice";
import { addEvent, indexChatMessage, indexReel, indexReply, indexSpaceFeed } from "@/store/slices/eventsSlice";
import { setShowReposts } from "@/store/slices/feedPrefsSlice";
import { addFriendRequest } from "@/store/slices/friendRequestSlice";
import { login, setMuteList, type MuteEntry } from "@/store/slices/identitySlice";
import { addAnnotation, addTrack } from "@/store/slices/musicSlice";
import { setActiveSpace } from "@/store/slices/spacesSlice";
import { addZaps } from "@/store/slices/zapsSlice";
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

  describe("a release that somebody shares", () => {
    const cover = "https://pictures.example/cover.jpg";
    const picture = { url: cover, type: "image" as const, matchText: cover };
    /** The store knows a track of TROLL's and one of FRIEND's, both with `title`. */
    function releases(title: string) {
      const store = mutingStore();
      for (const artist of [TROLL, FRIEND]) {
        const audioUrl = `https://api.example/blobs/${"d".repeat(64)}`;
        const track = buildTrackEvent(artist, { title, artist: "Luna", slug: "song", duration: 5, audioUrl, imageUrl: cover, visibility: "public" });
        store.dispatch(addTrack(parseTrackEvent({ ...track, id: artist, sig: "" } as NostrEvent)));
      }
      return store;
    }
    const by = (pubkey: string) => ({ kind: 31683, pubkey, identifier: "song", type: "track" as const, addressableId: `31683:${pubkey}:song` });

    it("in the middle of a note, a message or a DM", () => {
      const byArtist = renderWithProviders(<EmbeddedNote addrRef={by(TROLL)} />, { store: releases(SECRET) });
      expectHidden(BY_ACCOUNT);
      byArtist.unmount();
      const byTitle = renderWithProviders(<EmbeddedNote addrRef={by(FRIEND)} />, { store: releases(SECRET) });
      expectHidden(BY_WORD);
      byTitle.unmount();
      renderWithProviders(<EmbeddedNote addrRef={by(FRIEND)} />, { store: releases("a fine tune") });
      expect(screen.getByText("a fine tune")).toBeTruthy();
    });

    it("among the music a note ends with: only that one", () => {
      renderWithProviders(<MusicPostMedia media={[]} refs={[by(FRIEND), by(TROLL)]} />, { store: releases("a fine tune") });
      expect(screen.getAllByText("a fine tune")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Show" }));
      expect(screen.getAllByText("a fine tune")).toHaveLength(2);
    });

    it("on the note's picture, still as one when that does not load", async () => {
      const { container } = renderWithProviders(<MusicPostMedia media={[picture]} refs={[by(TROLL)]} />, { store: releases(SECRET) });
      expect(container.querySelector("img")).toBeNull();
      expectHidden(BY_ACCOUNT);
      const hero = container.querySelector("img.object-contain")!;
      fireEvent.error(hero);
      await waitFor(() => expect(hero.isConnected).toBe(false));
      expect(screen.getByText(SECRET)).toBeTruthy();
      expect(screen.getAllByRole("button", { name: "Hide" })).toHaveLength(1);
    });

    it("in a poll: the option keeps the words of whoever asks", () => {
      const poll = event(1068, {
        content: "Which one?",
        tags: [
          ["option", "1", "the first"], ["track", "1", by(TROLL).addressableId],
          ["option", "2", "the second"], ["track", "2", by(FRIEND).addressableId],
        ],
      });
      renderWithProviders(<PollCard event={poll} variant="feed" />, { store: releases("a fine tune") });
      expect(screen.getByText("the first")).toBeTruthy();
      expect(screen.getAllByText("a fine tune")).toHaveLength(1);
    });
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
    renderWithProviders(<ThreadView note={root} expanded onToggle={() => {}} />, { store });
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

  it("saved note and article: neither says whose it is, and each can be taken off the list", () => {
    const note = troll();
    const article = event(30023, { pubkey: TROLL, tags: [["d", "a"], ["title", SECRET]] });
    saved.items = [{ key: `e:${note.id}` }, { key: `a:30023:${TROLL}:a` }];
    const page = { scrollParent: document.body, feedRef: null, listKey: "saved", initialAnchor: null };
    renderWithProviders(inList(<SavedTab virtual={page} />), { store: mutingStore(note, article) });
    expect(screen.getAllByText(BY_ACCOUNT)).toHaveLength(2);
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(screen.queryByText(/^By/)).toBeNull();
    expect(screen.getAllByRole("button", { name: "Remove from saved" })).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: "Show" })[1]);
    expect(screen.getByText(SECRET)).toBeTruthy();
    expect(screen.getByText(/^By/)).toBeTruthy();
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

  it("posts in Discover, judged by their title too", async () => {
    const video = (title: string, over: Partial<NostrEvent> = {}) =>
      event(21, { tags: [["title", title]], sig: "s", ...over });
    fixture.trending = [video("a fine video"), video(`${SECRET}!`, { pubkey: TROLL }), video(SECRET)];
    fixture.event = fixture.trending[0];
    renderWithProviders(inList(<PostsSegment query="" scrollEl={document.createElement("div")} />), {
      store: mutingStore(...fixture.trending),
    });
    expect(await screen.findByText("a fine video")).toBeTruthy();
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

  it("what was written with a zap: the zap still counts", () => {
    const store = mutingStore();
    const zap = (receiptId: string, zapper: string | null, comment: string, createdAt: number) =>
      ({ targetEventId: "note", receiptId, zapper, comment, createdAt, msat: 200_000 });
    store.dispatch(addZaps([
      zap("a", FRIEND, "a fine note", 1),
      zap("b", TROLL, `${SECRET}!`, 2),
      zap("c", null, SECRET, 3), // nobody's name on it
    ]));
    renderWithProviders(<ZapSummary eventId="note" />, { store });
    const chip = screen.getByTitle("See who zapped");
    expect(chip.textContent).toBe("600a fine note"); // the newest that is left
    nothingOfIt();
    fireEvent.click(chip);
    const list = screen.getByRole("dialog");
    expect(list.textContent).toContain("600 sats· 3 zaps");
    expect(list.textContent).toContain("a fine note");
    nothingOfIt();
  });

  it("statuses", async () => {
    const says = (pubkey: string, content: string) =>
      event(30315, { pubkey, content, tags: [["d", "general"]], sig: "0".repeat(128) });
    statuses.push(says("ef".repeat(32), "a fine status"), says(TROLL, SECRET), says(FRIEND, SECRET));
    // They are kept outside Redux and follow the app's own store.
    appStore.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    appStore.dispatch(setMuteList({ mutes: mutingStore().getState().identity.muteList, createdAt: 1 }));
    forgetStatuses();
    renderWithProviders(<>{statuses.map(({ pubkey }) => <UserStatusView key={pubkey} pubkey={pubkey} on="card" />)}</>);
    expect(await screen.findByText("a fine status")).toBeTruthy();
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
