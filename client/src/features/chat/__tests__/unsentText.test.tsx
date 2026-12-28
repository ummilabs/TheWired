/**
 * What someone writes in a space and has not sent. One ChatView stays mounted
 * for every channel in turn, and is unmounted when they look at anything else:
 * their text, reply, files and edits must stay with the channel they were
 * started in, and a send that fails must give them back.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore, type TestStore } from "@/__tests__/helpers/createTestStore";
import { VirtualViewport } from "@/__tests__/helpers/virtualList";
import { addEvent, hideMessage, indexChatMessage } from "@/store/slices/eventsSlice";
import { login } from "@/store/slices/identitySlice";
import { setActiveChannel, setActiveSpace } from "@/store/slices/spacesSlice";
import { forgetDrafts } from "@/features/drafts/messageDrafts";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";

const signer = vi.hoisted(() => ({
  sent: [] as UnsignedEvent[],
  answer: null as null | (() => Promise<void>),
}));
vi.mock("@/lib/nostr/publish", () => ({
  signWithAccount: vi.fn(),
  signAndPublish: async (unsigned: UnsignedEvent) => {
    await signer.answer?.();
    signer.sent.push(unsigned);
    return { ...unsigned, id: `sent-${signer.sent.length}`, sig: "" };
  },
}));
vi.mock("@/lib/nostr/relayManager", () => ({ relayManager: new Proxy({}, { get: () => () => undefined }) }));
vi.mock("@/lib/api/blossom", () => ({
  ownBlossomOrigin: () => "http://localhost:9080",
  blossomUpload: async (file: File) => ({ url: `https://media.test/${file.name}`, sha256: "a".repeat(64), size: 3, mimeType: file.type }),
  blossomUploadBytes: vi.fn(),
}));
vi.mock("@/features/spaces/usePermissions", () => ({ usePermissions: () => ({ can: () => true, permissions: [] }) }));
vi.mock("@/features/polls/usePollVotesSub", () => ({ usePollVotesSub: () => {} }));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("@/features/profile/UserPopoverContext", () => ({ useUserPopover: () => ({ openUserPopover: () => {} }) }));
vi.mock("@/lib/nostr/profileCache", () => ({ profileCache: { warmPubkeys: () => {} } }));
vi.mock("@/components/content/RichContent", () => ({ RichContent: ({ content }: { content: string }) => <span>{content}</span> }));
vi.mock("../ChatMessage", () => ({
  ChatMessage: ({ event, onReply, onEdit }: { event: NostrEvent; onReply?: (id: string, pubkey: string) => void; onEdit: (e: NostrEvent) => void }) => (
    <div>
      <button onClick={() => onReply?.(event.id, event.pubkey)}>reply to {event.id}</button>
      <button onClick={() => onEdit(event)}>edit {event.id}</button>
    </div>
  ),
}));

import { ChatView } from "../ChatView";

const ME = "a".repeat(64);
const OTHER_ACCOUNT = "b".repeat(64);

let store: TestStore;
const open = (space: string, channel: string) =>
  act(() => {
    store.dispatch(setActiveSpace(space));
    store.dispatch(setActiveChannel(`${space}:${channel}`));
  });
const show = () => renderWithProviders(<VirtualViewport><ChatView /></VirtualViewport>, { store });
const box = () => screen.getByPlaceholderText<HTMLTextAreaElement>(/^(Send a|Edit) message\.\.\.$/);
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const press = (key: string) => fireEvent.keyDown(box(), { key });
const settled = () => act(async () => {});
async function attach(name: string) {
  const file = new File(["x"], name, { type: "application/pdf" });
  fireEvent.paste(box(), { clipboardData: { items: [{ kind: "file", getAsFile: () => file }] } });
  await settled();
  expect(screen.getByText(name)).toBeInTheDocument();
}

function ownMessage(id: string, minutesOld = 1) {
  const event = { id, pubkey: ME, kind: 9, tags: [], content: `text of ${id}`, sig: "", created_at: Math.floor(Date.now() / 1000) - minutesOld * 60 };
  store.dispatch(addEvent(event));
  store.dispatch(indexChatMessage({ groupId: "space:general", eventId: id }));
}

/** Deleted here, on another device or by a moderator: all of them end in this. */
const remove = (id: string) => act(() => void store.dispatch(hideMessage(id)));

/** The signer answers when the test says so. */
function heldSigner() {
  let refuse!: () => void;
  signer.answer = () => new Promise((_, reject) => { refuse = () => reject(new Error("The signer did not answer.")); });
  return () => act(async () => refuse());
}

beforeEach(() => {
  signer.sent = [];
  signer.answer = null;
  forgetDrafts();
  resetRetainedStateForTests();
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: () => {} }));
  store = createTestStore();
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  open("space", "general");
});

describe("a message that is not sent yet", () => {
  it("stays in its channel, and is there again after a look elsewhere", () => {
    const view = show();
    type("half a thought");
    open("space", "random");
    expect(box()).toHaveValue("");
    type("another");
    open("space", "general");
    expect(box()).toHaveValue("half a thought");

    view.unmount();
    show();
    expect(box()).toHaveValue("half a thought");
    open("space", "random");
    expect(box()).toHaveValue("another");
  });

  it("is not shown to another account", () => {
    show();
    type("mine alone");
    act(() => { store.dispatch(login({ pubkey: OTHER_ACCOUNT, signerType: "nip07" })); });
    expect(box()).toHaveValue("");
    act(() => { store.dispatch(login({ pubkey: ME, signerType: "nip07" })); });
    expect(box()).toHaveValue("mine alone");
  });

  it("goes when it is sent, and only that one", async () => {
    show();
    type("for random");
    open("space", "random");
    type("sent now");
    press("Enter");
    await settled();
    expect(signer.sent.map((e) => e.content)).toEqual(["sent now"]);
    expect(box()).toHaveValue("");
    open("space", "general");
    expect(box()).toHaveValue("for random");
  });

  it("keeps the files that were added to it, and shows them in no other channel", async () => {
    const view = show();
    type("look at this");
    await attach("pic.pdf");
    open("space", "random");
    expect(screen.queryByText("pic.pdf")).toBeNull();
    type("no file here");
    press("Enter");
    await settled();
    open("space", "general");
    expect(screen.getByText("pic.pdf")).toBeInTheDocument();
    view.unmount();
    show();
    expect(screen.getByText("pic.pdf")).toBeInTheDocument();
    press("Enter");
    await settled();
    expect(signer.sent.map((e) => e.content)).toEqual(["no file here", "look at this\nhttps://media.test/pic.pdf"]);
  });

  it("keeps the reply it was going to be", async () => {
    ownMessage("m1");
    show();
    fireEvent.click(await screen.findByText("reply to m1"));
    open("space", "random");
    expect(screen.queryByText(/Replying to/)).toBeNull();
    type("not a reply");
    press("Enter");
    await settled();
    open("space", "general");
    expect(screen.getByText(/Replying to/)).toBeInTheDocument();
    type("the reply");
    press("Enter");
    await settled();
    const names = (e: UnsignedEvent) => e.tags.some((t) => t.includes("m1"));
    expect(signer.sent.map((e) => [e.content, names(e)])).toEqual([["not a reply", false], ["the reply", true]]);
    expect(screen.queryByText(/Replying to/)).toBeNull();
  });

  it("is no reply any more once the message it answers is deleted", async () => {
    ownMessage("m1");
    ownMessage("m2");
    show();
    fireEvent.click(await screen.findByText("reply to m1"));
    type("yes, all of it");
    remove("m2");
    expect(screen.getByText(/Replying to/)).toBeInTheDocument();
    remove("m1");
    expect(screen.queryByText(/Replying to/)).toBeNull();
    press("Enter");
    await settled();
    expect(signer.sent.map((e) => e.content)).toEqual(["yes, all of it"]);
    expect(JSON.stringify(signer.sent[0].tags)).not.toContain("m1");
  });
});

describe("a message that could not be sent", () => {
  it("is back in the box with everything that belonged to it, and says why", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    ownMessage("m1");
    show();
    fireEvent.click(await screen.findByText("reply to m1"));
    await attach("pic.pdf");
    type("important");
    const refuse = heldSigner();
    press("Enter");
    expect(box()).toHaveValue("");
    expect(screen.getByText(/important/)).toBeInTheDocument();
    type("and then");
    await refuse();
    expect(box()).toHaveValue("important\nand then");
    expect(screen.getByText("pic.pdf")).toBeInTheDocument();
    expect(screen.getByText(/Replying to/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Message not sent. It is back in the message box. The signer did not answer.");

    signer.answer = null;
    press("Enter");
    await settled();
    expect(signer.sent).toHaveLength(1);
    expect(signer.sent[0].content).toBe("important\nand then\nhttps://media.test/pic.pdf");
    expect(signer.sent[0].tags.some((t) => t.includes("m1"))).toBe(true);
  });

  it.each([["m2", false], ["m1", true]])("does not become an answer to another message: with a reply to %s begun, it answers m1: %s", async (begun, stays) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    ownMessage("m1");
    ownMessage("m2");
    show();
    fireEvent.click(await screen.findByText("reply to m1"));
    type("to the first");
    const refuse = heldSigner();
    press("Enter");
    fireEvent.click(screen.getByText(`reply to ${begun}`));
    type("begun since");
    await refuse();
    expect(box()).toHaveValue("to the first\nbegun since");
    expect(screen.queryByText(/Replying to/) !== null).toBe(stays);
    signer.answer = null;
    press("Enter");
    await settled();
    const named = JSON.stringify(signer.sent[0].tags);
    expect([named.includes("m1"), named.includes("m2")]).toEqual([stays, false]);
  });

  it("goes back to the channel it was written in, not to the one that is open", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    show();
    type("for the team only");
    const refuse = heldSigner();
    press("Enter");
    open("other-space", "public");
    // Long enough for a row to show up, if one did.
    await settled();
    expect(screen.queryByText(/for the team only/)).toBeNull();
    await refuse();
    expect(box()).toHaveValue("");
    expect(screen.queryByText(/for the team only/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    open("space", "general");
    expect(box()).toHaveValue("for the team only");
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it.each(["left", "left and opened again"])("is back also when the chat was %s while it was being sent", async (how) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    ownMessage("m1");
    const view = show();
    fireEvent.click(await screen.findByText("reply to m1"));
    await attach("pic.pdf");
    type("slow one");
    const refuse = heldSigner();
    press("Enter");
    view.unmount();
    if (how === "left and opened again") show();
    await refuse();
    if (how === "left") show();
    expect(box()).toHaveValue("slow one");
    expect(screen.getByText("pic.pdf")).toBeInTheDocument();
    expect(screen.getByText(/Replying to/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Message not sent. It is back in the message box.");
  });

  it("says why for six seconds in which the chat can be seen", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Behind Music, or a channel of another kind, the chat goes on hidden.
    let hidden = true;
    Element.prototype.checkVisibility = () => !hidden;
    vi.useFakeTimers();
    try {
      show();
      type("important");
      const refuse = heldSigner();
      press("Enter");
      await refuse();
      act(() => void vi.advanceTimersByTime(60_000));
      expect(screen.getByRole("alert")).toBeInTheDocument();
      hidden = false;
      const window = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      act(() => void vi.advanceTimersByTime(60_000));
      expect(screen.getByRole("alert")).toBeInTheDocument();
      window.mockRestore();
      act(() => void vi.advanceTimersByTime(5_000));
      expect(screen.getByRole("alert")).toBeInTheDocument();
      act(() => void vi.advanceTimersByTime(1_000));
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
      delete (Element.prototype as { checkVisibility?: unknown }).checkVisibility;
    }
  });
});

describe("editing a message", () => {
  it("leaves a half-written message alone, also when the edit is given up", async () => {
    ownMessage("m1");
    show();
    type("half a thought");
    fireEvent.click(await screen.findByText("edit m1"));
    await waitFor(() => expect(box()).toHaveValue("text of m1"));
    type("better text");
    press("Escape");
    expect(box()).toHaveValue("half a thought");
    // Given up: the next edit starts from the message again.
    fireEvent.click(screen.getByText("edit m1"));
    expect(box()).toHaveValue("text of m1");
    type("best text");
    press("Enter");
    await settled();
    expect(signer.sent.map((e) => e.content)).toEqual(["best text"]);
    expect(box()).toHaveValue("half a thought");
  });

  it("waits in its channel with what was changed so far, and is no message in another", async () => {
    ownMessage("m1");
    show();
    type("half a thought");
    fireEvent.click(await screen.findByText("edit m1"));
    type("better text");
    open("space", "random");
    expect(box()).toHaveValue("");
    expect(screen.queryByText("Editing message")).toBeNull();
    press("Enter");
    await settled();
    expect(signer.sent).toEqual([]);
    open("space", "general");
    expect(screen.getByText("Editing message")).toBeInTheDocument();
    expect(box()).toHaveValue("better text");
    press("Escape");
    expect(box()).toHaveValue("half a thought");
  });

  it.each(["is open", "is not open"])("ends when the message is deleted while its channel %s: what was typed before is back, and only that is sent", async (how) => {
    ownMessage("m1");
    show();
    type("half a thought");
    fireEvent.click(await screen.findByText("edit m1"));
    type("better text");
    if (how === "is not open") open("space", "random");
    remove("m1");
    open("space", "general");
    expect(screen.queryByText("Editing message")).toBeNull();
    expect(box()).toHaveValue("half a thought");
    press("Enter");
    await settled();
    expect(signer.sent.map((e) => e.content)).toEqual(["half a thought"]);
    expect(JSON.stringify(signer.sent[0].tags)).not.toContain("m1");
  });

  it("does not come back for a message that was deleted while the edit was on its way", async () => {
    ownMessage("m1");
    show();
    fireEvent.click(await screen.findByText("edit m1"));
    type("better text");
    const refuse = heldSigner();
    press("Enter");
    remove("m1");
    await refuse();
    expect(screen.queryByText("Editing message")).toBeNull();
    expect(box()).toHaveValue("");
  });

  it("goes on after an edit that did not go out, with the text", async () => {
    ownMessage("m1");
    show();
    fireEvent.click(await screen.findByText("edit m1"));
    type("better text");
    signer.answer = async () => { throw new Error("The signer did not answer."); };
    press("Enter");
    await settled();
    expect(screen.getByRole("alert")).toHaveTextContent("Edit not saved. The signer did not answer.");
    expect(screen.getByText("Editing message")).toBeInTheDocument();
    expect(box()).toHaveValue("better text");
  });

  it("says so when the 15 minutes are over, and keeps the text", async () => {
    ownMessage("m1", 16);
    show();
    fireEvent.click(await screen.findByText("edit m1"));
    type("too late");
    press("Enter");
    await settled();
    expect(signer.sent).toEqual([]);
    expect(screen.getByRole("alert")).toHaveTextContent("Edit not saved. A message can be changed for 15 minutes.");
    expect(box()).toHaveValue("too late");
  });
});
