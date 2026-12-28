import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { screen, waitFor, fireEvent } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore, type TestStore } from "@/__tests__/helpers/createTestStore";
import { VirtualViewport } from "@/__tests__/helpers/virtualList";
import type { NostrEvent } from "@/types/nostr";

vi.mock("@/lib/api/feeds", () => ({ getTrending: vi.fn().mockResolvedValue({ data: [] }) }));
vi.mock("@/lib/api/search", () => ({ searchPosts: vi.fn() }));
vi.mock("@/lib/nostr/eventPipeline", () => ({ processIncomingEvent: vi.fn() }));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("@/features/profile/engagementCollector", () => ({ useEngagementRange: () => () => {} }));
vi.mock("../SpacesSegment", () => ({ SpacesSegment: ({ query }: { query: string }) => <p>spaces: {query}</p> }));
vi.mock("../MusicSegment", () => ({ MusicSegment: () => null }));
vi.mock("../PeopleSegment", () => ({ PeopleSegment: () => null }));

import { searchPosts } from "@/lib/api/search";
import { processIncomingEvent } from "@/lib/nostr/eventPipeline";
import { addEvent } from "@/store/slices/eventsSlice";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";
import { DiscoverPage } from "../DiscoverPage";
import { storeSegment } from "../discoverSegment";

const article: NostrEvent = {
  id: "essay", pubkey: "a".repeat(64), kind: 30023, created_at: 1_700_000_000,
  tags: [["d", "x"], ["title", "On Relays"]], content: "", sig: "s",
};

describe("DiscoverPage", () => {
  let store: TestStore;
  // Always by the path alone: that is all the app's Back button knows.
  const open = () => renderWithProviders(<VirtualViewport><DiscoverPage /></VirtualViewport>, { store, route: "/discover" });

  beforeEach(() => {
    localStorage.clear();
    resetRetainedStateForTests();
    store = createTestStore();
    vi.mocked(processIncomingEvent).mockImplementation(async (event) => {
      store.dispatch(addEvent(event as NostrEvent));
    });
    vi.mocked(searchPosts).mockReset().mockResolvedValue({ data: [article] });
  });
  afterEach(() => vi.restoreAllMocks());

  it("comes back from a result with the search, the kind and the results it had", async () => {
    const page = open();
    fireEvent.click(screen.getByRole("button", { name: "Posts" }));
    fireEvent.click(screen.getByRole("button", { name: "Articles" }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "relays" } });
    await screen.findByRole("button", { name: /On Relays/ });
    page.unmount();

    open();
    expect(screen.getByRole("searchbox")).toHaveValue("relays");
    expect(screen.getByRole("button", { name: "Articles" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /On Relays/ })).toBeInTheDocument();
    expect(searchPosts).toHaveBeenCalledTimes(1);

    // One search for all: it goes along to another scope.
    fireEvent.click(screen.getByRole("button", { name: "Spaces" }));
    expect(screen.getByText("spaces: relays")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByText("spaces:")).toBeInTheDocument();
  });

  it("opens another scope at its top, and leaves the place in Posts to Posts", async () => {
    storeSegment("posts");
    const scrollTo = vi.spyOn(Element.prototype, "scrollTo");
    const { container } = open();
    const scroller = container.querySelector(".overflow-y-auto")!;
    const toTop = () => scrollTo.mock.contexts.filter((element) => element === scroller).length;
    await waitFor(() => expect(screen.getByText("No posts yet")).toBeInTheDocument());
    expect(toTop()).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Spaces" }));
    expect(toTop()).toBe(1);
  });
});
