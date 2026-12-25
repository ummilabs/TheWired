/**
 * What someone writes in a private message and has not sent. One view shows
 * every conversation in turn, so the text and the files for one person must
 * never be in front of another, and a send that fails must give back exactly
 * what did not go out.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter } from "react-router-dom";
import { createTestStore, type TestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { VirtualViewport } from "@/__tests__/helpers/virtualList";
import { login } from "@/store/slices/identitySlice";
import { dmSlice, type DMMessage as DMMessageType } from "@/store/slices/dmSlice";
import { draftAt, draftKey, forgetDrafts, putDraft } from "@/features/drafts/messageDrafts";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";

const dm = vi.hoisted(() => ({
  log: [] as string[],
  /** Names of calls that fail, in order. */
  fail: [] as string[],
  /** What happens while the next one is on its way. */
  meanwhile: null as null | (() => void),
}));
vi.mock("../dmService", () => {
  const step = async (what: string) => {
    if (dm.fail[0] === what) {
      dm.fail.shift();
      throw new Error("No write relays connected.");
    }
    dm.log.push(what);
    dm.meanwhile?.();
    dm.meanwhile = null;
  };
  return {
    sendDM: (_to: string, text: string, replyTo?: { wrapId: string }) => step(`text ${text}${replyTo ? ` → ${replyTo.wrapId}` : ""}`),
    sendDMFile: async (_to: string, file: { url: string }) => {
      await step(`file ${file.url}`);
      return { wrapId: `wrap of ${file.url}`, rumorId: "r" };
    },
    editDM: (_to: string, id: string, text: string) => step(`edit ${id} ${text}`),
    resendDM: vi.fn(), deleteDMForEveryone: vi.fn(), reactToDM: vi.fn(), removeDMReaction: vi.fn(),
    sendTyping: async () => {}, sendReceipt: async () => false,
  };
});
vi.mock("@/lib/api/blossom", () => ({
  ownBlossomOrigin: () => "http://localhost:9080",
  blossomUpload: vi.fn(),
  blossomUploadBytes: vi.fn(),
}));
vi.mock("../DMMessage", () => ({
  DMMessage: ({ message, onEdit, onReply }: Record<"onEdit" | "onReply", (m: DMMessageType) => void> & { message: DMMessageType }) => (
    <>
      <button onClick={() => onEdit(message)}>edit {message.wrapId}</button>
      <button onClick={() => onReply(message)}>reply to {message.wrapId}</button>
    </>
  ),
}));
vi.mock("@ishtarservices/core", async (original) => ({
  ...(await original<typeof import("@ishtarservices/core")>()),
  encryptDMFile: () => ({ ciphertext: new Uint8Array(1), key: "k", nonce: "n", x: "x", ox: "o", size: 1 }),
}));
vi.mock("@/features/calling/useCall", () => ({ useCall: () => ({ startCall: vi.fn(), isInCall: false }) }));
vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: vi.fn() }) }));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("@/features/profile/UserPopoverContext", () => ({ useUserPopover: () => ({ openUserPopover: () => {} }) }));
vi.mock("../useFriends", () => ({ useFriends: () => [] }));

import { blossomUploadBytes } from "@/lib/api/blossom";
import { DMConversation } from "../DMConversation";
import { DMConversationContextMenu } from "../DMConversationContextMenu";

const ME = "a".repeat(64);
const ALICE = "b".repeat(64);
const BOB = "c".repeat(64);
const MY_OTHER_ACCOUNT = "d".repeat(64);
const message: DMMessageType = { id: "1", senderPubkey: ME, content: "the original", createdAt: 1, wrapId: "w1", rumorId: "r1" };

let store: TestStore;
const view = (partner: string) => (
  <Provider store={store}>
    <MemoryRouter>
      <VirtualViewport><DMConversation partnerPubkey={partner} onBack={() => {}} /></VirtualViewport>
    </MemoryRouter>
  </Provider>
);
const box = () => screen.getByPlaceholderText<HTMLTextAreaElement>(/^(Send a|Edit) message\.\.\.$/);
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const press = (key: string) => fireEvent.keyDown(box(), { key });
const settled = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });

async function attach(name: string) {
  vi.mocked(blossomUploadBytes).mockResolvedValueOnce({ url: name, sha256: "x", size: 1, mimeType: "" });
  const file = new File(["x"], name, { type: "application/pdf" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => new ArrayBuffer(1) });
  fireEvent.paste(box(), { clipboardData: { items: [{ kind: "file", getAsFile: () => file }] } });
  await settled();
  expect(screen.getByText(name)).toBeInTheDocument();
}

beforeEach(() => {
  dm.log = [];
  dm.fail = [];
  dm.meanwhile = null;
  forgetDrafts();
  resetRetainedStateForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: () => {} }));
  store = createTestStore();
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  store.dispatch(dmSlice.actions.restoreDMState({ messages: { [ALICE]: [message] } }));
});

describe("a private message that is not sent yet", () => {
  it("is never in front of someone else, and neither is its file", async () => {
    const { rerender } = render(view(ALICE));
    type("only for you, Alice");
    await attach("contract.pdf");
    rerender(view(BOB));
    expect(box()).toHaveValue("");
    expect(screen.queryByText("contract.pdf")).toBeNull();
    type("hi Bob");
    press("Enter");
    await settled();
    expect(dm.log).toEqual(["text hi Bob"]);
    rerender(view(ALICE));
    expect(box()).toHaveValue("only for you, Alice");
    press("Enter");
    await settled();
    expect(dm.log.slice(1)).toEqual(["file contract.pdf", "text only for you, Alice → wrap of contract.pdf"]);
    expect(box()).toHaveValue("");
  });

  it("goes with its conversation when that is deleted, and no other", async () => {
    putDraft(draftKey(ME, `dm:${ALICE}`), { ...draftAt(""), text: "about Alice" });
    putDraft(draftKey(ME, `dm:${BOB}`), { ...draftAt(""), text: "about Bob" });
    renderWithProviders(
      <DMConversationContextMenu open onClose={() => {}} position={{ x: 0, y: 0 }} partnerPubkey={ALICE} />,
      { store },
    );
    fireEvent.click(screen.getByText("Delete conversation"));
    fireEvent.click(screen.getByText("Yes, delete"));
    expect(draftAt(draftKey(ME, `dm:${ALICE}`)).text).toBe("");
    expect(draftAt(draftKey(ME, `dm:${BOB}`)).text).toBe("about Bob");
  });
});

describe("a private message that could not be sent", () => {
  it("is back in the box of the same person, with the reason", async () => {
    dm.fail = ["text are you there?"];
    const { rerender } = render(view(ALICE));
    type("are you there?");
    press("Enter");
    rerender(view(BOB));
    await settled();
    expect(box()).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(view(ALICE));
    expect(box()).toHaveValue("are you there?");
    expect(screen.getByRole("alert")).toHaveTextContent("Message not sent. It is back in the message box. No write relays connected.");
    press("Enter");
    await settled();
    expect(dm.log).toEqual(["text are you there?"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("is still a reply to the same message", async () => {
    dm.fail = ["text yes → w1"];
    const { rerender } = render(view(ALICE));
    fireEvent.click(await screen.findByText("reply to w1"));
    type("yes");
    press("Enter");
    await settled();
    rerender(view(BOB));
    type("not a reply");
    press("Enter");
    await settled();
    rerender(view(ALICE));
    press("Enter");
    await settled();
    type("and this is none");
    press("Enter");
    await settled();
    expect(dm.log).toEqual(["text not a reply", "text yes → w1", "text and this is none"]);
  });

  it("is back with its file also when the conversation was left meanwhile", async () => {
    const { unmount } = render(view(ALICE));
    await attach("one.pdf");
    type("see page 2");
    dm.fail = ["file one.pdf"];
    press("Enter");
    unmount();
    await settled();
    render(view(ALICE));
    expect(box()).toHaveValue("see page 2");
    expect(screen.getByText("one.pdf")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Message not sent. It is back in the message box.");
    press("Enter");
    await settled();
    expect(dm.log).toEqual(["file one.pdf", "text see page 2 → wrap of one.pdf"]);
  });

  it.each([["w2", ""], ["w1", " → w1"]])("does not become an answer to another message: with a reply to %s begun it goes out as%s", async (begun, target) => {
    store.dispatch(dmSlice.actions.restoreDMState({ messages: { [ALICE]: [message, { ...message, id: "2", wrapId: "w2", rumorId: "r2" }] } }));
    dm.fail = ["text to the first → w1"];
    render(view(ALICE));
    fireEvent.click(await screen.findByText("reply to w1"));
    type("to the first");
    press("Enter");
    fireEvent.click(screen.getByText(`reply to ${begun}`));
    type("begun since");
    await settled();
    expect(box()).toHaveValue("to the first\nbegun since");
    press("Enter");
    await settled();
    expect(dm.log).toEqual([`text to the first\nbegun since${target}`]);
  });

  it("gives back only the text when its file did go out", async () => {
    render(view(ALICE));
    await attach("one.pdf");
    type("see page 2");
    dm.fail = ["text see page 2 → wrap of one.pdf"];
    press("Enter");
    await settled();
    expect(dm.log).toEqual(["file one.pdf"]);
    expect(box()).toHaveValue("see page 2");
    expect(screen.queryByText("one.pdf")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Only a part was sent. The rest is back in the message box. No write relays connected.");
  });

  it("gives back only the files that did not go out", async () => {
    render(view(ALICE));
    await attach("one.pdf");
    await attach("two.pdf");
    await attach("three.pdf");
    type("three files");
    dm.fail = ["file two.pdf"];
    press("Enter");
    await settled();
    expect(dm.log).toEqual(["file one.pdf", "text three files → wrap of one.pdf"]);
    expect(box()).toHaveValue("");
    expect(screen.queryByText("one.pdf")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Only a part was sent. The rest is back in the message box.");
    press("Enter");
    await settled();
    expect(dm.log.slice(2)).toEqual(["file two.pdf", "file three.pdf"]);
  });
});

// A message with files is several events. If the rest went out from the account
// that is open by then, its reader would learn that both are the same person.
describe("another account is opened while a private message goes out", () => {
  const openAccount = (pubkey: string) => store.dispatch(login({ pubkey, signerType: "nip07" }));

  it("the text does not follow the file from there, and waits for the account it was written in", async () => {
    render(view(ALICE));
    await attach("contract.pdf");
    type("as discussed");
    dm.meanwhile = () => openAccount(MY_OTHER_ACCOUNT);
    press("Enter");
    await settled();
    expect(dm.log).toEqual(["file contract.pdf"]);
    expect(box()).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();
    act(() => void openAccount(ME));
    expect(box()).toHaveValue("as discussed");
    expect(screen.getByRole("alert")).toHaveTextContent("Another account was opened.");
    press("Enter");
    await settled();
    expect(dm.log).toEqual(["file contract.pdf", "text as discussed"]);
  });

  it("nor do the files that are left", async () => {
    render(view(ALICE));
    await attach("one.pdf");
    await attach("two.pdf");
    dm.meanwhile = () => openAccount(MY_OTHER_ACCOUNT);
    press("Enter");
    await settled();
    expect(dm.log).toEqual(["file one.pdf"]);
  });
});

describe("editing a private message", () => {
  it("leaves a half-written message alone, and starts afresh each time", async () => {
    render(view(ALICE));
    type("half a thought");
    fireEvent.click(await screen.findByText("edit w1"));
    expect(box()).toHaveValue("the original");
    type("changed my mind");
    press("Escape");
    expect(box()).toHaveValue("half a thought");
    fireEvent.click(screen.getByText("edit w1"));
    expect(box()).toHaveValue("the original");
  });

  it("goes on with the text when the edit did not go out", async () => {
    const { rerender } = render(view(ALICE));
    fireEvent.click(await screen.findByText("edit w1"));
    type("the correction");
    rerender(view(BOB));
    expect(box()).toHaveValue("");
    rerender(view(ALICE));
    expect(box()).toHaveValue("the correction");
    dm.fail = ["edit r1 the correction"];
    press("Enter");
    await settled();
    expect(screen.getByRole("alert")).toHaveTextContent("Edit not saved. No write relays connected.");
    expect(box()).toHaveValue("the correction");
    press("Enter");
    await settled();
    expect(dm.log).toEqual(["edit r1 the correction"]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(box()).toHaveValue("");
  });
});
