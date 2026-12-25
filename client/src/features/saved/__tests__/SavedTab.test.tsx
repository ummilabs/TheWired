/** The Saved tab: what is listed and in which order, what it says while the
 *  list or an item is unknown, and where an item is looked for. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import type { NostrEvent, NostrFilter } from "@/types/nostr";

interface Lookup {
  id: string;
  filters: NostrFilter[];
  relayUrls: string[];
  onEOSE: () => void;
}
const net = vi.hoisted(() => ({ lookups: [] as Lookup[], closed: [] as string[], engagement: [] as string[][] }));

vi.mock("@/store", async () => ({
  store: (await import("@/__tests__/helpers/createTestStore")).createTestStore(),
}));
vi.mock("@/lib/nostr/nip44", async () => (await import("./signer")).nip44Module);
vi.mock("@/lib/nostr/loginFlow", async () => (await import("./signer")).loginFlowModule);
vi.mock("@/lib/nostr/subscriptionManager", () => {
  const subscribe = (lookup: Omit<Lookup, "id">) => {
    const id = `lookup-${net.lookups.length}`;
    net.lookups.push({ ...lookup, id });
    return id;
  };
  const close = (id: string) => void (id && net.closed.push(id));
  // Closes itself when the relays have answered.
  const subscribeOnce = (lookup: Omit<Lookup, "id" | "onEOSE">) =>
    new Promise<void>((resolve) => {
      const id: string = subscribe({
        ...lookup,
        onEOSE: () => {
          close(id);
          resolve();
        },
      });
    });
  return { subscriptionManager: { subscribe, subscribeOnce, close } };
});
vi.mock("@/features/profile/engagementCollector", () => ({
  useEngagementRange: () => (ids: string[]) => void net.engagement.push(ids),
}));
vi.mock("@/features/profile/NoteCard", () => ({
  ProfileNoteCard: ({ item }: { item: { event: NostrEvent } }) => {
    if (item.event.content === "broken") throw new Error("broken card");
    return <p>{item.event.content}</p>;
  },
}));
vi.mock("@/components/content/MentionLink", () => ({
  MentionLink: ({ pubkey }: { pubkey: string }) => <span>@{pubkey.slice(0, 4)}</span>,
}));
vi.mock("@/components/content/EmbeddedNote", () => ({
  EmbeddedNote: ({ idRef, addrRef }: { idRef?: NostrEvent; addrRef?: { identifier: string } }) => (
    <p>embedded {idRef?.content ?? addrRef?.identifier}</p>
  ),
}));

import { store } from "@/store";
import { addEvent, removeEvent } from "@/store/slices/eventsSlice";
import { login, setMuteList } from "@/store/slices/identitySlice";
import { setDisabledRelays } from "@/store/slices/relaysSlice";
import { addSpace } from "@/store/slices/spacesSlice";
import { settled } from "@/__tests__/helpers/listWorld";
import { pass } from "@/__tests__/helpers/relayWorld";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { VirtualViewport } from "@/__tests__/helpers/virtualList";
import type { TestStore } from "@/__tests__/helpers/createTestStore";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";
import { saveUserState } from "@/lib/db/userStateStore";
import { APP_RELAY, BOOTSTRAP_RELAYS } from "@/lib/nostr/constants";
import type { Space } from "@/types/space";
import { SavedTab } from "../SavedTab";
import { setSaved } from "../savedStore";
import { OWN, eventually, id, savedWorld, type SavedWorld } from "./savedWorld";
import { held } from "./signer";

const HOST = "wss://host.test";
const AUTHOR = "ab".repeat(32);
const testStore = store as unknown as TestStore;
let w: SavedWorld;

function note(n: number, content = `note ${n}`, kind = 1): NostrEvent {
  return { id: id(n), pubkey: AUTHOR, kind, created_at: n, tags: [], content, sig: "" };
}
function article(d: string, n = 100): NostrEvent {
  return { ...note(n, "text", 30023), tags: [["d", d], ["title", `article ${d}`]] };
}
const address = (d: string, kind = 30023) => `${kind}:${AUTHOR}:${d}`;
const load = (...events: NostrEvent[]) => events.forEach((e) => store.dispatch(addEvent(e)));

/** The person's list on their relays. */
function saved(privateTags: string[][], publicTags: string[][] = [], at?: number) {
  w.hold(w.list(privateTags, { publicTags, at }));
}
const listed = () => w.privateTags(w.listed());
/** Their relays answer after this long. */
function slowRelays(thinksFor: number) {
  for (const url of [OWN, APP_RELAY]) w.relay(url).thinksFor = thinksFor;
}

function Tab() {
  const [scrollParent, setScroller] = useState<HTMLDivElement | null>(null);
  return (
    <VirtualViewport height={2000} rowHeight={100}>
      <div ref={setScroller}>
        <SavedTab virtual={{ scrollParent, feedRef: null, listKey: "me:saved", initialAnchor: null }} />
      </div>
    </VirtualViewport>
  );
}
const open = () => renderWithProviders(<Tab />, { store: testStore });

const rows = () => [...document.querySelectorAll<HTMLElement>("[data-feed-anchor]")];
/** What each row shows, without the button beside it. */
const shown = () => rows().map((row) => row.firstElementChild!.textContent);
const row = (n: number) => within(rows()[n]);
const button = (n: number, name: string) => eventually(() => row(n).getByRole("button", { name }));
const lookupFor = (n: number) => net.lookups.filter((l) => l.filters[0].ids?.[0] === id(n));

beforeEach(() => {
  w = savedWorld();
  resetRetainedStateForTests();
  Object.assign(net, { lookups: [], closed: [], engagement: [] });
});

afterEach(async () => {
  cleanup();
  await w.end();
  vi.restoreAllMocks();
});

describe("the list", () => {
  it("shows what was saved last first, each kind with its own card", async () => {
    load(note(1), article("post"), note(2, "a message", 9));
    saved([["e", id(1)], ["a", address("post")], ["e", id(2)], ["a", address("song", 31683)]]);
    open();
    await eventually(() => expect(rows()).toHaveLength(4));
    expect(shown()).toEqual(["embedded song", "embedded a message", "article postBy @abab", "note 1"]);
    expect(net.lookups).toEqual([]);
    // Likes and replies are asked for by note, never by address.
    expect(net.engagement.pop()).toEqual([id(2), id(1)]);
  });

  it("narrows to articles or to notes, and is still narrowed after coming back", async () => {
    load(note(1), article("post"));
    saved([["e", id(1)], ["a", address("post")]]);
    const { unmount } = open();
    await eventually(() => expect(rows()).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    await eventually(() => expect(shown()).toEqual(["note 1"]));
    fireEvent.click(screen.getByRole("button", { name: "Reads" }));
    await eventually(() => expect(shown()).toEqual(["article postBy @abab"]));
    unmount();
    open();
    await eventually(() => expect(shown()).toEqual(["article postBy @abab"]));
  });

  it("marks what another app saved for everybody to see", async () => {
    load(note(1), note(2));
    saved([["e", id(1)]], [["e", id(2)]]);
    open();
    await eventually(() => expect(rows()).toHaveLength(2));
    expect(row(0).queryByText(/saved this publicly/)).toBeNull();
    expect(row(1).getByText(/saved this publicly/)).toBeTruthy();
  });

  it("keeps one broken item from taking the others with it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    load(note(1, "broken"), note(2));
    saved([["e", id(1)], ["e", id(2)]]);
    open();
    await eventually(() => expect(rows()).toHaveLength(2));
    expect(shown()[0]).toBe("note 2");
    expect(row(1).getByText(/saved item/)).toBeTruthy();
    // It can still be taken off the list.
    expect(row(1).getByRole("button", { name: "Remove from saved" })).toBeTruthy();
  });
});

describe("while the list is unknown", () => {
  it("says that nothing is saved only once the relays have answered", async () => {
    slowRelays(1_000);
    open();
    await act(() => pass(900));
    expect(screen.getByRole("status")).toHaveTextContent("Loading");
    expect(screen.queryByText("Nothing saved yet")).toBeNull();
    await act(() => pass(200));
    expect(screen.getByText("Nothing saved yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reads" }));
    expect(screen.getByText("No articles saved yet")).toBeTruthy();
  });

  it("does not call this computer's old copy empty before that", async () => {
    slowRelays(1_000);
    await settled(saveUserState("own_list:10003", w.list([])));
    open();
    await act(() => pass(900));
    expect(screen.getByRole("status")).toHaveTextContent("Loading");
    expect(screen.queryByText("Nothing saved yet")).toBeNull();
  });

  it("says why it could not be read, not that it is empty, and reads it again when asked", async () => {
    for (const url of [OWN, APP_RELAY]) w.relay(url).mood = "silent";
    open();
    expect(await eventually(() => screen.getByRole("alert"))).toHaveTextContent("No relay answered.");
    expect(screen.queryByText("Nothing saved yet")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();

    load(note(1));
    saved([["e", id(1)]]);
    for (const url of [OWN, APP_RELAY]) w.relay(url).mood = "well";
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await eventually(() => expect(shown()).toEqual(["note 1"]));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows nothing of the account that was left", async () => {
    load(note(1), note(2));
    saved([["e", id(1)], ["e", id(2)]]);
    open();
    await eventually(() => expect(rows()).toHaveLength(2));
    // One of them is only still there because it was taken off here.
    fireEvent.click(row(0).getByRole("button", { name: "Remove from saved" }));
    await button(0, "Save again");
    act(() => {
      store.dispatch(login({ pubkey: "cd".repeat(32), signerType: "nip07" }));
    });
    expect(rows()).toEqual([]);
  });
});

describe("taking an item off", () => {
  it("leaves the row in its place until the tab is left, so it can be saved again", async () => {
    load(note(1), note(2), note(3));
    saved([["e", id(1)], ["e", id(2)], ["e", id(3)]]);
    const { unmount } = open();
    await eventually(() => expect(rows()).toHaveLength(3));
    fireEvent.click(row(1).getByRole("button", { name: "Remove from saved" }));
    const again = await button(1, "Save again");
    expect(listed()).toEqual([["e", id(1)], ["e", id(3)]]);
    expect(shown()).toEqual(["note 3", "note 2", "note 1"]);

    fireEvent.click(again);
    await button(1, "Remove from saved");
    expect(listed()).toEqual([["e", id(1)], ["e", id(3)], ["e", id(2)]]);
    expect(shown()).toEqual(["note 3", "note 2", "note 1"]);

    fireEvent.click(row(2).getByRole("button", { name: "Remove from saved" }));
    await button(2, "Save again");
    unmount();
    open();
    await eventually(() => expect(shown()).toEqual(["note 2", "note 3"]));
  });

  it("leaves it there as well when the menu of its card did it", async () => {
    load(note(1), note(2), note(3));
    saved([["e", id(1)], ["e", id(2)], ["e", id(3)]]);
    open();
    await eventually(() => expect(rows()).toHaveLength(3));
    // What the menu calls.
    expect(await act(() => settled(setSaved(`e:${id(2)}`, false)))).toBeNull();
    expect(listed()).toEqual([["e", id(1)], ["e", id(3)]]);
    expect(shown()).toEqual(["note 3", "note 2", "note 1"]);
    // The row stays while it is being saved again, too.
    fireEvent.click(row(1).getByRole("button", { name: "Save again" }));
    expect(shown()).toEqual(["note 3", "note 2", "note 1"]);
    await button(1, "Remove from saved");
    expect(shown()).toEqual(["note 3", "note 2", "note 1"]);
  });

  it("works for one by somebody the person blocked: the row says so, and not who it is", async () => {
    store.dispatch(setMuteList({ mutes: [{ type: "pubkey", value: AUTHOR }], createdAt: 1 }));
    load(article("post"));
    saved([["a", address("post")]]);
    open();
    await eventually(() => expect(rows()).toHaveLength(1));
    expect(shown()[0]).toContain("Blocked message");
    expect(shown()[0]).not.toContain("@abab");
    fireEvent.click(row(0).getByRole("button", { name: "Remove from saved" }));
    await button(0, "Save again");
    expect(listed()).toEqual([]);
  });

  it("follows what another device did meanwhile", async () => {
    load(note(1), note(2), note(3));
    saved([["e", id(1)], ["e", id(2)]]);
    open();
    await eventually(() => expect(rows()).toHaveLength(2));
    // There: note 1 was removed and note 3 saved. Read here with the next change.
    saved([["e", id(2)], ["e", id(3)]], [], 2_000);
    fireEvent.click(row(0).getByRole("button", { name: "Remove from saved" }));
    await eventually(() => expect(shown()).toEqual(["note 3", "note 2"]));
    expect(row(1).getByRole("button", { name: "Save again" })).toBeTruthy();
  });

  it("says at the row why it did not work", async () => {
    load(note(1), note(2));
    saved([["e", id(1)], ["e", id(2)]]);
    held.refuses = "sign";
    open();
    await eventually(() => expect(rows()).toHaveLength(2));
    fireEvent.click(row(1).getByRole("button", { name: "Remove from saved" }));
    expect(await eventually(() => row(1).getByRole("alert"))).toHaveTextContent("Your signer did not sign the change.");
    expect(row(1).getByRole("button", { name: "Remove from saved" })).toBeTruthy();
  });
});

describe("looking an item up", () => {
  const space = (spaceId: string, hostRelay: string) => ({ id: spaceId, hostRelay, name: "s" }) as unknown as Space;

  it("asks the usual relays first, the hosts of the spaces only for what is not there, and then says so", async () => {
    store.dispatch(addSpace(space("one", HOST)));
    store.dispatch(addSpace(space(`e2e1-${"ab".repeat(16)}`, "wss://encrypted.test")));
    saved([["e", id(1)]]);
    open();
    await eventually(() => expect(lookupFor(1)).toHaveLength(1));
    expect(lookupFor(1)[0].relayUrls).toEqual([...BOOTSTRAP_RELAYS, OWN]);
    act(lookupFor(1)[0].onEOSE);
    await eventually(() => expect(lookupFor(1)).toHaveLength(2));
    expect(net.closed).toContain(lookupFor(1)[0].id);
    expect(lookupFor(1)[1].relayUrls).toEqual([HOST]);
    expect(screen.queryByText(/could not be found/)).toBeNull();
    act(lookupFor(1)[1].onEOSE);
    await eventually(() => screen.getByText(/This note could not be found. It may have been deleted/));

    fireEvent.click(row(0).getByRole("button", { name: "Retry" }));
    expect(screen.queryByText(/could not be found/)).toBeNull();
    await eventually(() => expect(lookupFor(1)).toHaveLength(3));
    act(() => load(note(1)));
    expect(shown()).toEqual(["note 1"]);
    expect(net.closed).toContain(lookupFor(1)[2].id);
  });

  it("does not ask a relay the person turned off", async () => {
    const [app, other, ...others] = BOOTSTRAP_RELAYS;
    store.dispatch(setDisabledRelays([`${other}/`]));
    saved([["e", id(1)]]);
    open();
    await eventually(() => expect(lookupFor(1)).toHaveLength(1));
    expect(lookupFor(1)[0].relayUrls).toEqual([app, ...others, OWN]);
  });

  it("looks for an article under its author, and waits for relays with a newer version", async () => {
    store.dispatch(addSpace(space("one", HOST)));
    saved([["a", address("post")]]);
    open();
    await eventually(() => expect(net.lookups).toHaveLength(1));
    expect(net.lookups[0].filters).toEqual([{ kinds: [30023], authors: [AUTHOR], "#d": ["post"] }]);
    // The fastest relay has an old one. It is shown, and the others may still answer.
    act(() => load(article("post", 100)));
    expect(shown()).toEqual(["article postBy @abab"]);
    expect(net.closed).toEqual([]);
    act(() => load({ ...article("post", 200), tags: [["d", "post"], ["title", "edited"]] }));
    expect(shown()).toEqual(["editedBy @abab"]);

    await act(async () => net.lookups[0].onEOSE());
    expect(net.closed).toEqual([net.lookups[0].id]);
    // Found: the hosts of the spaces are not asked, and nobody is asked again.
    await act(() => pass(1_000));
    expect(net.lookups).toHaveLength(1);
  });

  it("asks the hosts of the spaces for an article the usual relays do not have", async () => {
    store.dispatch(addSpace(space("one", HOST)));
    saved([["a", address("post")]]);
    open();
    await eventually(() => expect(net.lookups).toHaveLength(1));
    await act(async () => net.lookups[0].onEOSE());
    await eventually(() => expect(net.lookups).toHaveLength(2));
    expect(net.lookups[1].relayUrls).toEqual([HOST]);
    await act(async () => net.lookups[1].onEOSE());
    await eventually(() => screen.getByText(/This article could not be found/));
  });

  it("looks again for one that was dropped from memory", async () => {
    saved([["e", id(1)]]);
    open();
    await eventually(() => expect(lookupFor(1)).toHaveLength(1));
    // The relays are done before the event is shown.
    act(lookupFor(1)[0].onEOSE);
    act(() => load(note(1)));
    expect(shown()).toEqual(["note 1"]);
    act(() => void store.dispatch(removeEvent(id(1))));
    await eventually(() => expect(lookupFor(1)).toHaveLength(2));
    expect(screen.queryByText(/could not be found/)).toBeNull();
  });

  it("asks nothing for a row that is gone at once", async () => {
    saved([["e", id(1)]]);
    const { unmount } = open();
    await eventually(() => expect(rows()).toHaveLength(1));
    unmount();
    await act(() => pass(1_000));
    expect(net.lookups).toEqual([]);
  });
});
