/** How statuses are drawn: in a list, on a card, on a profile page. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import type { RootState } from "@/store";
import type { Statuses } from "../statusStore";

const h = vi.hoisted(() => ({ statuses: {} as Record<string, Statuses>, asked: [] as Array<string | null> }));

vi.mock("../statusStore", () => ({
  useStatuses: (pubkey: string | null) => {
    h.asked.push(pubkey);
    return (pubkey && h.statuses[pubkey]) || {};
  },
  writeStatus: vi.fn(),
}));

import { UserStatusView } from "../UserStatusView";

const ME = "a".repeat(64);
const ANA = "b".repeat(64);
const signedIn = { identity: { pubkey: ME, muteList: [], relayList: [] } as unknown as RootState["identity"] };
const show = (props: Parameters<typeof UserStatusView>[0]) =>
  renderWithProviders(<UserStatusView {...props} />, { preloadedState: signedIn });

const link = (url: string, path?: string) => ({ url, host: new URL(url).hostname, path });

beforeEach(() => {
  h.statuses = {};
  h.asked = [];
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("on a card", () => {
  it("draws nothing at all where there is no status", () => {
    expect(show({ pubkey: ANA, on: "card" }).container).toBeEmptyDOMElement();
  });

  it("has what somebody is up to first, then what they listen to", () => {
    h.statuses[ANA] = { music: { id: "2", text: "Song - A Band" }, general: { id: "1", text: "On tour" } };
    const { container } = show({ pubkey: ANA, on: "card" });
    expect([...container.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["On tour", "Song - A Band"]);
    const mark = screen.getByRole("img", { name: "Listening to" });
    expect(mark.closest("p")).toHaveTextContent("Song - A Band");
  });

  it("shows a text as it was typed: no markup, no mentions, no links", () => {
    const text = "<b>Hi</b> **you** nostr:npub1xyz https://example.com :smile:";
    h.statuses[ANA] = { general: { id: "1", text } };
    const { container } = show({ pubkey: ANA, on: "card" });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(container.querySelector("b, strong, a, img")).toBeNull();
  });

  it("names the site a link really leads to, next to the text", () => {
    h.statuses[ANA] = { general: { id: "1", text: "Live now", link: link("https://example.com/live") } };
    show({ pubkey: ANA, on: "card" });
    const a = screen.getByRole("link", { name: "example.com" });
    expect(a).toHaveAttribute("href", "https://example.com/live");
    expect(a).toHaveAttribute("title", "https://example.com/live");
    expect(a).toHaveAttribute("target", "_blank");
    expect(a.getAttribute("rel")).toContain("noopener");
    expect(screen.getByText("Live now")).not.toContainElement(a);
  });

  it("opens the platform's own pages in the app", () => {
    const url = `https://thewired.app/music/track/${ANA}/song`;
    h.statuses[ANA] = { music: { id: "1", text: "Song", link: link(url, `/music/track/${ANA}/song`) } };
    show({ pubkey: ANA, on: "card" });
    const a = screen.getByRole("link", { name: "thewired.app" });
    expect(a).toHaveAttribute("href", url);
    expect(a).not.toHaveAttribute("target");
  });

  it("tells when it takes up more or less room", () => {
    const onResize = vi.fn();
    h.statuses[ANA] = { general: { id: "1", text: "On tour" } };
    const { rerender } = show({ pubkey: ANA, on: "card", onResize });
    const calls = onResize.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    rerender(<UserStatusView pubkey={ANA} on="card" onResize={onResize} />);
    expect(onResize).toHaveBeenCalledTimes(calls);
    h.statuses[ANA] = {};
    rerender(<UserStatusView pubkey={ANA} on="card" onResize={onResize} />);
    expect(onResize.mock.calls.length).toBeGreaterThan(calls);
  });

  it("has no way to set a status: it closes with the first click outside it", () => {
    h.statuses[ME] = { general: { id: "1", text: "Here" } };
    show({ pubkey: ME, on: "card" });
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("on a profile page", () => {
  it("lets the person set their own, and nobody else's", () => {
    h.statuses[ANA] = { general: { id: "1", text: "On tour" } };
    show({ pubkey: ANA, on: "page" });
    expect(screen.queryByRole("button")).toBeNull();
    cleanup();

    show({ pubkey: ME, on: "page" });
    fireEvent.click(screen.getByRole("button", { name: "Set status" }));
    expect(screen.getByRole("dialog", { name: "Your status" })).toBeInTheDocument();
  });

  it("says that there is one to change", () => {
    h.statuses[ME] = { general: { id: "1", text: "Here" } };
    show({ pubkey: ME, on: "page" });
    expect(screen.getByRole("button", { name: "Change status" })).toBeInTheDocument();
  });
});

describe("in a list", () => {
  /** What the browser would tell the row about its place on screen. */
  let tell: (isIntersecting: boolean) => void;
  beforeEach(() => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
          tell = (isIntersecting) => act(() => callback([{ isIntersecting }]));
        }
        observe() {}
        disconnect() {}
      },
    );
  });

  it("asks only while the row is on screen", () => {
    h.statuses[ANA] = { general: { id: "1", text: "On tour" } };
    const { container } = show({ pubkey: ANA, on: "row" });
    expect(h.asked).toEqual([null]);
    expect(container).toHaveTextContent("");
    tell(true);
    expect(h.asked.pop()).toBe(ANA);
    expect(container).toHaveTextContent("On tour");
    tell(false);
    expect(h.asked.pop()).toBeNull();
  });

  it("has one line without a link: what they are up to, or else what they listen to", () => {
    h.statuses[ANA] = {
      general: { id: "1", text: "On tour", link: link("https://example.com/") },
      music: { id: "2", text: "Song - A Band" },
    };
    const { container, unmount } = show({ pubkey: ANA, on: "row" });
    tell(true);
    expect(container).toHaveTextContent(/^On tour$/);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
    unmount();

    h.statuses[ANA] = { music: { id: "2", text: "Song - A Band" } };
    show({ pubkey: ANA, on: "row" });
    tell(true);
    expect(screen.getByRole("img", { name: "Listening to" }).parentElement).toHaveTextContent("Song - A Band");
  });
});
