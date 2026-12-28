/**
 * A pasted or dropped file starts uploading at once and is not encrypted for a
 * space, so it must be refused wherever the attach button is not offered.
 */
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore, type TestStore } from "@/__tests__/helpers/createTestStore";
import { VirtualViewport } from "@/__tests__/helpers/virtualList";
import { login } from "@/store/slices/identitySlice";
import { setActiveChannel, setActiveSpace } from "@/store/slices/spacesSlice";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";

const may = vi.hoisted(() => ({ upload: vi.fn(async (file: File) => ({ url: file.name })), not: [] as string[], drop: null as unknown }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async (handler: unknown) => { may.drop = handler; return () => {}; } }),
}));
vi.mock("@/lib/nostr/publish", () => ({ signWithAccount: vi.fn(), signAndPublish: vi.fn() }));
vi.mock("@/lib/nostr/relayManager", () => ({ relayManager: new Proxy({}, { get: () => () => undefined }) }));
vi.mock("@/lib/api/blossom", () => ({ ownBlossomOrigin: () => "", blossomUpload: may.upload, blossomUploadBytes: vi.fn() }));
vi.mock("@/features/spaces/usePermissions", () => ({
  usePermissions: () => {
    const space = ["SEND_MESSAGES", "ATTACH_FILES"].filter((what) => !may.not.includes(what));
    return { can: (what: string) => space.includes(what), permissions: space, rights: { isAdmin: false, space, channels: {} } };
  },
}));
vi.mock("@/features/polls/usePollVotesSub", () => ({ usePollVotesSub: () => {} }));
vi.mock("@/features/profile/UserPopoverContext", () => ({ useUserPopover: () => ({ openUserPopover: () => {} }) }));
vi.mock("@/lib/nostr/profileCache", () => ({ profileCache: { warmPubkeys: () => {} } }));

import { ChatView } from "../ChatView";

let store: TestStore;
const file = new File(["x"], "private.pdf", { type: "application/pdf" });
const open = (space: string) =>
  act(() => {
    store.dispatch(setActiveSpace(space));
    store.dispatch(setActiveChannel(`${space}:general`));
  });
async function pasteAndDrop(space: string) {
  open(space);
  renderWithProviders(<VirtualViewport><ChatView /></VirtualViewport>, { store });
  const box = screen.getByRole("textbox");
  const files = Object.assign([file], { item: () => file });
  await act(async () => {
    fireEvent.paste(box, { clipboardData: { items: [{ kind: "file", getAsFile: () => file }] } });
    fireEvent.dragEnter(box, { dataTransfer: { types: ["Files"] } });
  });
  const offered = screen.queryByText("Drop files to attach") !== null;
  await act(async () => { fireEvent.drop(box, { dataTransfer: { files } }); });
  return { offered, uploads: may.upload.mock.calls.length };
}

/** In the desktop app the window reports a drop, and the file is read after it: when `read` says so. */
async function dropOnWindow(space: string) {
  (window as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {};
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
  open(space);
  renderWithProviders(<VirtualViewport><ChatView /></VirtualViewport>, { store });
  await waitFor(() => expect(may.drop).not.toBeNull());
  let read!: () => void;
  vi.mocked(invoke).mockReturnValueOnce(new Promise((resolve) => { read = () => resolve([1]); }));
  const drop = may.drop as (event: object) => Promise<void>;
  let taken!: Promise<void>;
  await act(async () => {
    taken = drop({ payload: { type: "drop", paths: ["/tmp/private.pdf"], position: { x: 5, y: 5 } } });
    await waitFor(() => expect(invoke).toHaveBeenCalled());
  });
  return () => act(async () => { read(); await taken; });
}

beforeEach(() => {
  may.drop = null;
  resetRetainedStateForTests();
  vi.mocked(invoke).mockClear();
  may.not = [];
  may.upload.mockClear();
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: () => {} }));
  store = createTestStore();
  store.dispatch(login({ pubkey: "a".repeat(64), signerType: "nip07" }));
});
afterEach(() => {
  delete (window as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
});

it("a file pasted or dropped into a channel is uploaded", async () => {
  expect(await pasteAndDrop("space")).toEqual({ offered: true, uploads: 2 });
  expect(screen.queryByRole("alert")).toBeNull();
});

it("a file dropped on the desktop app stays with the channel it was dropped on", async () => {
  const read = await dropOnWindow("space");
  open("elsewhere");
  await read();
  expect(may.upload).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("private.pdf")).toBeNull();
  open("space");
  expect(screen.getByText("private.pdf")).toBeInTheDocument();
});

const REFUSED = [
  ["in an encrypted space", `e2e1-${"a".repeat(32)}`, "", "Attachments aren't available in encrypted spaces yet."],
  ["without the permission to attach files", "space", "ATTACH_FILES", "Your role can't attach files here."],
  ["without the permission to write", "space", "SEND_MESSAGES", "Your role can't send messages here."],
];
it.each(REFUSED)("no file leaves this computer %s, and the person is told why", async (_, space, not, why) => {
  may.not = [not];
  expect(await pasteAndDrop(space)).toEqual({ offered: false, uploads: 0 });
  expect(screen.queryByText("private.pdf")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent(why);
});

it.each(REFUSED)("nor when another channel is open once a file that was dropped %s has been read", async (_, space, not, why) => {
  may.not = [not];
  const read = await dropOnWindow(space);
  may.not = [];
  open("elsewhere");
  await read();
  expect(may.upload).not.toHaveBeenCalled();
  expect(screen.queryByText("private.pdf")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  open(space);
  expect(screen.queryByText("private.pdf")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent(why);
});
