/**
 * When the block renderer's chunk arrives: every message on screen has to be
 * drawn again with it, whatever that message was doing at that moment.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Provider } from "react-redux";
import { MemoryRouter } from "react-router-dom";
import { createTestStore } from "@/__tests__/helpers/createTestStore";

const chunk = vi.hoisted(() => ({ arrive: () => {}, fail: () => {}, loads: 0 }));

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  document.body.innerHTML = "";
  vi.resetModules();
  vi.doUnmock("../MessageBlocks");
});

/** `RichContent` with no chunk loaded yet, whose next load waits for the test. */
async function freshRichContent() {
  vi.resetModules();
  const real = await vi.importActual<typeof import("../MessageBlocks")>("../MessageBlocks");
  chunk.loads = 0;
  vi.doMock("../MessageBlocks", () => {
    chunk.loads++;
    return new Promise((resolve, reject) => {
      chunk.arrive = () => resolve(real);
      chunk.fail = () => reject(new Error("no chunk"));
    });
  });
  return (await import("../RichContent")).RichContent;
}

/** Outside `act`, so that effects run when React runs them, not at once. */
function mount() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const store = createTestStore();
  return (ui: React.ReactNode) =>
    root?.render(
      <Provider store={store}>
        <MemoryRouter>{ui}</MemoryRouter>
      </Provider>,
    );
}

const headings = () => [...document.querySelectorAll('[role="heading"]')].map((h) => h.textContent);

function OnCommit({ run }: { run: () => void }) {
  useLayoutEffect(run, [run]);
  return null;
}

describe("the block renderer's chunk", () => {
  it("reaches a message that was drawn just before it arrived", async () => {
    const RichContent = await freshRichContent();
    const show = mount();
    show(<RichContent content="# first" layout="message" />);
    await vi.waitFor(() => expect(chunk.loads).toBe(1));
    expect(headings()).toEqual([]);

    // The second message is on screen, its effects have not run, the chunk lands.
    const land = () => chunk.arrive();
    show(
      <>
        <RichContent content="# first" layout="message" />
        <RichContent content="# second" layout="message" />
        <OnCommit run={land} />
      </>,
    );
    await vi.waitFor(() => expect(headings()).toEqual(["first", "second"]));
  });

  it("is asked for once by many messages", async () => {
    const RichContent = await freshRichContent();
    mount()(["# a", "# b", "- c", "> d"].map((content) => <RichContent key={content} content={content} layout="message" />));
    await vi.waitFor(() => expect(chunk.loads).toBe(1));
    chunk.arrive();
    await vi.waitFor(() => expect(headings()).toEqual(["a", "b"]));
    expect(chunk.loads).toBe(1);
  });
});
