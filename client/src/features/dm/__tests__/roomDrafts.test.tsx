/** What is being written in a room goes along when the room gets another id. */
import { beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter, Route, Routes } from "react-router-dom";

const h = vi.hoisted(() => ({
  send: undefined as undefined | (() => Promise<void>),
  upload: (): Promise<object> => Promise.resolve({ url: "https://b/x", sha256: "x", size: 1, mimeType: "" }),
  files: [] as string[],
}));
vi.mock("@/features/calling/useCall", () => ({ useCall: () => ({ startCall: vi.fn(), isInCall: false }) }));
vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: vi.fn() }) }));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("@/features/ai/context/DMAIConsentDialog", () => ({ DMAIConsentDialog: () => null }));
vi.mock("../dmService", async (original) => ({
  ...(await original<object>()),
  sendDM: async () => h.send?.(),
  sendDMFile: async (to: string) => {
    h.files.push(to);
    await h.send?.();
  },
  sendTyping: async () => {},
  sendReceipt: async () => false,
}));

vi.mock("@/lib/api/blossom", () => ({ ownBlossomOrigin: () => "", blossomUpload: vi.fn(), blossomUploadBytes: () => h.upload() }));
vi.mock("@ishtarservices/core", async (original) => ({
  ...(await original<object>()),
  encryptDMFile: () => ({ ciphertext: new Uint8Array(1), key: "k", nonce: "n", x: "x", ox: "o", size: 1 }),
}));

import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { addDMMessage, addRoom, setActiveConversation } from "@/store/slices/dmSlice";
import { getDB } from "@/lib/db/database";
import { setActivePubkey } from "@/lib/db/userStateStore";
import { moveRetained, peekRetained, resetRetainedStateForTests, retain } from "@/hooks/useRetainedState";
import { forgetDrafts } from "@/features/drafts/messageDrafts";
import { flushDrafts, startDraftStorage } from "@/features/drafts/draftStorage";
import { notePerson, resetPlacement } from "@/lib/nostr/dmPlacement";
import { VirtualViewport } from "@/__tests__/helpers/virtualList";
import { DMView } from "../DMView";

const [ME, LUNA, MARCUS, ZARA] = ["a", "b", "c", "d"].map((c) => c.repeat(64));
const PEOPLE = [ME, MARCUS, ZARA].join(",");
const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const attach = async () => {
  const file = new File(["x"], "plan.pdf", { type: "application/pdf" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => new ArrayBuffer(1) });
  fireEvent.paste(box(), { clipboardData: { items: [{ kind: "file", getAsFile: () => file }] } });
  await screen.findByText("plan.pdf");
};

beforeEach(async () => {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  setActivePubkey(ME);
  resetPlacement();
  resetRetainedStateForTests();
  forgetDrafts();
  h.send = undefined;
  h.files = [];
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
  await (await getDB()).clear("user_state");
  store.dispatch(addRoom({ conversationId: LUNA, participants: [MARCUS, ZARA] }));
  store.dispatch(addDMMessage({ partnerPubkey: LUNA, myPubkey: ME, message: { id: "w", wrapId: "w", rumorId: "r", senderPubkey: MARCUS, content: "hi all", createdAt: 1000 }, room: { names: [MARCUS, ZARA] } }));
  store.dispatch(setActiveConversation(LUNA));
});

const show = (at = LUNA) =>
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[`/dm/${at}`]}>
        <VirtualViewport height={600} rowHeight={40}>
          <Routes>
            <Route path="/dm/:pubkey" element={<DMView />} />
          </Routes>
        </VirtualViewport>
      </MemoryRouter>
    </Provider>,
  );

it("the text in the box stays in the box, and is not in the chat with the person", async () => {
  retain(ME, `reply:dm:${LUNA}`, store.getState().dm.messages[LUNA][0]);
  show();
  fireEvent.change(box(), { target: { value: "for all of you" } });
  expect(screen.getByText(/Replying to/)).toBeTruthy();
  act(() => notePerson(LUNA));
  await waitFor(() => expect(store.getState().dm.activeConversation).toBe(PEOPLE));
  expect(box().value).toBe("for all of you");
  expect(screen.getByText(/Replying to/)).toBeTruthy();
  act(() => void store.dispatch(setActiveConversation(LUNA)));
  expect(box().value).toBe("");
  expect(screen.queryByText(/Replying to/)).toBeNull();
});

it("files, a reply and an edit go along, those of other rooms and accounts stay", () => {
  const kept: [string, string][] = [[ME, "files:dm:x"], [ME, "reply:dm:x"], [ME, "edit:dm:x"], [ME, "reply:dm:xx"], [ZARA, "reply:dm:x"]];
  for (const [account, key] of kept) retain(account, key, key);
  moveRetained(ME, "dm:x", "dm:y");
  expect(kept.map(([account, key]) => peekRetained(account, key))).toEqual([undefined, undefined, undefined, "reply:dm:xx", "reply:dm:x"]);
  expect(["files", "reply", "edit"].map((what) => peekRetained(ME, `${what}:dm:y`))).toEqual(["files:dm:x", "reply:dm:x", "edit:dm:x"]);
});

it("so does a message that then fails", async () => {
  let fail = () => {};
  h.send = () => new Promise((_, reject) => (fail = () => reject(new Error("no"))));
  show();
  fireEvent.change(box(), { target: { value: "for all of you" } });
  fireEvent.keyDown(box(), { key: "Enter" });
  await waitFor(() => expect(box().value).toBe(""));
  act(() => notePerson(LUNA));
  await act(async () => fail());
  expect(box().value).toBe("for all of you");
});

it("and its files, with the reason", async () => {
  let fail = () => {};
  h.send = () => new Promise((_, reject) => (fail = () => reject(new Error("no"))));
  show();
  await attach();
  await waitFor(() => {
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(h.files).toEqual([LUNA]);
  });
  act(() => notePerson(LUNA));
  expect(screen.queryByText("plan.pdf")).toBeNull();
  await act(async () => fail());
  expect(screen.getByText("plan.pdf")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("Message not sent.");
  act(() => void store.dispatch(setActiveConversation(LUNA)));
  expect(screen.queryByText("plan.pdf")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("a file that is still uploading then is ready in the room", async () => {
  let ready = () => {};
  const file = await h.upload();
  vi.spyOn(h, "upload").mockReturnValueOnce(new Promise((resolve) => (ready = () => resolve(file))));
  show();
  await attach();
  act(() => notePerson(LUNA));
  await act(async () => ready());
  await waitFor(() => {
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(h.files).toEqual([PEOPLE]);
  });
});

it("and one that is read from the disk after the room has moved", async () => {
  await (await getDB()).put("user_state", { key: `${ME}:draft:dm:${LUNA}`, data: { text: "from before", mentions: new Map(), emojis: new Map(), gif: null }, _cachedAt: 1 } as never);
  notePerson(LUNA);
  show(PEOPLE);
  startDraftStorage();
  await waitFor(() => expect(box().value).toBe("from before"));
  flushDrafts();
  await waitFor(async () => expect(await (await getDB()).getAllKeys("user_state")).toEqual([`${ME}:draft:dm:${PEOPLE}`]));
});
