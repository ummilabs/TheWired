import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/react";
import { Provider } from "react-redux";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { getDB } from "@/lib/db/database";
import { getDraft, upsertDraft } from "@/lib/db/articleDraftStore";
import { ArticleEditor } from "../ArticleEditor";
import { parseLongFormEvent } from "../useLongForm";

/**
 * Every way an article gets into the editor, with the real rich text editor:
 * none may write back a version that lost something.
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

const PK = "1".repeat(64);
const TABLE = "Before\n\n| a | b |\n| - | -: |\n| 1 | 2 |\n\nAfter";
const TASKS = "- [ ] a\n- [x] b";
const TURNED_AWAY = /The rich text view can't keep/;

function open(props: Partial<Parameters<typeof ArticleEditor>[0]>) {
  render(
    <Provider store={store}>
      <ArticleEditor mode="new" onPublished={vi.fn()} onCancel={vi.fn()} {...props} />
    </Provider>,
  );
}

const source = () => screen.getByPlaceholderText<HTMLTextAreaElement>(/Write your article here/);

async function richEditor(): Promise<Editor> {
  await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull(), { timeout: 5000 });
  return (document.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
}

async function saveDraft(content: string) {
  const fields = { title: "T", summary: "", image: "", tags: "", content, visibility: "public" as const, spaceId: "", channelId: "" };
  await upsertDraft(PK, "draft-1", fields, 1);
}

beforeEach(async () => {
  localStorage.clear();
  await (await getDB()).clear("articleDrafts");
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: PK, signerType: "nip07" }));
  uploadMock.mockReset();
  signAndPublishMock.mockReset();
  signAndPublishMock.mockImplementation(async (event: object) => ({ ...event, id: "e".repeat(64), sig: "s" }));
});

describe("an article the rich text view cannot hold", () => {
  it("opens in Markdown for editing, says why, and is published as it was", async () => {
    const initial = parseLongFormEvent({
      id: "e".repeat(64), pubkey: PK, created_at: 1, kind: 30023, sig: "", content: TABLE,
      tags: [["d", "a"], ["title", "T"]],
    });
    open({ mode: "edit", initial });
    expect((await screen.findByRole("status", {}, { timeout: 5000 })).textContent).toBe(
      "The rich text view can't keep tables, so this article is open in Markdown.",
    );
    expect(source().value).toBe(TABLE);

    fireEvent.click(screen.getByRole("button", { name: /publish|update|save/i }));
    await waitFor(() => expect(signAndPublishMock).toHaveBeenCalledTimes(1));
    expect(signAndPublishMock.mock.calls[0][0].content).toBe(TABLE);
  });

  it("opens in Markdown as a saved draft", async () => {
    await saveDraft(TABLE);
    open({ resumeDraftId: "draft-1" });
    expect(await screen.findByText(TURNED_AWAY, {}, { timeout: 5000 })).toBeTruthy();
    expect(source().value).toBe(TABLE);
    expect((await getDraft("draft-1"))?.content).toBe(TABLE);
  });

  it("opens in Markdown as a draft of the AI assistant", async () => {
    open({ seed: { title: "T", content: TASKS } });
    expect((await screen.findByText(TURNED_AWAY, {}, { timeout: 5000 })).textContent).toContain("task lists");
    expect(source().value).toBe(TASKS);
  });

  it("goes back to Markdown when the rich text view is chosen, until it can hold the article", async () => {
    open({});
    fireEvent.click(screen.getByTitle("Markdown"));
    fireEvent.change(source(), { target: { value: TABLE } });
    fireEvent.click(screen.getByTitle("Rich text"));
    expect(await screen.findByText(TURNED_AWAY, {}, { timeout: 5000 })).toBeTruthy();
    expect(source().value).toBe(TABLE);

    fireEvent.change(source(), { target: { value: "#### a" } });
    fireEvent.click(screen.getByTitle("Rich text"));
    expect((await richEditor()).getHTML()).toBe("<h4>a</h4>");
    expect(screen.queryByText(TURNED_AWAY)).toBeNull();
  });
});

describe("text that arrives late", () => {
  it.each(["Preview", "Markdown"])("an image from the rich text view is there when %s was opened meanwhile", async (view) => {
    let finish = (_result: { url: string }) => {};
    uploadMock.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    open({ seed: { title: "T", content: "a" } });
    const editor = await richEditor();
    const items = [{ kind: "file", getAsFile: () => new File(["1"], "cat.png", { type: "image/png" }) }];
    fireEvent.paste(editor.view.dom, { clipboardData: { items, getData: () => "" } });
    await waitFor(() => expect(uploadMock).toHaveBeenCalled());

    fireEvent.click(screen.getByTitle(view));
    await waitFor(() => expect(editor.isDestroyed).toBe(true));
    await act(async () => finish({ url: "https://example.com/cat.png" }));
    fireEvent.click(screen.getByTitle("Markdown"));
    expect(source().value).toBe("a\n![cat](https://example.com/cat.png)");
  });

  it("undo in a resumed draft does not lead back to an empty article", async () => {
    await saveDraft("From before");
    open({ resumeDraftId: "draft-1" });
    await screen.findByText("From before", {}, { timeout: 5000 });
    const editor = await richEditor();
    act(() => void editor.commands.undo());
    fireEvent.click(screen.getByTitle("Markdown"));
    expect(source().value).toBe("From before");
  });

  it.each<[how: string, start: (file: File) => void]>([
    ["pasted", (file) => fireEvent.paste(source(), { clipboardData: { items: [{ kind: "file", getAsFile: () => file }] } })],
    ["added", (file) => {
      const inputs = [...document.querySelectorAll<HTMLInputElement>('input[type="file"]')];
      fireEvent.change(inputs[inputs.length - 1], { target: { files: [file] } });
    }],
  ])("an image %s in Markdown does not undo what is typed in the rich text view meanwhile", async (_how, start) => {
    let finish = (_result: { url: string }) => {};
    uploadMock.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    open({ seed: { title: "T", content: "a" } });
    fireEvent.click(screen.getByTitle("Markdown"));
    start(new File(["1"], "cat.png", { type: "image/png" }));
    await waitFor(() => expect(uploadMock).toHaveBeenCalled());

    fireEvent.click(screen.getByTitle("Rich text"));
    const editor = await richEditor();
    act(() => void editor.commands.insertContentAt(2, " typed later"));
    await act(async () => finish({ url: "https://example.com/cat.png" }));

    expect(editor.getText()).toContain("a typed later");
    expect(editor.getHTML()).toContain("https://example.com/cat.png");
  });
});
