/** Saving from a note's menu and from an article's toolbar: what the control
 *  says in each state, and who is told when a change fails. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";

const loaded = vi.hoisted(() => ({ times: 0 }));
vi.mock("../SaveControls", async (importOriginal) => {
  loaded.times++;
  return importOriginal();
});
vi.mock("@/store", async () => ({
  store: (await import("@/__tests__/helpers/createTestStore")).createTestStore(),
}));
vi.mock("@/lib/nostr/constants", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...(await import("./fakeRelays")).constantsModule,
}));
vi.mock("@/lib/nostr/relayManager", async () => (await import("./fakeRelays")).relayManagerModule);
vi.mock("@/lib/nostr/publish", async () => (await import("./fakeRelays")).publishModule);
vi.mock("@/lib/nostr/nip44", async () => (await import("./fakeRelays")).nip44Module);
vi.mock("@/lib/db/userStateStore", async () => (await import("./fakeRelays")).userStateModule);
vi.mock("@/features/dm/dmService", () => ({ sendDM: vi.fn() }));

import { store } from "@/store";
import { addEvent } from "@/store/slices/eventsSlice";
import { login, setRelayList, type SignerType } from "@/store/slices/identitySlice";
import { NoteShareMenu } from "@/components/sharing/NoteShareMenu";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { retryFailedLazyImports, setLazyImportsFailingForTests } from "@/lib/lazyWithRetry";
import type { TestStore } from "@/__tests__/helpers/createTestStore";
import type { NostrEvent } from "@/types/nostr";
import { LazySaveButton } from "../LazySaveControls";
import { APP, fake, makeList, privateTagsOf, resetFake } from "./fakeRelays";

const OWN = "wss://own.test";
const AUTHOR = "a".repeat(64);
const ENCRYPTED_SPACE = `e2e1-${"ab".repeat(16)}`;
const testStore = store as unknown as TestStore;
let nextId = 1;

function makeEvent(kind = 1, tags: string[][] = []): NostrEvent {
  const id = (nextId++).toString(16).padStart(64, "0");
  return { id, pubkey: AUTHOR, kind, created_at: 1, tags, content: "words", sig: "" };
}

function signIn(signerType: SignerType = "nip07") {
  fake.active = fake.pubkey;
  store.dispatch(login({ pubkey: fake.pubkey, signerType }));
  store.dispatch(setRelayList({ entries: [{ url: OWN, mode: "read+write" }], createdAt: 1 }));
}

function signOut() {
  fake.active = null;
  store.dispatch({ type: "store/RESET_ALL" });
}

/** The note's menu, open. `setOpen` closes and opens it as its button does. */
function openMenu(event = makeEvent(), isOpen = true) {
  const anchor = document.createElement("button");
  const menu = (open: boolean) => <NoteShareMenu event={event} anchorEl={open ? anchor : null} onClose={() => {}} />;
  const view = renderWithProviders(menu(isOpen), { store: testStore });
  return { event, setOpen: (open: boolean) => view.rerender(menu(open)) };
}

const menuItem = (name: RegExp) => screen.findByRole("menuitem", { name });
const labels = () => screen.getAllByRole("menuitem").map((el) => el.textContent);
const notices = () => store.getState().notifications.notifications.map((n) => [n.title, n.body]);
/** The list on the relay, private half. */
const listed = () => privateTagsOf(fake.relays[OWN].list!);

beforeEach(() => {
  signOut();
  resetFake();
  signIn();
});

afterEach(() => {
  setLazyImportsFailingForTests(false);
  retryFailedLazyImports(); // or one failure in the first test fails them all
  vi.restoreAllMocks();
});

describe("in a note's menu", () => {
  it("loads when the menu is opened, holds nothing back, and can be tried again when it could not load", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { event, setOpen } = openMenu(undefined, false);
    expect(screen.queryByText("Save note")).toBeNull();
    expect(loaded.times).toBe(0);

    setLazyImportsFailingForTests(true);
    setOpen(true);
    // In its place at once, with what is behind it still loading.
    const entries = labels();
    expect(entries).toContain("Save note");
    const failed = await menuItem(/Save note: not loaded/);
    expect(labels()).toEqual(entries.map((l) => (l === "Save note" ? "Save note: not loaded. Try again." : l)));

    setLazyImportsFailingForTests(false);
    fireEvent.click(failed);
    // A click on the line that holds its place is not lost.
    fireEvent.click(screen.getByRole("menuitem", { name: "Save note" }));
    expect(await menuItem(/Remove from saved/)).toBeTruthy();
    expect(listed()).toEqual([["e", event.id]]);
    expect(loaded.times).toBe(1);
  });

  it("saves the note, says so, and takes it off again", async () => {
    const { event } = openMenu();
    fireEvent.click(await menuItem(/Save note.*Only you/));
    expect(await menuItem(/Saving…/)).toBeTruthy();
    fireEvent.click(await menuItem(/Remove from saved.*On your profile/));
    expect(listed()).toEqual([["e", event.id]]);
    expect(await menuItem(/Removing…/)).toBeTruthy();
    expect(await menuItem(/Save note.*Only you/)).toBeTruthy();
    expect(listed()).toEqual([]);
    expect(notices()).toEqual([]);
  });

  it("says why it could not, stays usable, and forgets the reason when the menu closes", async () => {
    fake.refuses = "sign";
    const { setOpen } = openMenu();
    fireEvent.click(await menuItem(/Save note.*Only you/));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your signer did not sign the change.");
    expect(await menuItem(/Save note.*did not sign/)).toBeTruthy();
    expect(notices()).toEqual([]);

    setOpen(false);
    setOpen(true);
    expect(await menuItem(/Save note.*Only you/)).toBeTruthy();
    fake.refuses = null;
    fireEvent.click(await menuItem(/Save note/));
    expect(await menuItem(/Remove from saved/)).toBeTruthy();
  });

  it("tells a failure in a notification once the menu is closed", async () => {
    let answer = () => {};
    fake.beforeSign = () => new Promise<void>((resolve) => (answer = resolve));
    fake.refuses = "sign";
    const { setOpen } = openMenu();
    fireEvent.click(await menuItem(/Save note.*Only you/));
    await waitFor(() => expect(fake.signs).toBe(1));
    setOpen(false);
    await act(async () => answer());
    await waitFor(() =>
      expect(notices()).toEqual([["Your saved items were not changed", "Your signer did not sign the change."]]),
    );
  });

  it("tells nobody about a change of an account that was left", async () => {
    let answer = () => {};
    fake.beforeSign = () => new Promise<void>((resolve) => (answer = resolve));
    fake.refuses = "sign";
    openMenu();
    fireEvent.click(await menuItem(/Save note.*Only you/));
    await waitFor(() => expect(fake.signs).toBe(1));
    act(signOut);
    await act(async () => answer());
    expect(notices()).toEqual([]);
    expect(screen.queryByText(/did not sign/)).toBeNull();
  });

  it("knows what is saved already where the keystore opens the list by itself", async () => {
    signOut();
    signIn("tauri_keystore");
    const event = makeEvent();
    fake.relays[OWN] = { list: makeList([["e", event.id]]) };
    openMenu(event);
    expect(await menuItem(/Remove from saved/)).toBeTruthy();
    expect(fake.signs).toBe(0);
  });

  it("takes a click that came before it had loaded for saving that one note, never for removing it", async () => {
    signOut();
    signIn("tauri_keystore");
    const event = makeEvent();
    fake.relays[OWN] = { list: makeList([["e", event.id]]) };
    openMenu(event);
    await menuItem(/Remove from saved/); // the list is known

    const { SaveMenuItem } = await import("../SaveControls");
    const clicked = { current: true };
    const item = (e: NostrEvent) => <SaveMenuItem event={e} label="Save note" open clicked={clicked} />;
    const view = renderWithProviders(item(event), { store: testStore });
    view.rerender(item(makeEvent()));
    await act(async () => {});
    expect(fake.signs).toBe(0);
  });

  it("does not make another signer open the list for a menu", async () => {
    const event = makeEvent();
    fake.relays[OWN] = { list: makeList([["e", event.id]]) };
    openMenu(event);
    fireEvent.click(await menuItem(/Save note.*Only you/));
    // It was on the list: nothing to publish, and the menu knows now.
    expect(await menuItem(/Remove from saved/)).toBeTruthy();
    expect(fake.decrypts).toBe(1);
    expect(fake.published).toEqual([]);
  });

  it("marks one that another client saved for everybody to see", async () => {
    signOut();
    signIn("tauri_keystore");
    const event = makeEvent();
    fake.relays[OWN] = { list: makeList([], { publicTags: [["e", event.id]] }) };
    openMenu(event);
    expect(await menuItem(/Remove from saved.*Saved publicly by another app/)).toBeTruthy();
  });

  it("calls an article an article", async () => {
    openMenu(makeEvent(30023, [["d", "post"]]));
    fireEvent.click(await menuItem(/Save article.*Only you/));
    expect(await menuItem(/Remove from saved/)).toBeTruthy();
    expect(listed()).toEqual([["a", `30023:${AUTHOR}:post`]]);
  });

  it("is not there in an encrypted space, nor for somebody who is signed out", () => {
    openMenu(makeEvent(1, [["h", ENCRYPTED_SPACE]]));
    expect(labels()).toContain("Copy link");
    expect(screen.queryByText(/^Save/)).toBeNull();
    signOut();
    openMenu();
    expect(screen.queryByText(/^Save/)).toBeNull();
  });
});

describe("in an article's toolbar", () => {
  function open(event: NostrEvent) {
    store.dispatch(addEvent(event));
    return renderWithProviders(<LazySaveButton eventId={event.id} />, { store: testStore });
  }
  const button = (name: string) => screen.findByRole("button", { name });

  it("saves the article by its address, so an edited version stays saved", async () => {
    open(makeEvent(30023, [["d", "post"]]));
    fireEvent.click(await button("Save"));
    expect(await button("Saving…")).toBeTruthy();
    fireEvent.click(await button("Saved"));
    expect(listed()).toEqual([["a", `30023:${AUTHOR}:post`]]);
    expect(await button("Save")).toBeTruthy();
    expect(listed()).toEqual([]);
  });

  it("says next to it why a change failed", async () => {
    for (const url of [OWN, APP]) fake.relays[url] = { accepts: false };
    open(makeEvent(30023, [["d", "post"]]));
    fireEvent.click(await button("Save"));
    expect(await screen.findByRole("alert")).toHaveTextContent("No relay took the change.");
    expect(await button("Save")).toBeTruthy();
    expect(notices()).toEqual([]);
  });

  it("tells a failure in a notification when the article was closed meanwhile", async () => {
    let answer = () => {};
    fake.beforeSign = () => new Promise<void>((resolve) => (answer = resolve));
    fake.refuses = "sign";
    const { unmount } = open(makeEvent(30023, [["d", "post"]]));
    fireEvent.click(await button("Save"));
    await waitFor(() => expect(fake.signs).toBe(1));
    unmount();
    await act(async () => answer());
    await waitFor(() => expect(notices()).toHaveLength(1));
  });

  it("is not there in an encrypted space, nor for somebody who is signed out", async () => {
    const { container, unmount } = open(makeEvent(30023, [["d", "post"], ["h", ENCRYPTED_SPACE]]));
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
    unmount();
    signOut();
    const view = open(makeEvent(30023, [["d", "post"]]));
    await act(async () => {});
    expect(view.container).toBeEmptyDOMElement();
  });
});
