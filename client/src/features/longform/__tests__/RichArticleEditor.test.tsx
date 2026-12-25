import { useState, type SetStateAction } from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/react";
import { RichArticleEditor } from "../RichArticleEditor";

vi.mock("@/lib/media/uploadPlan", () => ({
  uploadWithContext: vi.fn(async () => ({ url: "https://example.com/new.png" })),
}));

const TABLE = "| a |\n| - |\n| 1 |";

/** The editor in a parent that keeps the text, as `ArticleEditor` does. */
function setup(initial: string) {
  const onChange = vi.fn();
  const onNotKept = vi.fn();
  let setValue = (_text: SetStateAction<string>) => {};
  function Parent() {
    const [value, set] = useState(initial);
    setValue = (text) => act(() => set(text));
    return (
      <RichArticleEditor
        value={value}
        onChange={(text) => {
          onChange(text);
          set(text);
        }}
        onNotKept={onNotKept}
        uploadContext={{ kind: "public" }}
      />
    );
  }
  const { container } = render(<Parent />);
  return { container, onChange, onNotKept, setValue: (text: SetStateAction<string>) => setValue(text) };
}

/** The editor behind the text on screen. */
async function editorIn(container: HTMLElement): Promise<Editor> {
  await waitFor(() => expect(container.querySelector(".ProseMirror")).not.toBeNull());
  return (container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
}

/**
 * Types as a browser does: it changes the page, and the editor reads that back.
 * Throws when two versions of prosemirror-model are installed.
 */
async function type(editor: Editor, letter: string, pos: number) {
  const { node, offset } = editor.view.domAtPos(pos, -1);
  (node as Text).insertData(offset, letter);
  await act(async () => {});
}

/** Types at the end of the text, letter by letter. */
async function typeAtEnd(editor: Editor, text: string) {
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  for (const letter of text) await type(editor, letter, editor.state.selection.from);
}

/** Pastes what a browser finds in the clipboard. */
function paste(editor: Editor, data: Record<string, string>) {
  const clipboardData = { getData: (type: string) => data[type] ?? "", items: [], files: [] };
  fireEvent.paste(editor.view.dom, { clipboardData });
}

// The editor asks where the cursor is on screen. jsdom does not know.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;

beforeEach(() => vi.clearAllMocks());

describe("RichArticleEditor", () => {
  it("opens an article without changing it and hands back what is typed", async () => {
    const { container, onChange, onNotKept } = setup("#### a\n\n![1](https://example.com/1.png)\n## b");
    const editor = await editorIn(container);
    expect(onChange).not.toHaveBeenCalled();

    await type(editor, "x", 2);
    expect(onChange).toHaveBeenLastCalledWith("#### ax\n\n![1](https://example.com/1.png)\n\n## b");
    expect(onNotKept).not.toHaveBeenCalled();
  });

  it("keeps every letter while the text goes to the parent and back", async () => {
    const { container, onChange } = setup("a\n\nb");
    const editor = await editorIn(container);
    for (const [i, letter] of [..." cd e"].entries()) await type(editor, letter, 2 + i);
    expect(editor.getHTML()).toBe("<p>a cd e</p><p>b</p>");
    expect(onChange).toHaveBeenLastCalledWith("a cd e\n\nb");
  });

  it("turns away an article it would lose a part of, and never touches it", () => {
    const { container, onChange, onNotKept } = setup(TABLE);
    expect(onNotKept).toHaveBeenCalledWith("tables");
    expect(container.querySelector(".ProseMirror")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows text that was set from outside", async () => {
    const { container, onChange, setValue } = setup("a");
    const editor = await editorIn(container);
    setValue("b\n\n![c](https://example.com/c.png)");
    expect(editor.getText().trim()).toBe("b");
    expect(editor.getHTML()).toContain("https://example.com/c.png");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("leaves the cursor and the last space alone when an image arrives while somebody types", async () => {
    const { container, onChange, setValue } = setup("first\n\nlast");
    const editor = await editorIn(container);
    editor.commands.setTextSelection(3);
    for (const letter of "AB ") await type(editor, letter, editor.state.selection.from);
    setValue((now) => `${now}\n![cat](https://example.com/cat.png)`);
    for (const letter of "CD") await type(editor, letter, editor.state.selection.from);
    expect(onChange).toHaveBeenLastCalledWith("fiAB CDrst\n\nlast\n\n![cat](https://example.com/cat.png)");
  });

  it.each([
    ["first\n\nlast\n", 3, "fiABrst\n\nlast\n\n![cat](https://example.com/cat.png)"],
    ["", 1, "AB\n\n![cat](https://example.com/cat.png)"],
  ])("leaves the cursor alone when an image arrives behind %j", async (text, cursor, after) => {
    const { container, onChange, setValue } = setup(text);
    const editor = await editorIn(container);
    editor.commands.setTextSelection(cursor);
    setValue(`${text}![cat](https://example.com/cat.png)`);
    expect(onChange).not.toHaveBeenCalled();
    editor.commands.insertContent("AB");
    expect(onChange).toHaveBeenLastCalledWith(after);
  });

  it("turns away text from outside that it would lose a part of", async () => {
    const { container, onChange, onNotKept, setValue } = setup("a");
    const editor = await editorIn(container);
    setValue(`a\n\n${TABLE}`);
    expect(onNotKept).toHaveBeenCalledWith("tables");
    expect(editor.getText()).toBe("a");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("puts an uploaded image on a line of its own behind the selected text", async () => {
    const { container, onChange } = setup("## a");
    const editor = await editorIn(container);
    editor.commands.setTextSelection({ from: 1, to: 2 });
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["1"], "cat.png", { type: "image/png" })] } });
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange).toHaveBeenLastCalledWith("## a\n\n![cat](https://example.com/new.png)");

    // Writing goes on below it.
    editor.commands.insertContent("b");
    expect(onChange).toHaveBeenLastCalledWith("## a\n\n![cat](https://example.com/new.png)\n\nb");
  });
});

describe("signs that are pasted or typed", () => {
  it.each([
    ["Markdown", { "text/plain": "Run `SELECT * FROM a`, `SELECT * FROM b`, `__init__` or `curl https://example.com`." }],
    ["a page", { "text/html": "<p>Run <code>SELECT * FROM a</code>, <code>SELECT * FROM b</code>, <code>__init__</code> or <code>curl https://example.com</code>.</p>" }],
  ])("leaves code from %s as it is", async (_from, data) => {
    const { container, onChange } = setup("a ");
    const editor = await editorIn(container);
    editor.commands.setTextSelection(2);
    paste(editor, data);
    expect(onChange).toHaveBeenLastCalledWith(
      "aRun `SELECT * FROM a`, `SELECT * FROM b`, `__init__` or `curl https://example.com`.",
    );
  });

  it.each([
    ["a nostr link", "[Alice](nostr:npub1abc) b"],
    ["descriptions and titles that are numbers", '![1](https://example.com/1.png "2") [b](https://example.com "3")'],
  ])("keeps %s when a passage is moved", async (_what, markdown) => {
    const { container, onChange } = setup(markdown);
    const editor = await editorIn(container);
    const html = editor.getHTML();
    editor.commands.clearContent(true);
    paste(editor, { "text/html": html });
    expect(onChange).toHaveBeenLastCalledWith(markdown);
  });

  it("makes links of pasted addresses, but nothing of stars in a page", async () => {
    const { container, onChange } = setup("a");
    const editor = await editorIn(container);
    editor.commands.setTextSelection(2);
    paste(editor, { "text/html": "<p>: 2 * 3 * 4, see https://example.com/b.</p>" });
    expect(editor.getHTML()).toContain('href="https://example.com/b"');
    expect(onChange).toHaveBeenLastCalledWith("a: 2 \\* 3 \\* 4, see <https://example.com/b>.");
  });

  it.each([
    ["makes marks of signs", "a", " **b** and `c`", "a **b** and `c`"],
    ["takes no sign out of code before it", "`__init`x", " is__ `SELECT *` FROM a* b", "`__init`x is\\_\\_ `SELECT *` FROM a\\* b"],
    ["leaves what stands in front of code", "a", " (`b`)", "a (`b`)"],
    ["does not take backticks in the text for new code", "\\`a\\` hello", " you", "\\`a\\` hello you"],
  ])("%s while typing", async (_what, before, typed, after) => {
    const { container, onChange } = setup(before);
    const editor = await editorIn(container);
    await typeAtEnd(editor, typed);
    expect(onChange).toHaveBeenLastCalledWith(after);
  });
});
