import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor, act, fireEvent } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { VirtualViewport, virtualListContent } from "@/__tests__/helpers/virtualList";
import { createTestStore, type TestStore } from "@/__tests__/helpers/createTestStore";
import type { NostrEvent } from "@/types/nostr";

const mockNavigate = vi.fn();
vi.mock("react-router-dom", async (orig) => ({
  ...(await orig<typeof import("react-router-dom")>()),
  useNavigate: () => mockNavigate,
}));
vi.mock("@/lib/api/feeds", () => ({ getTrending: vi.fn() }));
vi.mock("@/lib/api/search", () => ({ searchPosts: vi.fn() }));
vi.mock("@/lib/nostr/eventPipeline", () => ({ processIncomingEvent: vi.fn() }));
vi.mock("@/components/content/EmbeddedNote", () => ({
  EmbeddedNote: ({ idRef }: { idRef: { id: string } }) => <article data-testid="post">{idRef.id}</article>,
}));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: { name: "Ada" } }) }));
vi.mock("@/components/virtual/VirtualFeed", async (orig) => {
  const { VirtualFeed } = await orig<typeof import("@/components/virtual/VirtualFeed")>();
  return { VirtualFeed: vi.fn(VirtualFeed) };
});
const reported = vi.hoisted(() => [] as string[][]);
vi.mock("@/features/profile/engagementCollector", () => ({
  useEngagementRange: () => (ids: readonly string[]) => void reported.push([...ids]),
}));

import { getTrending } from "@/lib/api/feeds";
import { searchPosts } from "@/lib/api/search";
import { processIncomingEvent } from "@/lib/nostr/eventPipeline";
import { addEvent } from "@/store/slices/eventsSlice";
import { setMuteList } from "@/store/slices/identitySlice";
import { VirtualFeed } from "@/components/virtual/VirtualFeed";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";
import { PostsSegment } from "../PostsSegment";

const mockTrending = vi.mocked(getTrending);
const mockSearch = vi.mocked(searchPosts);
const mockProcess = vi.mocked(processIncomingEvent);

function post(id: string, over: Partial<NostrEvent> = {}): NostrEvent {
  return { id, pubkey: "a".repeat(64), kind: 1, created_at: 1_700_000_000, tags: [], content: `text of ${id}`, sig: "s", ...over };
}
const trending = (event: NostrEvent, engaged = true) => ({ event, engaged });
const shown = () => screen.queryAllByTestId("post").map((el) => el.textContent);
/** The list from top to bottom, headings included. */
const lines = () =>
  [...virtualListContent().querySelectorAll('h2, [data-testid="post"]')].map((el) =>
    el.tagName === "H2" ? `# ${el.textContent}` : el.textContent,
  );
const asked = (over: object) => expect.objectContaining({ limit: 30, ...over });

/** The page around it: what scrolls, and room for five rows. */
function Posts({ query = "" }: { query?: string }) {
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  return (
    <VirtualViewport height={500} rowHeight={100}>
      <div ref={setScrollEl}>
        <PostsSegment query={query} scrollEl={scrollEl} />
      </div>
    </VirtualViewport>
  );
}

describe("PostsSegment", () => {
  let store: TestStore;

  beforeEach(() => {
    store = createTestStore();
    resetRetainedStateForTests();
    reported.length = 0;
    mockNavigate.mockReset();
    mockTrending.mockReset().mockResolvedValue({ data: [] });
    mockSearch.mockReset().mockResolvedValue({ data: [] });
    // Stands in for the pipeline: a checked event is in the store afterwards.
    mockProcess.mockReset().mockImplementation(async (event) => {
      store.dispatch(addEvent(event as NostrEvent));
    });
  });

  it("puts what people engaged with under Trending, in the server's order, and the rest under Recent", async () => {
    mockTrending.mockResolvedValue({
      data: [trending(post("b", { created_at: 1 })), trending(post("a")), trending(post("new"), false)],
    });
    renderWithProviders(<Posts />, { store });
    await waitFor(() => expect(shown()).toHaveLength(3));
    expect(mockTrending).toHaveBeenCalledWith(asked({ type: "note" }));
    expect(lines()).toEqual(["# Trending", "b", "a", "# Recent", "new"]);
    expect(screen.queryByTestId("sort-disclosure")).not.toBeInTheDocument();
  });

  it("never calls new posts trending: without engagement the list reads Recent and says why", async () => {
    mockTrending.mockResolvedValue({ data: [trending(post("new"), false)] });
    renderWithProviders(<Posts />, { store });
    await waitFor(() => expect(shown()).toEqual(["new"]));
    expect(lines()).toEqual(["# Recent", "new"]);
    expect(screen.getByTestId("sort-disclosure")).toHaveTextContent("Recent — not enough signal for trending yet");
  });

  it("shows only events the pipeline let through", async () => {
    mockProcess.mockImplementation(async (event) => {
      if ((event as NostrEvent).id !== "bad-signature") store.dispatch(addEvent(event as NostrEvent));
    });
    mockTrending.mockResolvedValue({ data: [trending(post("bad-signature")), trending(post("good"))] });
    renderWithProviders(<Posts />, { store });
    await waitFor(() => expect(shown()).toEqual(["good"]));
  });

  it("skips entries without an event, as an older server sends them", async () => {
    mockTrending.mockResolvedValue({ data: [{ eventId: "x", score: 1 } as never, trending(post("a"))] });
    renderWithProviders(<Posts />, { store });
    await waitFor(() => expect(shown()).toEqual(["a"]));
  });

  it("leaves out muted accounts and words, at once when one is added", async () => {
    mockTrending.mockResolvedValue({
      data: [trending(post("a")), trending(post("b", { pubkey: "b".repeat(64) })), trending(post("c", { content: "Buy CRYPTO now" }))],
    });
    renderWithProviders(<Posts />, { store });
    await waitFor(() => expect(shown()).toEqual(["a", "b", "c"]));
    act(() => {
      store.dispatch(
        setMuteList({ mutes: [{ type: "pubkey", value: "b".repeat(64) }, { type: "word", value: "crypto" }], createdAt: 1 }),
      );
    });
    expect(shown()).toEqual(["a"]);
  });

  it("asks again for another kind, and does not show the old answer under it", async () => {
    mockTrending.mockResolvedValueOnce({ data: [trending(post("note"))] });
    renderWithProviders(<Posts />, { store });
    await waitFor(() => expect(shown()).toEqual(["note"]));

    let answer!: (v: { data: ReturnType<typeof trending>[] }) => void;
    mockTrending.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(screen.getByRole("button", { name: "Media" }));
    expect(shown()).toEqual([]);
    expect(screen.getByTestId("row-skeleton")).toBeInTheDocument();
    expect(mockTrending).toHaveBeenLastCalledWith(asked({ type: "media" }));
    await act(async () => answer({ data: [trending(post("video", { kind: 21, tags: [["title", "Sunset"]] }))] }));
    await waitFor(() => expect(shown()).toEqual(["video"]));
  });

  it("search: only the newest request paints", async () => {
    let first!: (v: { data: NostrEvent[] }) => void;
    mockSearch
      .mockReturnValueOnce(new Promise((resolve) => (first = resolve)))
      .mockResolvedValueOnce({ data: [post("match")] });
    const { rerender } = renderWithProviders(<Posts query="ho" />, { store });
    await waitFor(() => expect(mockSearch).toHaveBeenCalledTimes(1));
    rerender(<Posts query=" hot " />);
    await waitFor(() => expect(shown()).toEqual(["match"]));
    expect(mockSearch).toHaveBeenLastCalledWith("hot", asked({ type: "note" }));
    expect(mockTrending).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Results" })).toBeInTheDocument();
    expect(lines()).toEqual(["match"]);

    await act(async () => first({ data: [post("stale")] }));
    expect(shown()).toEqual(["match"]);
  });

  it("shows a video's title, but not one behind a content warning", async () => {
    mockTrending.mockResolvedValue({
      data: [
        trending(post("plain", { kind: 21, tags: [["title", "Sunset"]] })),
        trending(post("covered", { kind: 21, tags: [["title", "Spoiler"], ["content-warning", "ending"]] })),
      ],
    });
    renderWithProviders(<Posts />, { store });
    await waitFor(() => expect(shown()).toHaveLength(2));
    expect(screen.getByRole("heading", { name: "Sunset" })).toBeInTheDocument();
    expect(screen.queryByText("Spoiler")).not.toBeInTheDocument();
  });

  it("names an article's author and opens the article", async () => {
    mockTrending.mockResolvedValue({
      data: [trending(post("essay", { kind: 30023, tags: [["d", "x"], ["title", "On Relays"]] }))],
    });
    renderWithProviders(<Posts />, { store });
    await waitFor(() => expect(screen.getByRole("button", { name: /On Relays/ })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /On Relays/ }));
    expect(mockNavigate).toHaveBeenLastCalledWith("/article/essay");
    fireEvent.click(screen.getByRole("button", { name: "Ada" }));
    expect(mockNavigate).toHaveBeenLastCalledWith(`/profile/${"a".repeat(64)}`);
  });

  it("says when the server cannot be reached, and tries again", async () => {
    mockTrending.mockRejectedValueOnce(new Error("down"));
    renderWithProviders(<Posts />, { store });
    await waitFor(() => expect(screen.getByText("Posts unavailable")).toBeInTheDocument());
    mockTrending.mockResolvedValueOnce({ data: [trending(post("a"))] });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(shown()).toEqual(["a"]));
  });

  it("says when nothing matches", async () => {
    renderWithProviders(<Posts query="zzz" />, { store });
    await waitFor(() => expect(screen.getByText("No results")).toBeInTheDocument());
    // The kinds stay within reach.
    expect(screen.getByRole("button", { name: "Articles" })).toBeInTheDocument();
  });

  it("leaves out what comes without a signature, also when the store has it", async () => {
    // An older server looks through everything it has, whatever was asked for.
    const playlist = post("playlist", { kind: 30119 });
    store.dispatch(addEvent(playlist));
    mockSearch.mockResolvedValue({ data: [{ ...playlist, sig: undefined } as never, post("match")] });
    renderWithProviders(<Posts query="mix" />, { store });
    await waitFor(() => expect(shown()).toEqual(["match"]));
  });

  describe("a long list", () => {
    const many = (count = 30) => Array.from({ length: count }, (_, i) => trending(post(`p${i}`), i < 3));

    it("mounts the posts around the viewport only, and asks for the counts of those", async () => {
      mockTrending.mockResolvedValue({ data: many() });
      renderWithProviders(<Posts />, { store });
      await waitFor(() => expect(shown()[0]).toBe("p0"));
      expect(shown().length).toBeLessThan(25);
      expect(lines().slice(0, 6)).toEqual(["# Trending", "p0", "p1", "p2", "# Recent", "p3"]);
      expect(reported[reported.length - 1]).toEqual(shown());
    });

    it("asks for no counts of articles: their cards show none", async () => {
      const article = (id: string) => trending(post(id, { kind: 30023, tags: [["d", id], ["title", id]] }));
      mockTrending.mockResolvedValue({ data: [article("one"), article("two")] });
      renderWithProviders(<Posts />, { store });
      await screen.findByRole("button", { name: /one/ });
      expect(reported[reported.length - 1]).toEqual([]);
    });
  });

  describe("while a request runs", () => {
    const status = () => screen.getByRole("status").textContent;

    it("keeps the pressed kind in place, and says what happens", async () => {
      mockTrending.mockResolvedValueOnce({ data: [trending(post("a")), trending(post("b"))] });
      renderWithProviders(<Posts />, { store });
      const line = screen.getByRole("status");
      expect(status()).toBe("Notes: loading");
      await waitFor(() => expect(status()).toBe("Notes: 2 posts"));

      let answer!: (v: { data: ReturnType<typeof trending>[] }) => void;
      mockTrending.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      const media = screen.getByRole("button", { name: "Media" });
      media.focus();
      fireEvent.click(media);
      expect(status()).toBe("Media: loading");
      expect(media).toHaveFocus();
      await act(async () => answer({ data: [] }));
      expect(screen.getByText("No posts yet")).toBeInTheDocument();
      expect(status()).toBe("Media: no posts");
      expect(media).toHaveFocus();
      // Only a line that was there before is read out.
      expect(line).toBeInTheDocument();
    });

    it("says that nothing matched only about the word that was looked up", async () => {
      const { rerender } = renderWithProviders(<Posts query="zzz" />, { store });
      await screen.findByText("Nothing matched “zzz”.");

      let answer!: (v: { data: NostrEvent[] }) => void;
      mockSearch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      rerender(<Posts query="yyy" />);
      expect(screen.queryByText(/Nothing matched/)).not.toBeInTheDocument();
      expect(screen.getByTestId("row-skeleton")).toBeInTheDocument();
      await waitFor(() => expect(mockSearch).toHaveBeenCalledTimes(2));
      expect(screen.queryByText(/Nothing matched/)).not.toBeInTheDocument();
      await act(async () => answer({ data: [] }));
      expect(screen.getByText("Nothing matched “yyy”.")).toBeInTheDocument();
    });

    it("keeps the results until the next word has its own, and marks them", async () => {
      mockSearch.mockResolvedValueOnce({ data: [post("first")] });
      const { rerender } = renderWithProviders(<Posts query="ho" />, { store });
      await waitFor(() => expect(shown()).toEqual(["first"]));
      const busy = () => virtualListContent().closest("[aria-busy]")!.getAttribute("aria-busy");
      expect(busy()).toBe("false");

      mockSearch.mockResolvedValueOnce({ data: [post("second")] });
      rerender(<Posts query="hot" />);
      expect(shown()).toEqual(["first"]);
      expect(busy()).toBe("true");
      expect(status()).toBe("Notes: loading");
      await waitFor(() => expect(shown()).toEqual(["second"]));
      expect(busy()).toBe("false");

      // What trends is no result of a search, and the other way round.
      mockTrending.mockReturnValue(new Promise(() => {}));
      rerender(<Posts />);
      expect(shown()).toEqual([]);
    });

    it("shows that it tries again, and keeps the focus in the view", async () => {
      mockTrending.mockRejectedValueOnce(new Error("down"));
      renderWithProviders(<Posts />, { store });
      const again = await screen.findByRole("button", { name: "Try again" });
      expect(status()).toBe("Notes: unavailable");
      let fail!: (reason: Error) => void;
      mockTrending.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
      again.focus();
      fireEvent.click(again);
      expect(screen.queryByText("Posts unavailable")).not.toBeInTheDocument();
      expect(screen.getByTestId("row-skeleton")).toBeInTheDocument();
      expect(status()).toBe("Notes: loading");
      expect(screen.getByRole("region", { name: "Posts" })).toHaveFocus();
      await act(async () => fail(new Error("still down")));
      expect(screen.getByText("Posts unavailable")).toBeInTheDocument();
    });

    it("gives up on a server that never answers", async () => {
      const limit = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
      mockTrending.mockReturnValueOnce(new Promise(() => {}));
      renderWithProviders(<Posts />, { store });
      expect(timeout.mock.calls[0][0]).toBeLessThanOrEqual(20_000);
      // The connection is closed with it: trying again must not wait for the old one.
      expect(mockTrending.mock.calls[0][0].signal).toBe(limit.signal);
      expect(screen.getByTestId("row-skeleton")).toBeInTheDocument();
      await act(async () => limit.abort());
      expect(screen.getByText("Posts unavailable")).toBeInTheDocument();
      timeout.mockRestore();
    });
  });

  describe("back from a post", () => {
    const many = Array.from({ length: 30 }, (_, i) => trending(post(`p${i}`)));

    /** Reads on and leaves. Every row is at the same height here, so the last
     *  one that is mounted counts as the one being read. */
    async function readAndLeave() {
      mockTrending.mockResolvedValue({ data: many });
      const page = renderWithProviders(<Posts />, { store });
      await waitFor(() => expect(shown().length).toBeGreaterThan(5));
      const scroller = screen.getByRole("region", { name: "Posts" }).parentElement!;
      await act(async () => {
        scroller.scrollTop = 900;
        fireEvent.scroll(scroller);
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      const reading = shown().slice(-1)[0];
      page.unmount();
      return reading;
    }

    it("shows the same list at the same place, without asking again", async () => {
      const reading = await readAndLeave();
      expect(mockTrending).toHaveBeenCalledTimes(1);
      renderWithProviders(<Posts />, { store });
      expect(screen.getByRole("status")).toHaveTextContent("Notes: 30 posts");
      expect(mockTrending).toHaveBeenCalledTimes(1);
      // Nothing scrolls here, so the list is asked where it opens.
      const [{ initialAnchor }] = vi.mocked(VirtualFeed).mock.lastCall!;
      expect(initialAnchor?.key).toBe(reading);
      expect(shown()).not.toContain("p0");
    });

    it("keeps the kind", async () => {
      const page = renderWithProviders(<Posts />, { store });
      fireEvent.click(screen.getByRole("button", { name: "Articles" }));
      page.unmount();
      renderWithProviders(<Posts />, { store });
      expect(screen.getByRole("button", { name: "Articles" })).toHaveAttribute("aria-pressed", "true");
      expect(mockTrending).toHaveBeenLastCalledWith(asked({ type: "article" }));
    });

    it("asks again when half an hour has passed, or the events are gone", async () => {
      await readAndLeave();
      const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000);
      const page = renderWithProviders(<Posts />, { store });
      await waitFor(() => expect(shown()[0]).toBe("p0"));
      expect(mockTrending).toHaveBeenCalledTimes(2);
      later.mockRestore();
      page.unmount();

      // Another account was signed in for a while: the store was emptied.
      store = createTestStore();
      store.dispatch(addEvent(many[4].event));
      renderWithProviders(<Posts />, { store });
      expect(shown()).toEqual([]);
      await waitFor(() => expect(shown()[0]).toBe("p0"));
      expect(mockTrending).toHaveBeenCalledTimes(3);
    });

    it("another kind or another word opens at its top", async () => {
      await readAndLeave();
      renderWithProviders(<Posts />, { store });
      await waitFor(() => expect(shown()).not.toContain("p0"));
      mockTrending.mockResolvedValue({ data: many });
      fireEvent.click(screen.getByRole("button", { name: "Media" }));
      await waitFor(() => expect(shown()[0]).toBe("p0"));
    });
  });
});
