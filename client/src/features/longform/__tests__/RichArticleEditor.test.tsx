import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/react";
import { RichArticleEditor } from "../RichArticleEditor";

vi.mock("@/lib/media/uploadPlan", () => ({
  uploadWithContext: vi.fn(async () => ({ url: "https://example.com/new.png" })),
}));

const TABLE = "| a |\n| - |\n| 1 |";

function setup(value: string) {
  const onChange = vi.fn();
  const onNotKept = vi.fn();
  const element = (text: string) => (
    <RichArticleEditor
      value={text}
      onChange={onChange}
      onNotKept={onNotKept}
      uploadContext={{ kind: "public" }}
    />
  );
  const { container, rerender } = render(element(value));
  return { container, onChange, onNotKept, setValue: (text: string) => rerender(element(text)) };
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

  it("turns away an article it would lose a part of, and never touches it", () => {
    const { container, onChange, onNotKept } = setup(TABLE);
    expect(onNotKept).toHaveBeenCalledWith("tables");
    expect(container.querySelector(".ProseMirror")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows text that was set from outside", async () => {
    const { container, onChange, setValue } = setup("a");
    const editor = await editorIn(container);
    setValue("a\n\n![b](https://example.com/b.png)");
    expect(editor.getHTML()).toContain("https://example.com/b.png");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("turns away text from outside that it would lose a part of", async () => {
    const { container, onChange, onNotKept, setValue } = setup("a");
    const editor = await editorIn(container);
    setValue(`a\n\n${TABLE}`);
    expect(onNotKept).toHaveBeenCalledWith("tables");
    expect(editor.getText()).toBe("a");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("puts an uploaded image on a line of its own", async () => {
    const { container, onChange } = setup("## a");
    const editor = await editorIn(container);
    editor.commands.setTextSelection(2);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["1"], "cat.png", { type: "image/png" })] } });
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange).toHaveBeenLastCalledWith("## a\n\n![cat](https://example.com/new.png)");

    // Writing goes on below it.
    editor.commands.insertContent("b");
    expect(onChange).toHaveBeenLastCalledWith("## a\n\n![cat](https://example.com/new.png)\n\nb");
  });
});
