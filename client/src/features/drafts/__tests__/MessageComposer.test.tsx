/**
 * Space chat and DMs share one message box and each sends what it hands over
 * in its own way. Everything here runs for both.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { npubEncode } from "nostr-tools/nip19";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";
import type { UploadedAttachment } from "@/hooks/useFileUpload";
import { setUserEmojis } from "@/store/slices/emojiSlice";
import { forgetDrafts } from "../messageDrafts";

const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);
const PARROT = "https://emoji.test/parrot.gif";
const GIF = { id: "g1", title: "wave", url: "https://gif.test/wave.gif", previewUrl: "https://gif.test/small.gif", width: 320.4, height: 200 };

vi.mock("@/lib/nostr/profileCache", () => {
  const people = [
    { pubkey: "a".repeat(64), profile: { name: "Alice" } },
    { pubkey: "b".repeat(64), profile: { name: "Bob" } },
  ];
  return {
    profileCache: { searchCached: (query: string) => people.filter((p) => p.profile.name.toLowerCase().startsWith(query)) },
  };
});
vi.mock("@/components/chat/EmojiPicker", () => ({
  EmojiPicker: ({ onEmojiSelect }: { onEmojiSelect: (emoji: object) => void }) => (
    <>
      <button onClick={() => onEmojiSelect({ isCustom: true, shortcode: "parrot", src: "https://emoji.test/parrot.gif" })}>a parrot</button>
      <button onClick={() => onEmojiSelect({ isCustom: false, native: "🎈" })}>a balloon</button>
    </>
  ),
}));
vi.mock("@/components/chat/GifPicker", () => ({
  GifPicker: ({ onSelect }: { onSelect: (gif: typeof GIF) => void }) => <button onClick={() => onSelect(GIF)}>a GIF</button>,
}));
vi.mock("@/lib/api/gif", () => ({ registerGifShare: async () => {} }));

import { ChatInput } from "@/features/chat/ChatInput";
import { DMInput } from "@/features/dm/DMInput";

const onSend = vi.fn<(...sent: unknown[]) => Promise<void>>(async () => {});
const calls = { onEditSubmit: vi.fn(), onEditCancel: vi.fn(), onTyping: vi.fn(), onAddFiles: vi.fn(), onClearAttachments: vi.fn() };
const props = {
  ...calls,
  onSend,
  conversation: "here",
  attachments: [] as UploadedAttachment[],
  onRemoveAttachment: () => {},
  onOpenFilePicker: () => {},
  fileInputRef: { current: null },
  onFileInputChange: () => {},
  isUploading: false,
  hasAttachments: false,
};
const done = (name: string, more: object = {}) =>
  ({
    id: name, file: new File(["x"], name), previewUrl: "blob:x", status: "done",
    result: { url: `https://media.test/${name}`, mimeType: "image/png", sha256: "f".repeat(64), size: 7 }, ...more,
  }) as unknown as UploadedAttachment;

function render(composer: React.ReactElement) {
  const store = createTestStore();
  store.dispatch(setUserEmojis([{ shortcode: "parrot", url: PARROT }]));
  return renderWithProviders(composer, { store });
}
const box = () => screen.getByRole<HTMLTextAreaElement>("textbox");
/** Type a text; the cursor ends up where `|` is. */
function type(text: string) {
  const at = text.includes("|") ? text.indexOf("|") : text.length;
  fireEvent.change(box(), { target: { value: text.replace("|", ""), selectionStart: at, selectionEnd: at } });
}
/** The text with `|` at the cursor. */
const typed = () => `${box().value.slice(0, box().selectionStart)}|${box().value.slice(box().selectionStart)}`;
const press = (key: string, more: object = {}) => fireEvent.keyDown(box(), { key, ...more });
/** Pick in an open picker, or in the list under a half-typed name. */
const pick = async (name: string) => {
  const item = await screen.findByText(name);
  fireEvent.mouseDown(item);
  fireEvent.mouseUp(document.body);
  fireEvent.click(item);
};

/** A picked name or emoji puts the cursor behind itself in the next frame. */
const cursorPlaced = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));

beforeEach(() => {
  forgetDrafts();
  resetRetainedStateForTests();
  vi.clearAllMocks();
});

const chat = {
  where: "a space channel",
  composer: (more: object = {}) => <ChatInput {...props} {...more} />,
  message: { event: { id: "m1" }, displayContent: "as it was" },
  edited: { id: "m1" },
  sent: () => {
    const [content, mentions, files, emojiTags] = onSend.mock.calls[0];
    return { content, mentions, files, emojiTags };
  },
};
const dm = {
  where: "a DM",
  composer: (more: object = {}) => <DMInput {...props} {...more} />,
  message: { wrapId: "m1", content: "as it was" },
  edited: { wrapId: "m1", content: "as it was" },
  sent: () => {
    const [content, emojiTags, files] = onSend.mock.calls[0];
    return { content, files, emojiTags };
  },
};

describe.each([chat, dm])("the message box of $where", ({ composer, sent, message, edited }) => {
  const show = (more?: object) => render(composer(more));

  it("names the people picked for an @, and not one who was taken out again", async () => {
    show();
    type("hi @al| and more");
    await pick("Alice");
    await waitFor(() => expect(typed()).toBe("hi @Alice | and more"));
    type(`${box().value} @bo|`);
    await pick("Bob");
    expect(box()).toHaveValue("hi @Alice  and more @Bob ");
    type("hi @Alice and more");
    press("Enter");
    expect(sent().content).toBe(`hi nostr:${npubEncode(ALICE)} and more`);
    if ("mentions" in sent()) expect(sent()).toMatchObject({ mentions: [ALICE] });
    expect(JSON.stringify(onSend.mock.calls)).not.toContain(BOB);
  });

  it("sends the address of a custom emoji with it, completed or from the picker", async () => {
    show();
    type("so :pa|!");
    await pick(":parrot:");
    await waitFor(() => expect(typed()).toBe("so :parrot: |!"));
    press("Enter");
    expect(sent()).toMatchObject({ content: "so :parrot: !", emojiTags: [["emoji", "parrot", PARROT]] });

    onSend.mockClear();
    type("up| and away");
    fireEvent.click(screen.getByTitle("Emoji"));
    await pick("a balloon");
    await waitFor(() => expect(typed()).toBe("up🎈 | and away"));
    fireEvent.click(screen.getByTitle("Emoji"));
    await pick("a parrot");
    await waitFor(() => expect(typed()).toBe("up🎈 :parrot: | and away"));
    press("Enter");
    expect(sent()).toMatchObject({ content: "up🎈 :parrot:  and away", emojiTags: [["emoji", "parrot", PARROT]] });
  });

  it.each([
    ["a person", "@al", "Alice", { content: `nostr:${npubEncode(ALICE)}`, emojiTags: undefined }, { content: "@Alice" }],
    [
      "a custom emoji", ":pa", ":parrot:",
      { content: ":parrot:", emojiTags: [["emoji", "parrot", PARROT]] },
      // Typed out it is known too: it is one of theirs.
      { content: ":parrot:", emojiTags: [["emoji", "parrot", PARROT]] },
    ],
  ])("still knows %s after everything was deleted and that was undone", async (_, half, item, known, unknown) => {
    show();
    type(half);
    await pick(item);
    await cursorPlaced();
    const written = box().value;
    type("");
    type(written);
    press("Enter");
    expect(sent()).toMatchObject(known);

    // That one is out: the same words in the next message are only words.
    onSend.mockClear();
    type(written);
    press("Enter");
    expect(sent()).toMatchObject(unknown);
  });

  it("sends the GIF that was picked below the text, or alone", async () => {
    show();
    const send = screen.getByRole("button", { name: "" });
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByTitle("Search GIFs"));
    await pick("a GIF");
    expect(screen.queryByText("a GIF")).toBeNull();
    expect(screen.getByAltText("wave")).toBeInTheDocument();
    expect(send).toBeEnabled();
    type("hello");
    press("Enter");
    expect(sent()).toMatchObject({ content: "hello\nhttps://gif.test/wave.gif", emojiTags: undefined });
    expect(screen.queryByAltText("wave")).toBeNull();

    onSend.mockClear();
    fireEvent.click(screen.getByTitle("Search GIFs"));
    await pick("a GIF");
    press("Enter");
    expect(sent().content).toBe("https://gif.test/wave.gif");
  });

  it("holds back what is new while nothing can be sent, and keeps it", async () => {
    const { rerender } = show({ sendBlocked: true });
    const send = screen.getByRole("button", { name: "" });
    fireEvent.click(screen.getByTitle("Search GIFs"));
    await pick("a GIF");
    type("the next one");
    press("Enter");
    expect(onSend).not.toHaveBeenCalled();
    expect(box()).toHaveValue("the next one");
    expect(send).toBeDisabled();

    rerender(composer({ sendBlocked: false }));
    press("Enter");
    expect(sent().content).toBe("the next one\nhttps://gif.test/wave.gif");
  });

  it("saves an edit though nothing new can be sent", () => {
    show({ sendBlocked: true, editingMessage: message });
    type("as it should be");
    fireEvent.click(screen.getByRole("button", { name: "" }));
    expect(calls.onEditSubmit).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("opens one picker at a time, and Escape closes it and does nothing else", async () => {
    show();
    fireEvent.click(screen.getByTitle("Search GIFs"));
    expect(await screen.findByText("a GIF")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("Emoji"));
    expect(await screen.findByText("a balloon")).toBeInTheDocument();
    expect(screen.queryByText("a GIF")).toBeNull();
    expect(press("Escape")).toBe(false);
    expect(screen.queryByText("a balloon")).toBeNull();
    fireEvent.click(screen.getByTitle("Emoji"));
    expect(await screen.findByText("a balloon")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("Emoji"));
    expect(screen.queryByText("a balloon")).toBeNull();
  });

  it.each([
    ["@al", "@ali", "Alice", "@Alice "],
    [":pa", ":par", ":parrot:", ":parrot: "],
  ])("leaves the keys to the list under %s while it shows one", async (half, more, item, whole) => {
    show({ editingMessage: message });
    act(() => box().focus());
    type(half);
    await screen.findByText(item);
    fireEvent.keyUp(box(), { key: "a" });
    press("Escape");
    fireEvent.keyUp(box(), { key: "Escape" });
    expect(screen.queryByText(item)).toBeNull();
    expect(calls.onEditCancel).not.toHaveBeenCalled();
    type(more);
    await screen.findByText(item);
    press("Enter");
    expect(box()).toHaveValue(whole);
    expect(calls.onEditSubmit).not.toHaveBeenCalled();
    press("Escape");
    expect(calls.onEditCancel).toHaveBeenCalledTimes(1);
  });

  it.each([["hi @al and more", 6, "Alice"], ["so :pa and more", 6, ":parrot:"]])(
    "shows the list again when the cursor goes back into %s",
    (text, at, item) => {
      show();
      act(() => box().focus());
      type(text);
      expect(screen.queryByText(item)).toBeNull();
      box().setSelectionRange(at, at);
      fireEvent.keyUp(box(), { key: "ArrowLeft" });
      expect(screen.getByText(item)).toBeInTheDocument();
      box().setSelectionRange(text.length, text.length);
      fireEvent.mouseUp(box());
      expect(screen.queryByText(item)).toBeNull();
    },
  );

  it("sends with Enter what only looks like a name or an emoji, and not with Shift", () => {
    show();
    for (const text of ["meet me @noon", "so :what", "plain"]) {
      onSend.mockClear();
      type(text);
      expect(press("Enter", { shiftKey: true })).toBe(true);
      expect(onSend).not.toHaveBeenCalled();
      press("Enter");
      expect(sent().content).toBe(text);
    }
  });

  // Japanese and Chinese are typed as sounds, and Enter accepts the words made
  // of them; Escape goes back to the sounds.
  it.each([
    ["while they are being chosen", { isComposing: true }],
    ["in WebKit, which reports that Enter after they were", { keyCode: 229 }],
  ])("does not take the Enter that accepts words for the one that sends, %s", (_when, more) => {
    const { unmount } = show();
    type("こんにちは");
    expect(press("Enter", more)).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
    expect(box()).toHaveValue("こんにちは");
    press("Enter");
    expect(sent().content).toBe("こんにちは");
    unmount();

    show({ editingMessage: message });
    expect(press("Enter", more)).toBe(true);
    expect(press("Escape", more)).toBe(true);
    expect(calls.onEditSubmit).not.toHaveBeenCalled();
    expect(calls.onEditCancel).not.toHaveBeenCalled();
  });

  it("sends nothing when there is nothing, not yet or not here", () => {
    const { unmount } = show();
    type("   ");
    press("Enter");
    unmount();
    for (const state of [{ isUploading: true }, { disabled: true }]) {
      const view = show({ ...state, attachments: [done("a.png")], hasAttachments: true });
      type("words");
      press("Enter");
      view.unmount();
    }
    expect(onSend).not.toHaveBeenCalled();
    expect(calls.onClearAttachments).not.toHaveBeenCalled();
  });

  it("saves an edit instead of sending, unless nothing is left of it", () => {
    show({ editingMessage: message });
    expect(box()).toHaveValue("as it was");
    expect(box().placeholder).toBe("Edit message...");
    type("  ");
    press("Enter");
    expect(calls.onEditSubmit).not.toHaveBeenCalled();
    type(" as it should be ");
    press("Enter");
    expect(calls.onEditSubmit.mock.calls).toEqual([[edited, "as it should be"]]);
    expect(onSend).not.toHaveBeenCalled();
    press("Escape");
    expect(calls.onEditCancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["is over", "here", "half a thought"],
    ["is left for another conversation", "there", ""],
  ])("does not keep the text of an edit that %s", (_how, conversation, before) => {
    const { rerender } = show();
    type("half a thought");
    rerender(composer({ editingMessage: message }));
    expect(box()).toHaveValue("as it was");
    type("as it should be");
    rerender(composer({ conversation }));
    expect(box()).toHaveValue(before);
    press("Enter");
    expect(onSend.mock.calls.map(([text]) => text)).toEqual(before ? [before] : []);
    expect(calls.onEditSubmit).not.toHaveBeenCalled();
  });

  it("takes pasted files, and leaves pasted text to the browser", () => {
    show();
    const file = new File(["x"], "a.png");
    const paste = (items: object[]) => fireEvent.paste(box(), { clipboardData: { items } });
    expect(paste([{ kind: "string" }])).toBe(true);
    expect(calls.onAddFiles).not.toHaveBeenCalled();
    expect(paste([{ kind: "string" }, { kind: "file", getAsFile: () => file }])).toBe(false);
    expect(calls.onAddFiles.mock.calls).toEqual([[[file]]]);
  });
});

it("a space channel sends files as links, each with what is known about it", async () => {
  render(chat.composer({ attachments: [done("a.png", { dim: "3x4" }), done("b.png"), done("failed.png", { status: "error" })], hasAttachments: true }));
  fireEvent.click(screen.getByTitle("Search GIFs"));
  await pick("a GIF");
  type("look");
  press("Enter");
  const known = { mimeType: "image/png", sha256: "f".repeat(64), size: 7 };
  expect(chat.sent()).toEqual({
    content: "look\nhttps://media.test/a.png\nhttps://media.test/b.png\nhttps://gif.test/wave.gif",
    mentions: [],
    files: [
      { url: "https://media.test/a.png", ...known, dim: "3x4" },
      { url: "https://media.test/b.png", ...known },
      { url: "https://gif.test/wave.gif", mimeType: "image/gif", dim: "320x200" },
    ],
    emojiTags: undefined,
  });
  expect(calls.onClearAttachments).toHaveBeenCalledTimes(1);
});

it("where I can't attach files, a GIF goes as the link it is", async () => {
  render(chat.composer({ canAttachFiles: false }));
  fireEvent.click(screen.getByTitle("Search GIFs"));
  await pick("a GIF");
  press("Enter");
  expect(chat.sent()).toEqual({ content: "https://gif.test/wave.gif", mentions: [], files: undefined, emojiTags: undefined });
});

it("a DM never puts the address of an encrypted file into the text", () => {
  const secret = done("secret.png", { dmFile: { key: "k" } });
  render(dm.composer({ attachments: [secret, done("plain.png")], hasAttachments: true }));
  type("look");
  press("Enter");
  expect(dm.sent()).toEqual({ content: "look\nhttps://media.test/plain.png", files: [secret], emojiTags: undefined });
});

it("tells the other side of a DM that something is being typed, not that it was deleted", () => {
  render(dm.composer());
  type("h");
  type("");
  expect(calls.onTyping).toHaveBeenCalledTimes(1);
});

it("a message that is refused comes back with the people, emojis and GIF in it", async () => {
  onSend.mockRejectedValueOnce(new Error("no"));
  render(chat.composer());
  fireEvent.click(screen.getByTitle("Search GIFs"));
  await pick("a GIF");
  type("@al");
  await pick("Alice");
  press("Enter");
  expect(box()).toHaveValue("");
  await act(async () => {});
  expect(box()).toHaveValue("@Alice ");
  expect(screen.getByAltText("wave")).toBeInTheDocument();
  press("Enter");
  expect(onSend.mock.calls[1]).toEqual(onSend.mock.calls[0]);
});
