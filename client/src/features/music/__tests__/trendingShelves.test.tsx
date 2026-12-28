/**
 * A list called "Trending" holds what people engaged with. The server fills a
 * short one up with the newest releases and says how many of the first ones
 * trend (`engaged`): the rest goes under "Recent".
 */
import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor, fireEvent } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";

vi.mock("@/lib/api/music", () => ({
  browseMusic: vi.fn(),
  browseAlbums: vi.fn(),
  getGenres: vi.fn().mockResolvedValue({ data: [] }),
  getPopularTags: vi.fn().mockResolvedValue({ data: [] }),
  resolveMusic: vi.fn().mockRejectedValue(new Error("Not found")),
}));
vi.mock("@/lib/api/discover", () => ({ discoverScenes: vi.fn().mockResolvedValue({ data: [] }) }));
vi.mock("@/lib/nostr/eventPipeline", () => ({ processIncomingEvent: vi.fn().mockResolvedValue(undefined) }));
const playQueue = vi.fn();
vi.mock("@/features/music/useAudioPlayer", () => ({
  useAudioPlayer: () => ({ playQueue, play: vi.fn(), player: { currentTrackId: null, isPlaying: false } }),
}));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: vi.fn() }) }));

import { browseAlbums, browseMusic } from "@/lib/api/music";
import { MusicHome } from "../views/MusicHome";
import { ExploreMusic } from "../views/ExploreMusic";

const mockTracks = vi.mocked(browseMusic);
const mockAlbums = vi.mocked(browseAlbums);
const NOW = Math.floor(Date.now() / 1000);
const PK = "a".repeat(64);

type Release = { id: string; kind: number; created_at: number; tags: string[][] };
const titles = new Set<string>();
function release(kind: 31683 | 33123, title: string, daysAgo: number, project?: string): Release {
  titles.add(title);
  const tags = [["d", title], ["title", title], ["artist", "Somebody"], ["imeta", "url https://x/a.mp3", "m audio/mpeg"]];
  if (project) tags.push(["a", `33123:${PK}:${project}`]);
  return { id: `${title}-id`, pubkey: PK, kind, created_at: Math.round(NOW - daysAgo * 86_400), content: "", sig: "s", tags } as Release;
}
const track = (title: string, daysAgo: number, project?: string) => release(31683, title, daysAgo, project);
const project = (title: string, daysAgo: number) => release(33123, title, daysAgo);
const newTracks = (n: number) => Array.from({ length: n }, (_, i) => track(`New song ${i}`, i));
const newProjects = (n: number) => Array.from({ length: n }, (_, i) => project(`New record ${i}`, i + 0.5));

const trackAnswer = (tracks: Release[], engaged?: number) =>
  ({ data: { tracks, total: tracks.length, ...(engaged === undefined ? {} : { engaged }) } });
const albumAnswer = (albums: Release[], engaged?: number) =>
  ({ data: { albums, total: albums.length, ...(engaged === undefined ? {} : { engaged }) } });

/** The titles of the releases in `root`, in the order shown. */
const shown = (root: ParentNode) =>
  [...root.querySelectorAll("p")].map((p) => p.textContent ?? "").filter((text) => titles.has(text));
const shelf = (heading: string) => shown(screen.getByRole("heading", { name: heading }).closest("section")!);
const heading = (name: string) => screen.queryByRole("heading", { name });
/** A cover without a picture has the title on it too: the one below is meant. */
const play = async (title: string) => fireEvent.click(await screen.findByText(title, { selector: "p.font-medium" }));

beforeEach(() => {
  resetRetainedStateForTests();
  titles.clear();
  localStorage.clear();
  playQueue.mockReset();
  mockTracks.mockReset();
  mockAlbums.mockReset();
  vi.spyOn(console, "debug").mockImplementation(() => {});
});

describe("Music home", () => {
  it("shows what people engaged with as trending, in the server's order, and the rest as recent", async () => {
    mockTracks.mockResolvedValue(trackAnswer([track("Loud", 9), track("Louder", 6), ...newTracks(10)], 2));
    mockAlbums.mockResolvedValue(albumAnswer([project("Loved", 20), ...newProjects(4)], 1));
    renderWithProviders(<MusicHome />);
    await waitFor(() => expect(shelf("Trending")).toEqual(["Loved", "Loud", "Louder"]));
    const recent = shelf("Recent");
    expect(recent).toHaveLength(14);
    expect(recent.slice(0, 4)).toEqual(["New song 0", "New record 0", "New song 1", "New record 1"]);
  });

  it("plays each shelf on its own", async () => {
    mockTracks.mockResolvedValue(trackAnswer([track("Loud", 9), track("Louder", 6), ...newTracks(3)], 2));
    mockAlbums.mockResolvedValue(albumAnswer([], 0));
    renderWithProviders(<MusicHome />);
    await play("New song 1");
    expect(playQueue).toHaveBeenCalledWith(["New song 0", "New song 1", "New song 2"].map((t) => `31683:${PK}:${t}`), 1);
  });

  it("does not call a day without a single like trending, and still shows the music", async () => {
    mockTracks.mockResolvedValue(trackAnswer(newTracks(3), 0));
    mockAlbums.mockResolvedValue(albumAnswer(newProjects(1), 0));
    renderWithProviders(<MusicHome />);
    await waitFor(() => expect(heading("Recent")).toBeInTheDocument());
    expect(heading("Trending")).not.toBeInTheDocument();
    // The invitation is a strip above the music here, not the whole page.
    expect(screen.getByRole("region", { name: "Get started with music" })).toBeInTheDocument();
  });

  it("takes all of an older server's list as trending", async () => {
    mockTracks.mockResolvedValue(trackAnswer([track("One", 2), track("Two", 1)]));
    mockAlbums.mockResolvedValue(albumAnswer([project("Three", 3)]));
    renderWithProviders(<MusicHome />);
    await waitFor(() => expect(shelf("Trending")).toEqual(["Three", "One", "Two"]));
    expect(heading("Recent")).not.toBeInTheDocument();
  });

  it("shows a release once, and asks again only for the list that failed", async () => {
    mockTracks.mockRejectedValueOnce(new Error("Failed to fetch"));
    mockAlbums.mockResolvedValue(albumAnswer([project("Loved", 20)], 1));
    const { store, unmount } = renderWithProviders(<MusicHome />);
    await waitFor(() => expect(shelf("Trending")).toEqual(["Loved"]));
    unmount();
    // A new song of the project that trends is on the page as that project.
    mockTracks.mockResolvedValue(trackAnswer([track("From Loved", 1, "Loved"), track("Alone", 2)], 0));
    renderWithProviders(<MusicHome />, { store });
    await waitFor(() => expect(shelf("Recent")).toEqual(["Alone"]));
    expect(shelf("Trending")).toEqual(["Loved"]);
    expect([mockTracks.mock.calls.length, mockAlbums.mock.calls.length]).toEqual([2, 1]);
  });
});

describe("Explore", () => {
  const open = async (sort: string) => {
    const view = renderWithProviders(<ExploreMusic />);
    fireEvent.click(await screen.findByRole("tab", { name: "Tracks" }));
    fireEvent.click(screen.getByRole("button", { name: sort }));
    return view;
  };

  it("puts the new tracks that fill up a trending list under recent", async () => {
    mockAlbums.mockResolvedValue(albumAnswer([]));
    mockTracks.mockImplementation(async ({ sort }) =>
      sort === "trending" ? trackAnswer([track("Loud", 9), ...newTracks(2)], 1) : trackAnswer(newTracks(2), 0));
    const { container } = await open("Trending");
    await waitFor(() => expect(shelf("Recent")).toEqual(["New song 0", "New song 1"]));
    expect(shown(container)).toEqual(["Loud", "New song 0", "New song 1"]);
    expect(screen.queryByTestId("sort-disclosure")).not.toBeInTheDocument();
    // One queue over the whole wall.
    await play("New song 0");
    expect(playQueue).toHaveBeenCalledWith(["Loud", "New song 0", "New song 1"].map((t) => `31683:${PK}:${t}`), 1);
  });

  it("says so when nothing trends", async () => {
    mockAlbums.mockResolvedValue(albumAnswer([]));
    mockTracks.mockResolvedValue(trackAnswer(newTracks(2), 0));
    await open("Trending");
    expect(await screen.findByTestId("sort-disclosure")).toHaveTextContent(/not enough signal for trending/i);
  });

  it("has no second heading in the other orders, where the count means nothing", async () => {
    mockAlbums.mockResolvedValue(albumAnswer([]));
    mockTracks.mockImplementation(async ({ sort }) =>
      sort === "plays" ? trackAnswer([track("Played", 9)], 0) : trackAnswer(newTracks(2), 0));
    const { container } = await open("Most played");
    await waitFor(() => expect(shown(container)).toEqual(["Played"]));
    expect(heading("Recent")).not.toBeInTheDocument();
  });
});
