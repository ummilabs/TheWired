import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/react";
import { Provider } from "react-redux";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { ArticleEditor } from "../ArticleEditor";
import { parseLongFormEvent } from "../useLongForm";

/**
 * In a text from the assistant no picture loads before a click, whatever the
 * editor does with it. With the real rich text editor and the real preview.
 */

const { signAndPublishMock, uploadMock } = vi.hoisted(() => ({ signAndPublishMock: vi.fn(), uploadMock: vi.fn() }));
vi.mock("@/lib/nostr/publish", () => ({
  signAndPublish: signAndPublishMock,
  signAndSaveLocally: vi.fn(),
  publishExisting: vi.fn(),
}));
vi.mock("@/lib/media/uploadPlan", async (original) => ({
  ...(await original<typeof import("@/lib/media/uploadPlan")>()),
  uploadWithContext: uploadMock,
}));

// jsdom has no layout, and ProseMirror asks where the cursor is to scroll to it.
Object.assign(Range.prototype, {
  getClientRects: () => [],
  getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0 }),
});

const PK = "1".repeat(64);
const CAT = "https://cats.example/cat.png?size=2";
const DOG = "https://dogs.example/dog.png";
const TEXT = `Start\n\n![A cat](${CAT})\n\n[![A dog](${DOG})](https://example.com/dogs)\n\nEnd`;

/** Every address an `<img>` of the page was given. A browser asks for it at once, also when the element is never shown. */
let requested: string[];

const inPage = () => [...document.querySelectorAll("img[src]")].map((img) => img.getAttribute("src"));
const waiting = (host: string) => screen.queryAllByRole("button", { name: `Load image from ${host}` });
const view = (name: "Rich text" | "Markdown" | "Preview") => fireEvent.click(screen.getByTitle(name));

async function richEditor(): Promise<Editor> {
  await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull(), { timeout: 5000 });
  return (document.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
}

function open(props: Partial<Parameters<typeof ArticleEditor>[0]>) {
  render(
    <Provider store={store}>
      <ArticleEditor mode="new" onPublished={vi.fn()} onCancel={vi.fn()} {...props} />
    </Provider>,
  );
  return richEditor();
}

const fromAssistant = (content = TEXT) => open({ seed: { title: "T", content } });
const ownArticle = (content: string) =>
  open({
    mode: "edit",
    initial: parseLongFormEvent({
      id: "e".repeat(64), pubkey: PK, created_at: 1, kind: 30023, sig: "", content, tags: [["d", "a"], ["title", "T"]],
    }),
  });

function paste(editor: Editor, data: Record<string, string>) {
  const clipboardData = { items: [], files: [], getData: (type: string) => data[type] ?? "" };
  act(() => void fireEvent.paste(editor.view.dom, { clipboardData }));
}

// Loaded here, so that no test has to wait for both.
beforeAll(() => Promise.all([import("../RichArticleEditor"), import("../ArticleMarkdown")]), 30_000);

beforeEach(() => {
  localStorage.clear();
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: PK, signerType: "nip07" }));
  uploadMock.mockReset();
  signAndPublishMock.mockReset();
  signAndPublishMock.mockImplementation(async (event: object) => ({ ...event, id: "e".repeat(64), sig: "s" }));

  requested = [];
  const setAttribute = Element.prototype.setAttribute;
  vi.spyOn(Element.prototype, "setAttribute").mockImplementation(function (this: Element, name, value) {
    if (this.nodeName === "IMG" && name === "src" && this.ownerDocument === document) requested.push(value);
    setAttribute.call(this, name, value);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("pictures in a text from the assistant", () => {
  it("wait for a click in every view, and after undo and redo", async () => {
    const editor = await fromAssistant();
    expect(waiting("cats.example")).toHaveLength(1);
    expect(waiting("dogs.example")).toHaveLength(1);

    act(() => void editor.chain().selectAll().deleteSelection().run());
    expect(waiting("cats.example")).toHaveLength(0);
    act(() => void editor.commands.undo());
    expect(waiting("cats.example")).toHaveLength(1);
    act(() => void editor.commands.redo());
    act(() => void editor.commands.undo());

    view("Preview");
    await screen.findByText("End", {}, { timeout: 5000 });
    expect(waiting("cats.example")).toHaveLength(1);
    expect(waiting("dogs.example")).toHaveLength(1);

    view("Markdown");
    view("Rich text");
    await richEditor();
    expect(waiting("cats.example")).toHaveLength(1);

    expect(requested).toEqual([]);
    expect(inPage()).toEqual([]);
  });

  it("show that they are selected, since the next key press may delete them", async () => {
    const editor = await fromAssistant("Start\n\n![A cat](https://cats.example/cat.png)\n\nEnd");
    const marked = () => waiting("cats.example")[0]!.classList.contains("border-primary");
    let at = 0;
    editor.state.doc.descendants((node, pos) => void (node.type.name === "image" && (at = pos)));

    act(() => void editor.commands.setNodeSelection(at));
    expect(marked()).toBe(true);
    act(() => void editor.commands.setTextSelection(1));
    expect(marked()).toBe(false);
  });

  it("load one by one, and stay loaded in the other view and after undo", async () => {
    const editor = await fromAssistant();
    fireEvent.click(waiting("cats.example")[0]);
    expect(inPage()).toEqual([CAT]);
    expect(waiting("dogs.example")).toHaveLength(1);
    expect(document.activeElement).toBe(editor.view.dom);

    act(() => void editor.chain().selectAll().deleteSelection().run());
    act(() => void editor.commands.undo());
    expect(inPage()).toEqual([CAT]);

    view("Preview");
    await screen.findByText("End", {}, { timeout: 5000 });
    expect(inPage()).toEqual([CAT]);

    // The picture is the label of a link, which the click must not follow.
    expect(fireEvent.click(waiting("dogs.example")[0])).toBe(false);
    expect(inPage()).toEqual([CAT, DOG]);

    view("Rich text");
    await richEditor();
    expect(inPage()).toEqual([CAT, DOG]);
    expect(new Set(requested)).toEqual(new Set([CAT, DOG]));
  });

  it("stay in the article that is published, loaded or not", async () => {
    const editor = await fromAssistant();
    act(() => void editor.commands.insertContentAt(1, "Re"));
    fireEvent.click(waiting("cats.example")[0]);
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(signAndPublishMock).toHaveBeenCalledTimes(1));
    expect(signAndPublishMock.mock.calls[0][0].content).toBe(`Re${TEXT}`);
  });

  it("keep waiting when they are cut and pasted, or come with more text from the chat", async () => {
    const editor = await fromAssistant(`![A cat](${CAT})`);
    act(() => void editor.commands.selectAll());
    const { dom } = editor.view.serializeForClipboard(editor.state.selection.content());
    act(() => void editor.commands.deleteSelection());
    paste(editor, { "text/html": dom.innerHTML, "text/plain": "" });
    expect(waiting("cats.example")).toHaveLength(1);

    paste(editor, { "text/plain": `![A dog](${DOG})` });
    expect(waiting("dogs.example")).toHaveLength(1);

    expect(requested).toEqual([]);
    view("Markdown");
    const { value } = screen.getByPlaceholderText<HTMLTextAreaElement>(/Write your article here/);
    expect(value).toContain(`![A cat](${CAT})`);
    expect(value).toContain(`![A dog](${DOG})`);
  });
});

describe("pictures that need no click", () => {
  it("are the ones uploaded into such a text", async () => {
    uploadMock.mockResolvedValue({ url: "https://media.example/new.png" });
    const editor = await fromAssistant();
    const file = new File(["1"], "new.png", { type: "image/png" });
    const clipboardData = { items: [{ kind: "file", getAsFile: () => file }], getData: () => "" };
    await act(async () => void fireEvent.paste(editor.view.dom, { clipboardData }));
    expect(inPage()).toEqual(["https://media.example/new.png"]);

    view("Preview");
    await screen.findByText("End", {}, { timeout: 5000 });
    expect(inPage()).toEqual(["https://media.example/new.png"]);
    expect(waiting("cats.example")).toHaveLength(1);
  });

  it("are the ones in a passage copied from a page", async () => {
    const editor = await fromAssistant();
    paste(editor, { "text/html": `<p>Seen <img src="https://page.example/seen.png"></p>`, "text/plain": "Seen" });
    expect(inPage()).toEqual(["https://page.example/seen.png"]);
    expect(waiting("cats.example")).toHaveLength(1);
  });

  it("are all in an article of one's own", async () => {
    await ownArticle(TEXT);
    expect(inPage()).toEqual([CAT, DOG]);
    view("Preview");
    await screen.findByText("End", {}, { timeout: 5000 });
    expect(inPage()).toEqual([CAT, DOG]);
  });

  it("are the ones pasted into such an article, also from a text in which they waited", async () => {
    const editor = await ownArticle("Mine");
    paste(editor, { "text/html": `<p>Cut <img data-waiting-src="${CAT}"></p>`, "text/plain": "Cut" });
    expect(inPage()).toEqual([CAT]);
  });
});
