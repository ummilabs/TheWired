import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor, act, fireEvent, within } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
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

import { getTrending } from "@/lib/api/feeds";
import { searchPosts } from "@/lib/api/search";
import { processIncomingEvent } from "@/lib/nostr/eventPipeline";
import { addEvent } from "@/store/slices/eventsSlice";
import { setMuteList } from "@/store/slices/identitySlice";
import { PostsSegment } from "../PostsSegment";

const mockTrending = vi.mocked(getTrending);
const mockSearch = vi.mocked(searchPosts);
const mockProcess = vi.mocked(processIncomingEvent);

function post(id: string, over: Partial<NostrEvent> = {}): NostrEvent {
  return { id, pubkey: "a".repeat(64), kind: 1, created_at: 1_700_000_000, tags: [], content: `text of ${id}`, sig: "s", ...over };
}
const trending = (event: NostrEvent, engaged = true) => ({ event, engaged });
const shown = () => screen.queryAllByTestId("post").map((el) => el.textContent);
const section = (heading: string) => screen.getByRole("heading", { name: heading, level: 2 }).closest("section")!;
const postsIn = (heading: string) => within(section(heading)).getAllByTestId("post").map((el) => el.textContent);

describe("PostsSegment", () => {
  let store: TestStore;

  beforeEach(() => {
    store = createTestStore();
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
    renderWithProviders(<PostsSegment query="" />, { store });
    await waitFor(() => expect(shown()).toHaveLength(3));
    expect(mockTrending).toHaveBeenCalledWith({ type: "note", limit: 30 });
    expect(postsIn("Trending")).toEqual(["b", "a"]);
    expect(postsIn("Recent")).toEqual(["new"]);
    expect(screen.queryByTestId("sort-disclosure")).not.toBeInTheDocument();
  });

  it("never calls new posts trending: without engagement the list reads Recent and says why", async () => {
    mockTrending.mockResolvedValue({ data: [trending(post("new"), false)] });
    renderWithProviders(<PostsSegment query="" />, { store });
    await waitFor(() => expect(shown()).toEqual(["new"]));
    expect(screen.queryByRole("heading", { name: "Trending" })).not.toBeInTheDocument();
    expect(screen.getByTestId("sort-disclosure")).toHaveTextContent("Recent — not enough signal for trending yet");
  });

  it("shows only events the pipeline let through", async () => {
    mockProcess.mockImplementation(async (event) => {
      if ((event as NostrEvent).id !== "bad-signature") store.dispatch(addEvent(event as NostrEvent));
    });
    mockTrending.mockResolvedValue({ data: [trending(post("bad-signature")), trending(post("good"))] });
    renderWithProviders(<PostsSegment query="" />, { store });
    await waitFor(() => expect(shown()).toEqual(["good"]));
  });

  it("skips entries without an event, as an older server sends them", async () => {
    mockTrending.mockResolvedValue({ data: [{ eventId: "x", score: 1 } as never, trending(post("a"))] });
    renderWithProviders(<PostsSegment query="" />, { store });
    await waitFor(() => expect(shown()).toEqual(["a"]));
  });

  it("leaves out muted accounts and words, at once when one is added", async () => {
    mockTrending.mockResolvedValue({
      data: [trending(post("a")), trending(post("b", { pubkey: "b".repeat(64) })), trending(post("c", { content: "Buy CRYPTO now" }))],
    });
    renderWithProviders(<PostsSegment query="" />, { store });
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
    renderWithProviders(<PostsSegment query="" />, { store });
    await waitFor(() => expect(shown()).toEqual(["note"]));

    let answer!: (v: { data: ReturnType<typeof trending>[] }) => void;
    mockTrending.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(screen.getByRole("button", { name: "Media" }));
    expect(shown()).toEqual([]);
    expect(screen.getByTestId("row-skeleton")).toBeInTheDocument();
    expect(mockTrending).toHaveBeenLastCalledWith({ type: "media", limit: 30 });
    await act(async () => answer({ data: [trending(post("video", { kind: 21, tags: [["title", "Sunset"]] }))] }));
    await waitFor(() => expect(shown()).toEqual(["video"]));
  });

  it("search: only the newest request paints, under Results", async () => {
    let first!: (v: { data: NostrEvent[] }) => void;
    mockSearch
      .mockReturnValueOnce(new Promise((resolve) => (first = resolve)))
      .mockResolvedValueOnce({ data: [post("match")] });
    const { rerender } = renderWithProviders(<PostsSegment query="ho" />, { store });
    await waitFor(() => expect(mockSearch).toHaveBeenCalledTimes(1));
    rerender(<PostsSegment query=" hot " />);
    await waitFor(() => expect(shown()).toEqual(["match"]));
    expect(mockSearch).toHaveBeenLastCalledWith("hot", { type: "note", limit: 30 });
    expect(mockTrending).not.toHaveBeenCalled();
    expect(postsIn("Results")).toEqual(["match"]);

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
    renderWithProviders(<PostsSegment query="" />, { store });
    await waitFor(() => expect(shown()).toHaveLength(2));
    expect(screen.getByRole("heading", { name: "Sunset" })).toBeInTheDocument();
    expect(screen.queryByText("Spoiler")).not.toBeInTheDocument();
  });

  it("names an article's author and opens the article", async () => {
    mockTrending.mockResolvedValue({
      data: [trending(post("essay", { kind: 30023, tags: [["d", "x"], ["title", "On Relays"]] }))],
    });
    renderWithProviders(<PostsSegment query="" />, { store });
    await waitFor(() => expect(screen.getByRole("button", { name: /On Relays/ })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /On Relays/ }));
    expect(mockNavigate).toHaveBeenLastCalledWith("/article/essay");
    fireEvent.click(screen.getByRole("button", { name: "Ada" }));
    expect(mockNavigate).toHaveBeenLastCalledWith(`/profile/${"a".repeat(64)}`);
  });

  it("says when the server cannot be reached, and tries again", async () => {
    mockTrending.mockRejectedValueOnce(new Error("down"));
    renderWithProviders(<PostsSegment query="" />, { store });
    await waitFor(() => expect(screen.getByText("Posts unavailable")).toBeInTheDocument());
    mockTrending.mockResolvedValueOnce({ data: [trending(post("a"))] });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(shown()).toEqual(["a"]));
  });

  it("says when nothing matches", async () => {
    renderWithProviders(<PostsSegment query="zzz" />, { store });
    await waitFor(() => expect(screen.getByText("No results")).toBeInTheDocument());
    // The kinds stay within reach.
    expect(screen.getByRole("button", { name: "Articles" })).toBeInTheDocument();
  });
});
