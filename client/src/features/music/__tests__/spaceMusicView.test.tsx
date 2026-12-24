/**
 * A space's music channel shows, counts and offers only what is the space's:
 * no row that has nothing to show, no track of a project that isn't for the
 * space, and no upload for someone whose release the space wouldn't take.
 */
import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore, type TestStore } from "@/__tests__/helpers/createTestStore";
import { makeAlbum, makeTrack } from "@/__tests__/fixtures/music";
import { login } from "@/store/slices/identitySlice";
import { addAlbum, addTrack } from "@/store/slices/musicSlice";
import { indexChatMessage, indexSpaceFeed, addEvents } from "@/store/slices/eventsSlice";
import { setActiveChannel, setActiveSpace, setChannels, setSpaces } from "@/store/slices/spacesSlice";
import type { MusicAlbum, MusicTrack } from "@/types/music";
import type { NostrEvent } from "@/types/nostr";
import type { Space } from "@/types/space";

vi.mock("@/lib/nostr/groupSubscriptions", () => ({
  refreshSpaceFeed: vi.fn(),
  loadMoreSpaceFeed: vi.fn(),
  refreshFriendsFeed: vi.fn(),
  loadMoreFriendsFeed: vi.fn(),
}));
vi.mock("@/lib/nostr/subscriptionManager", () => ({
  subscriptionManager: { subscribe: vi.fn(), subscribeOnce: vi.fn(async () => ({ reason: "all-eose" })), close: vi.fn() },
}));
vi.mock("../ArtistZapButton", () => ({ useArtistZap: () => ({ onZap: () => {}, label: "Zap", picker: null }) }));
vi.mock("../useAudioPlayer", () => ({
  useAudioPlayer: () => ({ currentTrack: null, player: {}, playQueue: vi.fn(), togglePlay: vi.fn() }),
}));

import { relayManager } from "@/lib/nostr/relayManager";
import { SpaceMusicView } from "../SpaceMusicView";
import { VisibilityPicker } from "../VisibilityPicker";

vi.spyOn(relayManager, "subscribe").mockReturnValue("sub");

const ME = "a".repeat(64);
const MEMBER = "b".repeat(64);
const SPACE = "neon";
const CHANNEL = `${SPACE}:shelf`;

const space = (over: Partial<Space> = {}): Space => ({
  id: SPACE,
  hostRelay: "wss://host.example",
  name: "Neon",
  isPrivate: false,
  adminPubkeys: [],
  memberPubkeys: [ME, MEMBER],
  feedPubkeys: [],
  mode: "read-write",
  creatorPubkey: MEMBER,
  createdAt: 0,
  ...over,
});

let store: TestStore;
let n = 0;

function put(tags: string[][], kind: number): string {
  const id = (++n).toString(16).padStart(64, "0");
  const event: NostrEvent = { id, kind, pubkey: MEMBER, created_at: 1000 + n, tags, content: "", sig: "" };
  store.dispatch(addEvents([event]));
  return id;
}
/** A member's release that the placement rules put on this shelf. */
function placed(release: MusicTrack | MusicAlbum) {
  const [kind, , d] = release.addressableId.split(":");
  store.dispatch(kind === "33123" ? addAlbum(release as MusicAlbum) : addTrack(release as MusicTrack));
  store.dispatch(indexSpaceFeed({ contextId: CHANNEL, eventId: put([["d", d]], Number(kind)) }));
}
function open(over: Partial<Space> = {}) {
  store.dispatch(setSpaces([space(over)]));
  store.dispatch(setChannels({ spaceId: SPACE, channels: [{ id: "shelf", spaceId: SPACE, type: "music", label: "music" } as never] }));
  store.dispatch(setActiveSpace(SPACE));
  store.dispatch(setActiveChannel(CHANNEL));
  return renderWithProviders(<SpaceMusicView />, { store });
}
const tab = (name: RegExp) => screen.getByRole("button", { name }).textContent;

beforeEach(() => {
  store = createTestStore();
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
});

describe("a space's shelf", () => {
  const forSpace: Pick<MusicTrack, "visibility" | "spaceIds"> = { visibility: "space", spaceIds: [SPACE] };

  it("counts the releases it shows, not a posted one this account can't see", () => {
    placed(makeTrack(MEMBER, "one", { ...forSpace, title: "One" }));
    const hidden = put([["h", SPACE], ["a", `31683:${MEMBER}:hidden`], ["k", "31683"]], 9);
    store.dispatch(indexChatMessage({ groupId: CHANNEL, eventId: hidden }));
    open();
    expect(tab(/^All/)).toBe("All (1)");
    expect(tab(/^Tracks/)).toBe("Tracks (1)");
  });

  it("is empty when that posted release is all there is", () => {
    const hidden = put([["h", SPACE], ["a", `31683:${MEMBER}:hidden`], ["k", "31683"]], 9);
    store.dispatch(indexChatMessage({ groupId: CHANNEL, eventId: hidden }));
    open();
    expect(screen.getByText("No music yet from space members")).toBeTruthy();
  });

  it("opens a project on the tracks that are for this space, and counts those", () => {
    const tracks = [
      makeTrack(MEMBER, "ours", { ...forSpace, title: "Ours" }),
      makeTrack(MEMBER, "open", { title: "Open" }),
      makeTrack(MEMBER, "draft", { visibility: "private", title: "Draft" }),
      makeTrack(MEMBER, "theirs", { visibility: "space", spaceIds: ["other"], title: "Theirs" }),
    ];
    for (const track of tracks) store.dispatch(addTrack(track));
    placed(
      makeAlbum(MEMBER, "lp", {
        ...forSpace,
        title: "The LP",
        trackRefs: tracks.map((t) => t.addressableId),
        trackCount: tracks.length,
      }),
    );
    open();
    fireEvent.click(screen.getAllByText("The LP")[0]);
    const listed = (title: string) => screen.queryAllByText(title).length > 0;
    expect(["Ours", "Open", "Draft", "Theirs"].filter(listed)).toEqual(["Ours", "Open"]);
    expect(screen.getByText(/· 2 tracks/)).toBeTruthy();
  });

  it.each([
    ["a member", {}, true],
    ["someone who isn't on the member list", { memberPubkeys: [MEMBER] }, false],
    ["someone the list hasn't loaded for", { memberPubkeys: [] }, true],
    ["a member of a feed-mode space", { mode: "read", feedPubkeys: [MEMBER] }, false],
    ["a source of a feed-mode space", { mode: "read", feedPubkeys: [ME] }, true],
  ] as const)("Upload for %s", (_who, over, offered) => {
    open(over as Partial<Space>);
    expect(!!screen.queryByRole("button", { name: /Upload/ })).toBe(offered);
  });
});

describe("choosing the space a release is for", () => {
  const names = () => screen.getAllByRole("option").map((o) => o.textContent);
  const pick = (spaceId: string) =>
    renderWithProviders(
      <VisibilityPicker value="space" onChange={() => {}} spaceId={spaceId} onSpaceIdChange={() => {}} />,
      { store },
    );

  beforeEach(() => {
    store.dispatch(
      setSpaces([
        space(),
        space({ id: "feed", name: "Feed only", mode: "read", feedPubkeys: [MEMBER] }),
        space({ id: "left", name: "Not mine", memberPubkeys: [MEMBER] }),
        space({ id: `e2e1-${"0".repeat(32)}`, name: "Sealed" }),
      ]),
    );
  });

  it("offers the spaces that would take it", () => {
    pick(SPACE);
    expect(names()).toEqual(["Select a space", "Neon"]);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps the space a release is already in, and says that its relay may refuse", () => {
    pick("left");
    expect(names()).toEqual(["Select a space", "Not mine", "Neon"]);
    expect(screen.getByRole("status").textContent).toMatch(/may refuse/);
  });

  it("names a space this device doesn't know as one", () => {
    pick("gone");
    expect(names()).toContain("A space you haven't joined");
  });
});
