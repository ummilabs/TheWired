import { describe, it, expect, beforeEach, vi } from "vitest";
import type { ChangeEvent, ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { nip19 } from "nostr-tools";
import { Provider } from "react-redux";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from "react-router-dom";

const h = vi.hoisted(() => ({
  desktop: true,
  /** What waits on the native side, and what the page asked it, in order. */
  waiting: null as string | null,
  calls: [] as string[],
  arrived: null as (() => void) | null,
}));

vi.mock("@/lib/platform", async (original) => ({
  ...(await original<object>()),
  get isTauri() {
    return h.desktop;
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string) => {
    h.calls.push(command);
    const link = h.waiting;
    h.waiting = null;
    return link;
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: () => void) => {
    h.calls.push(`listen ${event}`);
    h.arrived = handler;
    return () => {
      h.calls.push("stop");
      h.arrived = null;
    };
  },
}));
// ProseMirror needs a real contentEditable. The text is written as Markdown.
vi.mock("@/features/longform/RichArticleEditor", () => ({ RichArticleEditor: () => null }));

import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { Modal } from "@/components/ui/Modal";
import { ChatInput } from "@/features/chat/ChatInput";
import { DMInput } from "@/features/dm/DMInput";
import { ArticleEditor } from "@/features/longform/ArticleEditor";
// The editor's preview loads this on demand. Loaded here, it is there at once.
import "@/features/longform/ArticleMarkdown";
import { NoteComposer } from "@/features/profile/NoteComposer";
import { login } from "@/store/slices/identitySlice";
import { LinkOpener } from "../LinkOpener";

const NOTE = "0f".repeat(32);

const page = { path: "", navigate: (() => {}) as NavigateFunction };
function Page() {
  page.path = useLocation().pathname;
  page.navigate = useNavigate();
  return null;
}

/** The shell with `children` on the page at `path`, and nothing at the others. */
function open(children: ReactNode = null, path = "/") {
  const store = createTestStore();
  store.dispatch(login({ pubkey: "ab".repeat(32), signerType: "nip07" }));
  return render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[path]}>
        <Page />
        <LinkOpener />
        <Routes>
          <Route path={path} element={children} />
          <Route path="*" element={null} />
        </Routes>
      </MemoryRouter>
    </Provider>,
  );
}

/** A link is clicked in another program while the app is running. */
async function linkArrives(link = `thewired:note/${NOTE}`) {
  await waitFor(() => expect(h.arrived).not.toBeNull());
  h.waiting = link;
  await act(async () => h.arrived!());
}

const question = () => screen.queryByRole("alertdialog", { name: "Open the link?" });
const answer = (name: string) => fireEvent.click(within(question()!).getByRole("button", { name }));
const type = (field: HTMLElement, value: string) => fireEvent.input(field, { target: { value } });

beforeEach(() => {
  h.desktop = true;
  h.waiting = null;
  h.calls = [];
  h.arrived = null;
});

describe("links clicked in another program", () => {
  it("opens the one the app was started with, asked for only once it listens", async () => {
    h.waiting = `thewired:note/${NOTE}`;
    open();
    await waitFor(() => expect(page.path).toBe(`/note/${NOTE}`));
    expect(h.calls).toEqual(["listen link:waiting", "link_take"]);
  });

  it("opens one that arrives later, and goes on listening after a change of page", async () => {
    open();
    await waitFor(() => expect(h.calls).toEqual(["listen link:waiting", "link_take"]));
    expect(page.path).toBe("/");

    act(() => void page.navigate("/settings"));
    await linkArrives("thewired:space/music-lovers");

    expect(page.path).toBe("/space/music-lovers");
    expect(h.calls.filter((call) => call.startsWith("listen"))).toHaveLength(1);
    expect(h.calls).not.toContain("stop");
  });

  it("stays where it is when the link names nothing the app can show", async () => {
    open();
    await linkArrives("thewired:settings");
    expect(page.path).toBe("/");
    expect(question()).toBeNull();
  });

  it("stops listening with the shell", async () => {
    const { unmount } = open();
    await waitFor(() => expect(h.arrived).not.toBeNull());
    unmount();
    expect(h.calls).toContain("stop");
  });

  it("asks nothing in a browser", async () => {
    h.desktop = false;
    open();
    await act(async () => {});
    expect(h.calls).toEqual([]);
  });
});

describe("a link while something typed could be lost", () => {
  const box = {
    conversation: "with a friend",
    onSend: async () => {},
    onEditSubmit: () => {},
    attachments: [],
    onRemoveAttachment: () => {},
    onClearAttachments: () => {},
    onOpenFilePicker: () => {},
    onAddFiles: () => {},
    fileInputRef: { current: null },
    onFileInputChange: () => {},
    isUploading: false,
    hasAttachments: false,
  };

  it("asks in the article editor. No keeps the text, yes goes there", async () => {
    open(<ArticleEditor mode="new" seed={{ content: "" }} onPublished={() => {}} onCancel={() => {}} />, "/write");
    fireEvent.click(screen.getByTitle("Markdown"));
    const body = () => screen.getByPlaceholderText<HTMLTextAreaElement>(/Write your article here/);
    type(body(), "Hours of work");

    await linkArrives();
    expect(question()).toHaveTextContent("may be lost");
    answer("Cancel");
    expect(question()).toBeNull();
    expect(page.path).toBe("/write");
    expect(body().value).toBe("Hours of work");

    await linkArrives();
    answer("Open the link");
    await waitFor(() => expect(page.path).toBe(`/note/${NOTE}`));
    await waitFor(() => expect(question()).toBeNull());
  });

  it("asks over a note that is being written, until it is empty again", async () => {
    open(<NoteComposer prompt="Say something" />);
    fireEvent.click(screen.getByText("Say something"));
    const note = screen.getByPlaceholderText("Say something");
    type(note, "half a sent");
    await linkArrives();
    expect(question()).not.toBeNull();
    answer("Cancel");

    type(note, "");
    await linkArrives();
    expect(question()).toBeNull();
    expect(page.path).toBe(`/note/${NOTE}`);
  });

  it("asks over a dialog that was typed into, also when its next step has no field", async () => {
    const amount = (onChange?: (event: ChangeEvent) => void) => (
      <Modal open label="Zap" onClose={() => {}}>
        <input type="number" placeholder="Amount" onChange={onChange} />
      </Modal>
    );
    const { unmount } = open(amount());
    await linkArrives();
    expect(question()).toBeNull();
    unmount();

    open(amount((event) => event.target.remove()));
    type(screen.getByPlaceholderText("Amount"), "2100");
    await linkArrives();
    expect(question()).not.toBeNull();
    expect(page.path).toBe("/");
  });

  it("asks over a dialog that takes files: one dropped on it is not typed", async () => {
    open(<Modal open label="Upload" onClose={() => {}}><input type="file" /></Modal>);
    await linkArrives();
    expect(question()).not.toBeNull();
  });

  it("leads to the latest link when another one arrives before the answer", async () => {
    open(<textarea placeholder="About you" />);
    type(screen.getByPlaceholderText("About you"), "I am");
    await linkArrives();
    await linkArrives("thewired:space/music-lovers");
    answer("Open the link");
    await waitFor(() => expect(page.path).toBe("/space/music-lovers"));
  });

  it("counts on every form outside a dialog keeping its own draft, so these are all there are", () => {
    const sources = import.meta.glob<string>(["../../../**/*.tsx", "!../../../**/__tests__/**"], {
      query: "?raw",
      import: "default",
      eager: true,
    });
    expect(Object.keys(sources).filter((path) => sources[path].includes("<form")).sort()).toEqual([
      "../../drafts/MessageComposer.tsx",
      "../../reports/ReportDialog.tsx", // in a dialog, where a link asks first
      "../../search/SearchPanel.tsx",
      "../../status/StatusModal.tsx", // in a dialog too
    ]);
  });

  it.each([
    ["a search", <input placeholder="Search music..." />, "Search music..."],
    ["a filter", <input type="search" placeholder="Find people" />, "Find people"],
    ["a slider", <input type="range" aria-label="Volume" />, "Volume"],
    ["a chat message, which has a draft of its own", <ChatInput memberPubkeys={[]} {...box} />, "Send a message..."],
    ["a direct message, the same", <DMInput {...box} />, "Send a message..."],
  ])("does not ask over %s", async (_what, field, name) => {
    open(field);
    type(screen.queryByPlaceholderText(name) ?? screen.getByLabelText(name), "50");
    await linkArrives();
    expect(question()).toBeNull();
    expect(page.path).toBe(`/note/${NOTE}`);
  });
});

describe("nostr links on the app's own pages", () => {
  const link = `nostr:${nip19.noteEncode(NOTE)}`;

  /** Clicks a link to `href`, drawn inside `container`; answers whether the browser may follow it. */
  function click(href: string, container: HTMLElement = document.createElement("article")): boolean {
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.innerHTML = "<b>label</b>";
    container.append(anchor);
    document.body.append(container);
    const followed = fireEvent.click(anchor.firstElementChild!);
    container.remove();
    return followed;
  }

  it.each([true, false])("opens one in the app, and nothing the link is in (desktop: %s)", async (desktop) => {
    h.desktop = desktop;
    const { unmount } = open();
    await act(async () => {});
    const card = document.createElement("div");
    const openCard = vi.fn();
    card.addEventListener("click", openCard);

    expect(click(link, card)).toBe(false);
    expect(page.path).toBe(`/note/${NOTE}`);
    expect(openCard).not.toHaveBeenCalled();

    unmount();
    expect(click(link)).toBe(true);
  });

  it("asks first when something typed on the page could be lost", async () => {
    open(<textarea placeholder="Reply" />);
    type(screen.getByPlaceholderText("Reply"), "I think");
    let followed = true;
    act(() => void (followed = click(link)));
    expect(followed).toBe(false);
    expect(page.path).toBe("/");
    answer("Open the link");
    await waitFor(() => expect(page.path).toBe(`/note/${NOTE}`));
  });

  it.each(["https://example.com/", "nostr:nonsense", "/settings"])("leaves %s alone", async (href) => {
    open();
    await act(async () => {});
    // The browser's own answer to a click is not under test: it cannot navigate here.
    expect(click(href)).toBe(true);
    expect(page.path).toBe("/");
  });

  it.each([true, false])("does nothing in the editor's preview (desktop: %s)", async (desktop) => {
    h.desktop = desktop;
    open(
      <ArticleEditor mode="new" seed={{ content: `[the note](${link})` }} onPublished={() => {}} onCancel={() => {}} />,
      "/write",
    );
    fireEvent.click(screen.getByTitle("Preview"));
    // Handled, so that no other program is asked to open it either.
    expect(fireEvent.click(await screen.findByRole("link", { name: "the note" }))).toBe(false);
    expect(page.path).toBe("/write");
    expect(question()).toBeNull();
    expect(screen.getByRole("link", { name: "the note" })).toBeInTheDocument();
  });

  it("leaves a link alone that is being written", async () => {
    open();
    await act(async () => {});
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    // jsdom does not know this property.
    Object.defineProperty(HTMLElement.prototype, "isContentEditable", {
      configurable: true,
      get(this: HTMLElement) {
        return this.closest("[contenteditable=true]") !== null;
      },
    });
    try {
      expect(click(link, editor)).toBe(true);
      expect(page.path).toBe("/");
    } finally {
      delete (HTMLElement.prototype as { isContentEditable?: boolean }).isContentEditable;
    }
  });
});
