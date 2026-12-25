/**
 * A post whose tracks went out while the post itself did not: cancelling asks
 * what to do with them, and what is kept is named by the next post, in
 * whichever composer that is written.
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { nip19 } from "nostr-tools";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import type { UnsignedEvent } from "@/types/nostr";

const h = vi.hoisted(() => ({
  sent: [] as { kind: number; tags: string[][]; content: string }[],
  uploads: [] as string[],
  /** What the upload of a file waits for, and how it fails. */
  hold: {} as Record<string, Promise<void>>,
  broken: new Set<string>(),
  /** What sending the note itself waits for. */
  holdNote: undefined as Promise<void> | undefined,
  deleted: [] as string[],
  deletion: null as Error | null,
}));
const tag = (event: { tags: string[][] }, name: string) => event.tags.find((t) => t[0] === name)?.[1];

vi.mock("@/lib/api/music", () => ({
  uploadAudio: async (file: File) => {
    h.uploads.push(file.name);
    await h.hold[file.name];
    if (h.broken.has(file.name)) throw new Error("Upload failed: too large");
    return { url: `https://api.example/${file.name}`, sha256: "d".repeat(64), size: 3, mimeType: "audio/mpeg", duration: 5 };
  },
}));
vi.mock("@/features/music/useDeleteMusic", () => ({
  deleteReleases: async (tracks: { addressableId: string }[]) => {
    if (h.deletion) throw h.deletion;
    h.deleted.push(...tracks.map((t) => t.addressableId));
  },
}));
vi.mock("@/features/music/trackFileParser", () => ({
  readAudioMetadata: async () => ({}),
  parseFilename: () => ({ title: "" }),
}));
vi.mock("@/lib/nostr/publish", () => ({
  signAndPublish: async (event: UnsignedEvent) => {
    if (event.kind === 1) await h.holdNote;
    h.sent.push(event);
    return { ...event, id: `event-${h.sent.length}`, sig: "" };
  },
  publishExisting: vi.fn(),
}));

import { store } from "@/store";
import { login, logout } from "@/store/slices/identitySlice";
import { trackDeletedAddr } from "@/store/slices/eventsSlice";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";
import { NoteComposer } from "../NoteComposer";

const ME = "a".repeat(64);
const PUBLISHED = /1 track already published/;
const button = (name: RegExp | string) => screen.getByRole("button", { name });

function openComposer() {
  const view = renderWithProviders(<NoteComposer prompt="Say something" />, { store });
  fireEvent.click(screen.getByText("Say something"));
  return view;
}

function attach(...names: string[]) {
  const picker = document.querySelector<HTMLInputElement>('input[accept="audio/*"]')!;
  fireEvent.change(picker, { target: { files: names.map((name) => new File(["mp3"], name, { type: "audio/mpeg" })) } });
}

/** A post of two tracks, of which only the first went out. */
async function postHalf() {
  h.broken.add("two.mp3");
  attach("one.mp3", "two.mp3");
  fireEvent.click(button("Post"));
  await screen.findByText(/"two" didn't publish/);
}

/** The address of the track a note ends with. */
function quoted(event: { content: string }) {
  const { data } = nip19.decode(event.content.split("nostr:")[1]) as { data: nip19.AddressPointer };
  return `${data.kind}:${data.pubkey}:${data.identifier}`;
}

const addressOf = (event: { kind: number; tags: string[][] }) => `${event.kind}:${ME}:${tag(event, "d")}`;

async function post(text: string) {
  fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
  fireEvent.click(button("Post"));
  await waitFor(() => expect(h.sent[h.sent.length - 1].kind).toBe(1));
  return h.sent[h.sent.length - 1];
}

beforeEach(() => {
  h.sent = [];
  h.uploads = [];
  h.hold = {};
  h.broken.clear();
  h.holdNote = undefined;
  h.deleted = [];
  h.deletion = null;
  resetRetainedStateForTests();
  store.dispatch(logout());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
});

describe("cancelling a post whose track already went out", () => {
  it("asks, and keeps the track for the next post, also in another composer", async () => {
    const { unmount } = openComposer();
    await postHalf();
    fireEvent.click(button("Cancel"));
    await screen.findByText("“one” is already published");
    fireEvent.click(button("Keep for next post"));
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // The rest of the post is gone, and leaving the page changes nothing
    fireEvent.click(screen.getByText("Say something"));
    expect(screen.getByText(PUBLISHED)).toBeInTheDocument();
    expect(screen.queryByDisplayValue("two")).toBeNull();
    unmount();
    openComposer();

    const note = await post("New one");
    expect(quoted(note)).toBe(addressOf(h.sent[0]));
    expect(h.uploads).toEqual(["one.mp3", "two.mp3"]);

    // Named by a post now, so the one after that starts empty
    fireEvent.click(await screen.findByText("Say something"));
    expect(screen.queryByText(PUBLISHED)).toBeNull();
  });

  it("deletes the track when that is the answer", async () => {
    openComposer();
    await postHalf();
    fireEvent.click(button("Cancel"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete it" }));
    fireEvent.click(await screen.findByText("Say something"));

    expect(h.deleted).toEqual([addressOf(h.sent[0])]);
    expect(screen.queryByText(PUBLISHED)).toBeNull();
  });

  it("says why a deletion failed, and nothing is lost", async () => {
    openComposer();
    await postHalf();
    h.deletion = new Error("The signer said no");
    fireEvent.click(button("Cancel"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete it" }));
    const dialog = screen.getByRole("alertdialog");
    expect(await within(dialog).findByText("Couldn't delete it. Try again in a moment.")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Back" }));
    expect(screen.getByText(PUBLISHED)).toBeInTheDocument();
    expect(screen.getByDisplayValue("two")).toBeInTheDocument();
  });

  it("asks nothing when no track went out", () => {
    openComposer();
    attach("one.mp3");
    fireEvent.click(button("Cancel"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByText("Say something")).toBeInTheDocument();
  });

  it("waits until the post is through", async () => {
    let finish = () => {};
    h.hold["one.mp3"] = new Promise((resolve) => (finish = resolve));
    openComposer();
    attach("one.mp3");
    fireEvent.click(button("Post"));
    expect(button("Cancel")).toBeDisabled();
    await act(async () => finish());
    await screen.findByText("Say something");
    expect(h.sent.map((e) => e.kind)).toEqual([31683, 1]);
  });
});

describe("a track that went out without its post", () => {
  it("can be left out of the next one", async () => {
    openComposer();
    await postHalf();
    fireEvent.click(screen.getByTitle("Remove track"));
    fireEvent.click(screen.getByTitle(/^Leave it out/));
    const note = await post("Just words");
    expect(note.content).toBe("Just words");
  });

  it("is not named once it is deleted elsewhere", async () => {
    openComposer();
    await postHalf();
    fireEvent.click(screen.getByTitle("Remove track"));
    act(() => void store.dispatch(trackDeletedAddr({ addr: addressOf(h.sent[0]), deletedAt: 1 })));
    expect(screen.queryByText(PUBLISHED)).toBeNull();
    const note = await post("Just words");
    expect(note.content).toBe("Just words");
  });

  it("belongs to the account that posted it", async () => {
    const { unmount } = openComposer();
    await postHalf();
    unmount();
    store.dispatch(logout());
    store.dispatch(login({ pubkey: "b".repeat(64), signerType: "nip07" }));
    const other = openComposer();
    expect(screen.queryByText(PUBLISHED)).toBeNull();
    other.unmount();
    store.dispatch(logout());
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    openComposer();
    expect(screen.getByText(PUBLISHED)).toBeInTheDocument();
  });

  it("is not offered again when its post goes out after the composer closed", async () => {
    let finish = () => {};
    h.hold["two.mp3"] = new Promise((resolve) => (finish = resolve));
    const { unmount } = openComposer();
    attach("one.mp3", "two.mp3");
    fireEvent.click(button("Post"));
    await screen.findByText(PUBLISHED);
    unmount();
    openComposer();
    expect(screen.queryByText(PUBLISHED)).toBeNull();
    await act(async () => finish());
    await waitFor(() => expect(h.sent.map((e) => e.kind)).toEqual([31683, 31683, 1]));
  });

  it.each([
    ["the next track", "two.mp3", ["one.mp3", "two.mp3"]],
    ["the post", null, ["one.mp3"]],
  ])("is offered again when %s fails after the composer closed", async (_, held, files) => {
    let fail = () => {};
    const failure = new Promise<void>((_resolve, reject) => (fail = () => reject(new Error("no"))));
    if (held) h.hold[held] = failure;
    else h.holdNote = failure;
    const first = openComposer();
    attach(...files);
    fireEvent.click(button("Post"));
    await screen.findByText(PUBLISHED);
    first.unmount();

    // The page that the person went to has a composer of its own
    const second = openComposer();
    expect(screen.queryByText(PUBLISHED)).toBeNull();
    await act(async () => fail());
    h.holdNote = undefined;
    second.unmount();
    openComposer();
    expect(quoted(await post("At last"))).toBe(addressOf(h.sent[0]));
  });
});
