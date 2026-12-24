/** The three lists of replies, with those of strangers behind a button. */
import type { ReactElement } from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";
import type { NostrEvent } from "@/types/nostr";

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
vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: () => {} }) }));

import { NoteCard } from "@/features/profile/NoteCard";
import { NoteThreadPage } from "@/features/profile/NoteThreadPage";
import { FRIENDS_FEED_ID } from "@/features/friends/friendsFeedConstants";
import { ThreadView } from "@/features/spaces/notes/ThreadView";
import { subscriptionManager } from "@/lib/nostr/subscriptionManager";
import { addEvent, indexReply } from "@/store/slices/eventsSlice";
import { login, setFollowList, setMuteList } from "@/store/slices/identitySlice";
import { addSpace, setActiveSpace } from "@/store/slices/spacesSlice";
import type { Space } from "@/types/space";

const ME = "11".repeat(32);
const AUTHOR = "ab".repeat(32);
const FRIEND = "cd".repeat(32);
const STRANGER = "ef".repeat(32);
const MEMBER = "aa".repeat(32);
let n = 0;

function note(pubkey: string, content: string, over: Partial<NostrEvent> = {}): NostrEvent {
  return {
    id: (++n).toString(16).padStart(64, "0"),
    pubkey,
    created_at: 1_700_000_000 + n,
    kind: 1,
    tags: [],
    content,
    sig: "",
    ...over,
  };
}

/** A note of AUTHOR with one reply of each. The person follows FRIEND. */
function thread(replies: Array<[pubkey: string, content: string]>) {
  const root = note(AUTHOR, "the note");
  const store = createTestStore();
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  store.dispatch(setFollowList({ follows: [FRIEND], createdAt: 1 }));
  store.dispatch(addEvent(root));
  for (const [pubkey, content] of replies) {
    const reply = note(pubkey, content, { tags: [["e", root.id, "", "root"]] });
    store.dispatch(addEvent(reply));
    store.dispatch(indexReply({ parentEventId: root.id, eventId: reply.id }));
  }
  return { root, store };
}

const REPLIES: Array<[string, string]> = [
  [STRANGER, "buy my coin"],
  [FRIEND, "well said"],
  [STRANGER, "last chance"],
];

function expectFold() {
  expect(screen.getByText("well said")).toBeTruthy();
  expect(screen.queryByText("buy my coin")).toBeNull();
  const button = screen.getByRole("button", { name: "Show 2 replies from people you don't follow" });
  expect(button.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(button);
  expect(screen.getByText("buy my coin")).toBeTruthy();
  expect(screen.getByText("last chance")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Hide 2 replies from people you don't follow" }));
  expect(screen.queryByText("last chance")).toBeNull();
}

const threadView = (root: NostrEvent) => (
  <ThreadView note={root} expanded onToggle={() => {}} />
);

beforeEach(() => {
  localStorage.clear();
  resetRetainedStateForTests();
});

describe("replies from strangers wait behind a button", () => {
  it("under a note in a feed", () => {
    const { root, store } = thread(REPLIES);
    renderWithProviders(threadView(root), { store });
    expectFold();
  });

  it("on the note's page", () => {
    const { root, store } = thread(REPLIES);
    renderWithProviders(<NoteThreadPage noteId={root.id} />, { store });
    expect(screen.getByText("3 Replies")).toBeTruthy();
    expectFold();
  });

  it("under a note card, and it says so when there are no others", () => {
    const { root, store } = thread(REPLIES);
    const card = renderWithProviders(<NoteCard event={root} />, { store });
    fireEvent.click(screen.getByRole("button", { name: "View 3 replies" }));
    expectFold();
    card.unmount();

    const lonely = thread([[STRANGER, "buy my coin"]]);
    renderWithProviders(<NoteCard event={lonely.root} />, { store: lonely.store });
    fireEvent.click(screen.getByRole("button", { name: "View 1 reply" }));
    expect(screen.queryByText("Loading replies…")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show 1 reply from people you don't follow" }));
    expect(screen.getByText("buy my coin")).toBeTruthy();
  });

  it("a note card shows a stranger's question once the author has answered it", () => {
    const { root, store } = thread([[STRANGER, "when is the show?"]]);
    const question = store.getState().events.replies[root.id][0];
    const answer = note(AUTHOR, "at nine", { tags: [["e", root.id, "", "root"], ["e", question, "", "reply"]] });
    store.dispatch(addEvent(answer));
    store.dispatch(indexReply({ parentEventId: root.id, eventId: answer.id }));
    renderWithProviders(<NoteCard event={root} />, { store });
    fireEvent.click(screen.getByRole("button", { name: "View 2 replies" }));
    expect(screen.getByText("when is the show?")).toBeTruthy();
  });

  it("stays open for a row that leaves the list and comes back", () => {
    const { root, store } = thread(REPLIES);
    const first = renderWithProviders(threadView(root), { store });
    fireEvent.click(screen.getByRole("button", { name: /^Show 2 replies/ }));
    first.unmount();
    renderWithProviders(threadView(root), { store });
    expect(screen.getByText("buy my coin")).toBeTruthy();
  });
});

describe("on a note that is a reply itself", () => {
  const START = "99".repeat(32);

  /** AUTHOR answered the note START; strangers answer that, and one of them has an answer in turn. */
  function middle() {
    const store = createTestStore();
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    store.dispatch(setFollowList({ follows: [FRIEND], createdAt: 1 }));
    // Filed as it is on arrival: under the root, and under the note it answers.
    const answer = (to: string, pubkey: string, content: string) => {
      const reply = note(pubkey, content, { tags: [["e", START, "", "root"], ...(to === START ? [] : [["e", to, "", "reply"]])] });
      store.dispatch(addEvent(reply));
      for (const parentEventId of new Set([START, to])) store.dispatch(indexReply({ parentEventId, eventId: reply.id }));
      return reply;
    };
    const answered = answer(START, AUTHOR, "the note");
    const question = answer(answered.id, STRANGER, "when is the show?");
    answer(answered.id, STRANGER, "buy my coin");
    answer(answered.id, FRIEND, "well said");
    const more = answer(question.id, STRANGER, "and where?");
    answer(more.id, ME, "at nine, in the park");
    return { answered, store };
  }

  const places: Array<[string, (answered: NostrEvent) => ReactElement, open?: RegExp]> = [
    ["under a note in a feed", threadView],
    ["on the note's page", ({ id }) => <NoteThreadPage noteId={id} />],
    ["under a note card", (answered) => <NoteCard event={answered} />, /^View \d replies/],
  ];

  it.each(places)("%s, a stranger who was answered further down is not folded", (_place, list, open) => {
    const { answered, store } = middle();
    renderWithProviders(list(answered), { store });
    if (open) fireEvent.click(screen.getByRole("button", { name: open }));
    expect(screen.getByText("well said")).toBeTruthy();
    expect(screen.getByText("when is the show?")).toBeTruthy();
    expect(screen.queryByText("buy my coin")).toBeNull();
    expect(screen.getByRole("button", { name: "Show 1 reply from people you don't follow" })).toBeTruthy();
  });

  it.each(places)("%s, the replies to the whole conversation are asked for too", (_place, list, open) => {
    const subscribe = vi.spyOn(subscriptionManager, "subscribe");
    const { answered, store } = middle();
    store.dispatch(setActiveSpace(FRIENDS_FEED_ID));
    renderWithProviders(list(answered), { store });
    if (open) fireEvent.click(screen.getByRole("button", { name: open }));
    const asked = subscribe.mock.calls.flatMap(([{ filters }]) => filters).filter((f) => f.kinds?.[0] === 1 && f.limit);
    expect(asked.map((f) => f["#e"])).toEqual([[answered.id], [START]]);
    subscribe.mockRestore();
  });

  it("the page asks for them once it has the note", () => {
    const subscribe = vi.spyOn(subscriptionManager, "subscribe");
    const { answered } = middle();
    const { store } = renderWithProviders(<NoteThreadPage noteId={answered.id} />);
    const asked = () => subscribe.mock.calls.flatMap(([{ filters }]) => filters).filter((f) => f.limit).map((f) => f["#e"]);
    expect(asked()).toEqual([[answered.id]]);
    act(() => void store.dispatch(addEvent(answered)));
    expect(asked()).toContainEqual([START]);
    subscribe.mockRestore();
  });
});

describe("who is no stranger", () => {
  const space = (over: Partial<Space>): Space => ({
    id: "s1",
    hostRelay: "wss://relay.example",
    name: "Space",
    isPrivate: false,
    adminPubkeys: [],
    memberPubkeys: [],
    feedPubkeys: [],
    mode: "read-write",
    creatorPubkey: "",
    createdAt: 0,
    ...over,
  });

  it.each([
    ["the members of a space", space({ memberPubkeys: [MEMBER] })],
    ["the sources of a feed", space({ mode: "read", feedPubkeys: [MEMBER] })],
  ])("%s", (_who, active) => {
    const { root, store } = thread([[MEMBER, "hello from here"], [STRANGER, "buy my coin"]]);
    store.dispatch(addSpace(active));
    store.dispatch(setActiveSpace(active.id));
    renderWithProviders(threadView(root), { store });
    expect(screen.getByText("hello from here")).toBeTruthy();
    expect(screen.queryByText("buy my coin")).toBeNull();
  });

  it("anybody, before the person follows someone", () => {
    const { root, store } = thread(REPLIES);
    store.dispatch(setFollowList({ follows: [], createdAt: 2 }));
    renderWithProviders(threadView(root), { store });
    expect(screen.getByText("buy my coin")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /don't follow/ })).toBeNull();
  });

  it("a friend who is muted: the line that stands in for the reply is shown", () => {
    const { root, store } = thread(REPLIES);
    store.dispatch(setMuteList({ mutes: [{ type: "pubkey", value: FRIEND }], createdAt: 1 }));
    renderWithProviders(threadView(root), { store });
    expect(screen.getByText("Blocked message")).toBeTruthy();
    expect(screen.queryByText("well said")).toBeNull();
  });
});
