import { describe, it, expect, beforeEach, vi } from "vitest";
import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { nip19 } from "nostr-tools";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";

const h = vi.hoisted(() => ({
  platform: { isTauri: true },
  /** What waits on the native side, and what the page asked it, in order. */
  waiting: null as string | null,
  calls: [] as string[],
  arrived: null as (() => void) | null,
}));

vi.mock("@/lib/platform", () => h.platform);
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

import { useOpenedLinks } from "../useOpenedLinks";

const NOTE = "0f".repeat(32);

const wrapper = ({ children }: { children: ReactNode }) => (
  <MemoryRouter initialEntries={["/"]}>{children}</MemoryRouter>
);

function useHarness() {
  useOpenedLinks();
  return { path: useLocation().pathname, navigate: useNavigate() };
}

beforeEach(() => {
  h.platform.isTauri = true;
  h.waiting = null;
  h.calls = [];
  h.arrived = null;
});

describe("links clicked in another program", () => {
  it("opens the one the app was started with, asked for only once it listens", async () => {
    h.waiting = `thewired:note/${NOTE}`;
    const { result } = renderHook(useHarness, { wrapper });

    await waitFor(() => expect(result.current.path).toBe(`/note/${NOTE}`));
    expect(h.calls).toEqual(["listen link:waiting", "link_take"]);
  });

  it("opens one that arrives later, and goes on listening after a change of page", async () => {
    const { result } = renderHook(useHarness, { wrapper });
    await waitFor(() => expect(h.calls).toEqual(["listen link:waiting", "link_take"]));
    expect(result.current.path).toBe("/");

    act(() => result.current.navigate("/settings"));
    h.waiting = "thewired:space/music-lovers";
    await act(async () => h.arrived!());

    expect(result.current.path).toBe("/space/music-lovers");
    expect(h.calls.filter((call) => call.startsWith("listen"))).toHaveLength(1);
    expect(h.calls).not.toContain("stop");
  });

  it("stays where it is when the link names nothing the app can show", async () => {
    h.waiting = "thewired:settings";
    const { result } = renderHook(useHarness, { wrapper });
    await waitFor(() => expect(h.calls).toContain("link_take"));
    await act(async () => {});
    expect(result.current.path).toBe("/");
  });

  it("stops listening with the shell", async () => {
    const { unmount } = renderHook(useHarness, { wrapper });
    await waitFor(() => expect(h.arrived).not.toBeNull());
    unmount();
    expect(h.calls).toContain("stop");
  });

  it("asks nothing in a browser", async () => {
    h.platform.isTauri = false;
    renderHook(useHarness, { wrapper });
    await act(async () => {});
    expect(h.calls).toEqual([]);
  });
});

describe("nostr links on the app's own pages", () => {
  /** Clicks a link to `href`, drawn inside `container`; answers whether the browser may follow it. */
  function click(href: string, container: HTMLElement = document.createElement("article")): boolean {
    const link = document.createElement("a");
    link.href = href;
    link.innerHTML = "<b>label</b>";
    container.append(link);
    document.body.append(container);
    let followed = true;
    act(() => {
      followed = link.firstElementChild!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    container.remove();
    return followed;
  }

  it.each([true, false])("opens one in the app, and nothing the link is in (desktop: %s)", async (desktop) => {
    h.platform.isTauri = desktop;
    const { result, unmount } = renderHook(useHarness, { wrapper });
    await act(async () => {});
    const card = document.createElement("div");
    const openCard = vi.fn();
    card.addEventListener("click", openCard);

    expect(click(`nostr:${nip19.noteEncode(NOTE)}`, card)).toBe(false);
    expect(result.current.path).toBe(`/note/${NOTE}`);
    expect(openCard).not.toHaveBeenCalled();

    unmount();
    expect(click(`nostr:${nip19.noteEncode(NOTE)}`)).toBe(true);
  });

  it.each(["https://example.com/", "nostr:nonsense", "/settings"])("leaves %s alone", async (href) => {
    const { result } = renderHook(useHarness, { wrapper });
    await act(async () => {});
    // The browser's own answer to a click is not under test: it cannot navigate here.
    expect(click(href)).toBe(true);
    expect(result.current.path).toBe("/");
  });

  it("leaves a link alone that is being written", async () => {
    const { result } = renderHook(useHarness, { wrapper });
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
      expect(click(`nostr:${nip19.noteEncode(NOTE)}`, editor)).toBe(true);
      expect(result.current.path).toBe("/");
    } finally {
      delete (HTMLElement.prototype as { isContentEditable?: boolean }).isContentEditable;
    }
  });
});
