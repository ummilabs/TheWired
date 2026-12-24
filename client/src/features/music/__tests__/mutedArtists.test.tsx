/** Where music lists what other people released or asked for, a muted account is left out. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";

vi.mock("@/lib/api/music", () => ({
  getGenres: vi.fn(async () => ({ data: [] })),
  browseMusic: vi.fn(async () => ({ data: [] })),
  browseAlbums: vi.fn(async () => ({ data: [] })),
}));
vi.mock("@/lib/api/discover", () => ({ discoverScenes: vi.fn(async () => ({ data: [] })) }));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: () => {} }) }));
vi.mock("@/features/spaces/useFeedPagination", () => ({
  useFeedPagination: () => ({
    meta: { isRefreshing: false, isLoadingMore: false, hasMore: false, loadMoreError: null },
    refresh: () => {},
    loadMore: () => {},
  }),
}));

import { addEvent, indexSpaceFeed } from "@/store/slices/eventsSlice";
import { login, setMuteList } from "@/store/slices/identitySlice";
import { addTracks, listenRequestsLoaded } from "@/store/slices/musicSlice";
import { addSpace, setActiveChannel, setActiveSpace, setChannels } from "@/store/slices/spacesSlice";
import type { MusicProposal } from "@/types/music";
import type { Space, SpaceChannel } from "@/types/space";
import { SpaceMusicView } from "../SpaceMusicView";
import { parseTrackEvent } from "../trackParser";
import { useIncomingListenRequests } from "../useListenRequests";
import { MusicHome } from "../views/MusicHome";

const ME = "11".repeat(32);
const TROLL = "ab".repeat(32);
const FRIEND = "cd".repeat(32);
const SHELF = "s1:music";

function storeWithTroll() {
  const store = createTestStore();
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  store.dispatch(setMuteList({ mutes: [{ type: "pubkey", value: TROLL }], createdAt: 1 }));
  return store;
}

/** A space with one song by a friend and one by the muted account. */
function spaceWithSongs() {
  const store = storeWithTroll();
  store.dispatch(addSpace({ id: "s1", name: "Neon", mode: "read-write", memberPubkeys: [ME, FRIEND, TROLL], feedPubkeys: [] } as unknown as Space));
  store.dispatch(setChannels({ spaceId: "s1", channels: [{ id: "music", spaceId: "s1", type: "music", label: "#music" }] as unknown as SpaceChannel[] }));
  store.dispatch(setActiveSpace("s1"));
  store.dispatch(setActiveChannel(SHELF));
  const songs = [[FRIEND, "Slow Tide"], [TROLL, "Loud Noise"]].map(([pubkey, title], i) => ({
    id: String(i).repeat(64),
    pubkey,
    kind: 31683,
    created_at: 1_700_000_000 + i,
    content: "",
    sig: "",
    tags: [["d", `t${i}`], ["title", title], ["h", "s1"], ["visibility", "space"], ["imeta", "url https://media.example/a.mp3", "m audio/mpeg"]],
  }));
  store.dispatch(addTracks(songs.map(parseTrackEvent)));
  for (const song of songs) {
    store.dispatch(addEvent(song));
    store.dispatch(indexSpaceFeed({ contextId: SHELF, eventId: song.id }));
  }
  return store;
}

beforeEach(() => localStorage.clear());

describe("a muted account in music", () => {
  it("is not on a space's shelf", () => {
    renderWithProviders(<SpaceMusicView />, { store: spaceWithSongs() });
    expect(screen.getAllByText("Slow Tide").length).toBeGreaterThan(0);
    expect(screen.queryByText("Loud Noise")).toBeNull();
  });

  it("is not in the home's row of releases from the person's spaces", () => {
    renderWithProviders(<MusicHome />, { store: spaceWithSongs() });
    expect(screen.getByText("From your spaces")).toBeTruthy();
    expect(screen.getAllByText("Slow Tide").length).toBeGreaterThan(0);
    expect(screen.queryByText("Loud Noise")).toBeNull();
  });

  it("nor is a song with a muted word in its title, whoever released it", () => {
    const store = spaceWithSongs();
    store.dispatch(setMuteList({ mutes: [{ type: "word", value: "slow" }], createdAt: 2 }));
    const shelf = renderWithProviders(<SpaceMusicView />, { store });
    expect(screen.getAllByText("Loud Noise").length).toBeGreaterThan(0);
    expect(screen.queryByText("Slow Tide")).toBeNull();
    shelf.unmount();
    renderWithProviders(<MusicHome />, { store });
    expect(screen.getAllByText("Loud Noise").length).toBeGreaterThan(0);
    expect(screen.queryByText("Slow Tide")).toBeNull();
  });

  it("does not ask to listen", () => {
    const ask = (id: string, proposerPubkey: string) =>
      ({
        id,
        proposalId: id,
        targetAlbum: `31683:${ME}:mine`,
        proposerPubkey,
        ownerPubkey: ME,
        title: "listen request",
        changes: [{ type: "grant_access", role: "viewer" }],
        status: "open",
        createdAt: 1,
      }) as MusicProposal;
    const store = storeWithTroll();
    // Just fetched, so the hook asks for nothing.
    store.dispatch(listenRequestsLoaded({ rows: [ask("a", FRIEND), ask("b", TROLL)], fetchedAt: Math.floor(Date.now() / 1000) }));
    const { result } = renderHook(() => useIncomingListenRequests(), {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });
    expect(result.current.groups.map((g) => g.proposerPubkey)).toEqual([FRIEND]);
  });
});
