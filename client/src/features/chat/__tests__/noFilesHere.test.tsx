/**
 * A pasted or dropped file starts uploading at once and is not encrypted for a
 * space, so it must be refused wherever the attach button is not offered.
 */
import { it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore, type TestStore } from "@/__tests__/helpers/createTestStore";
import { VirtualViewport } from "@/__tests__/helpers/virtualList";
import { login } from "@/store/slices/identitySlice";
import { setActiveChannel, setActiveSpace } from "@/store/slices/spacesSlice";

const may = vi.hoisted(() => ({ upload: vi.fn(async (file: File) => ({ url: file.name })), not: [] as string[] }));
vi.mock("@/lib/nostr/publish", () => ({ signWithAccount: vi.fn(), signAndPublish: vi.fn() }));
vi.mock("@/lib/nostr/relayManager", () => ({ relayManager: new Proxy({}, { get: () => () => undefined }) }));
vi.mock("@/lib/api/blossom", () => ({ ownBlossomOrigin: () => "", blossomUpload: may.upload, blossomUploadBytes: vi.fn() }));
vi.mock("@/features/spaces/usePermissions", () => ({
  usePermissions: () => ({ can: (what: string) => !may.not.includes(what), permissions: ["SEND_MESSAGES"] }),
}));
vi.mock("@/features/polls/usePollVotesSub", () => ({ usePollVotesSub: () => {} }));
vi.mock("@/features/profile/UserPopoverContext", () => ({ useUserPopover: () => ({ openUserPopover: () => {} }) }));
vi.mock("@/lib/nostr/profileCache", () => ({ profileCache: { warmPubkeys: () => {} } }));

import { ChatView } from "../ChatView";

let store: TestStore;
const file = new File(["x"], "private.pdf", { type: "application/pdf" });
async function pasteAndDrop(space: string) {
  act(() => {
    store.dispatch(setActiveSpace(space));
    store.dispatch(setActiveChannel(`${space}:general`));
  });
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

beforeEach(() => {
  may.not = [];
  may.upload.mockClear();
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: () => {} }));
  store = createTestStore();
  store.dispatch(login({ pubkey: "a".repeat(64), signerType: "nip07" }));
});

it("a file pasted or dropped into a channel is uploaded", async () => {
  expect(await pasteAndDrop("space")).toEqual({ offered: true, uploads: 2 });
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each([
  ["in an encrypted space", `e2e1-${"a".repeat(32)}`, ""],
  ["without the permission to attach files", "space", "ATTACH_FILES"],
  ["without the permission to write", "space", "SEND_MESSAGES"],
])("no file leaves this computer %s, and the person is told", async (_, space, not) => {
  may.not = [not];
  expect(await pasteAndDrop(space)).toEqual({ offered: false, uploads: 0 });
  expect(screen.queryByText("private.pdf")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("Files cannot be sent here.");
});
