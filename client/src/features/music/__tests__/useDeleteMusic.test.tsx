/**
 * Deleting a release: our server first, which finds the files through the
 * relay's copy, then the relays. A failure on the way sends nothing and says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import type { UnsignedEvent } from "@/types/nostr";
import type { MusicAlbum, MusicTrack } from "@/types/music";

const h = vi.hoisted(() => ({
  steps: [] as string[],
  sent: [] as { tags: string[][]; relays?: string[] }[],
  drafts: new Set<string>(),
  deleteMusic: vi.fn(),
  signWith: vi.fn(),
}));

vi.mock("@/lib/nostr/publish", () => {
  const publishSigned = async (event: { tags: string[][] }, relays?: string[]) => {
    h.steps.push("relays");
    h.sent.push({ tags: event.tags, relays });
    return event;
  };
  return {
    signWith: h.signWith,
    publishSigned,
    signAndPublish: async (unsigned: UnsignedEvent, relays?: string[], opts?: unknown) =>
      publishSigned(await h.signWith(unsigned, opts), relays),
    publishExisting: vi.fn(),
  };
});
vi.mock("@/lib/api/deleteMusic", () => ({ deleteMusic: h.deleteMusic }));
vi.mock("../ArtistZapButton", () => ({ useArtistZap: () => ({}) }));
vi.mock("@/features/profile/useProfileShowcase", () => ({
  useProfileShowcase: () => ({ isInShowcase: () => false }),
}));
vi.mock("@/lib/db/musicStore", async (original) => ({
  ...(await original<typeof import("@/lib/db/musicStore")>()),
  getLocalEventIds: async () => h.drafts,
  removeLocalEventId: async (id: string) => void h.drafts.delete(id),
  persistMusicLibraryFrom: async () => {},
}));

import { store } from "@/store";
import { addAlbum, addTrack, removeAlbum, removeTrack } from "@/store/slices/musicSlice";
import { login, logout } from "@/store/slices/identitySlice";
import { addSpace, removeSpace } from "@/store/slices/spacesSlice";
import { APP_RELAY } from "@/lib/nostr/constants";
import { relayManager } from "@/lib/nostr/relayManager";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { AlbumActionPanel } from "../AlbumActionPanel";
import { TrackActionPanel } from "../TrackActionPanel";
import { useDeleteMusic } from "../useDeleteMusic";

const connect = vi.spyOn(relayManager, "connect").mockReturnValue({} as never);
vi.spyOn(relayManager, "getWriteRelays").mockReturnValue(
  ["wss://public.example", APP_RELAY].map((url) => ({ url })) as never,
);

const ME = "a".repeat(64);
const sha = (n: number) => n.toString(16).padStart(64, "0");
const AUDIO = "https://media.example";

const base = (kind: number, slug: string) => ({
  addressableId: `${kind}:${ME}:${slug}`,
  eventId: `event-${slug}`,
  pubkey: ME,
  title: slug,
  artist: "Me",
  artistPubkeys: [],
  featuredArtists: [],
  collaborators: [],
  hashtags: [],
  createdAt: 1,
  spaceIds: [],
  visibility: "public" as const,
});
const track = (slug: string, over: Partial<MusicTrack> = {}): MusicTrack => ({
  ...base(31683, slug),
  variants: [],
  inCatalog: true,
  ...over,
});
const album = (slug: string, tracks: MusicTrack[], over: Partial<MusicAlbum> = {}): MusicAlbum => ({
  ...base(33123, slug),
  projectType: "album",
  trackRefs: tracks.map((t) => t.addressableId),
  trackCount: tracks.length,
  ...over,
});

function put(...releases: (MusicTrack | MusicAlbum)[]) {
  for (const r of releases) store.dispatch("trackRefs" in r ? addAlbum(r) : addTrack(r));
}
const isHere = (r: MusicTrack | MusicAlbum) => {
  const { tracks, albums } = store.getState().music;
  return r.addressableId in tracks || r.addressableId in albums;
};
const named = (sent: { tags: string[][] }) => sent.tags.filter((t) => t[0] === "a").map((t) => t[1].split(":")[2]);

function hook() {
  const { result } = renderHook(() => useDeleteMusic(), {
    wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
  });
  const run = async (call: (current: typeof result.current) => Promise<unknown>) => {
    let done: unknown;
    await act(async () => void (done = await call(result.current)));
    return done;
  };
  return { result, run };
}

beforeEach(() => {
  h.steps.length = h.sent.length = 0;
  h.drafts.clear();
  connect.mockClear();
  h.signWith.mockReset().mockImplementation(async (unsigned: UnsignedEvent) => {
    h.steps.push("sign");
    return { ...unsigned, id: "d".repeat(64), sig: "0" };
  });
  h.deleteMusic.mockReset().mockImplementation(async (type: string, _pubkey: string, slug: string) => {
    h.steps.push(`server ${type} ${slug}`);
    return false;
  });
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
});

afterEach(() => {
  const { tracks, albums } = store.getState().music;
  for (const id of Object.keys(tracks)) store.dispatch(removeTrack(id));
  for (const id of Object.keys(albums)) store.dispatch(removeAlbum(id));
  store.dispatch(removeSpace("space-1"));
  store.dispatch(logout());
});

describe("deleting a published release", () => {
  it("signs, deletes on our server, then tells the relays", async () => {
    const song = track("song");
    put(song);
    expect(await hook().run((d) => d.deleteTrack(song))).toBe(true);
    expect(h.steps).toEqual(["sign", "server track song", "relays"]);
    expect(h.sent[0].relays).toBeUndefined();
    expect(h.sent[0].tags).toEqual([["e", "event-song"], ["a", song.addressableId], ["k", "31683"]]);
    expect(isHere(song)).toBe(false);
  });

  it("changes nothing when the signer refuses", async () => {
    const song = track("song");
    put(song);
    h.signWith.mockRejectedValue(new Error("rejected"));
    const { result, run } = hook();
    expect(await run((d) => d.deleteTrack(song))).toBe(false);
    expect(h.steps).toEqual([]);
    expect(isHere(song)).toBe(true);
    expect(result.current.deleteError).toBe("Couldn't delete it. Try again in a moment.");
    expect(result.current.deleting).toBe(false);
  });

  it("sends nothing and keeps the release when our server fails, and a second try finishes", async () => {
    const [one, two] = [track("one"), track("two")];
    const project = album("project", [one, two]);
    put(one, two, project);
    h.deleteMusic.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("Delete failed: 500"));
    const { result, run } = hook();
    expect(await run((d) => d.deleteAlbum(project, true))).toBe(false);
    expect(h.sent).toEqual([]);
    expect([one, two, project].map(isHere)).toEqual([true, true, true]);
    expect(result.current.deleteError).toBe("Couldn't delete all of it. Try again in a moment to delete the rest.");

    expect(await run((d) => d.deleteAlbum(project, true))).toBe(true);
    expect(h.sent.map(named)).toEqual([["one", "two", "project"]]);
    expect([one, two, project].map(isHere)).toEqual([false, false, false]);
    expect(result.current.deleteError).toBeNull();
  });

  it("splits a long project so that no deletion names more than a relay takes, the project last", async () => {
    const songs = Array.from({ length: 60 }, (_, i) => track(`song-${i}`));
    const project = album("project", songs);
    put(...songs, project);
    await hook().run((d) => d.deleteAlbum(project, true));
    expect(h.sent.map((s) => named(s).length)).toEqual([50, 11]);
    for (const s of h.sent) expect(s.tags.filter((t) => t[0] !== "k").length).toBeLessThanOrEqual(100);
    expect(named(h.sent[1]).slice(-1)).toEqual(["project"]);
    expect(Object.keys(store.getState().music.tracks)).toEqual([]);
  });

  it("leaves the tracks alone when only the project goes", async () => {
    const song = track("song");
    const project = album("project", [song]);
    put(song, project);
    await hook().run((d) => d.deleteAlbum(project));
    expect(h.steps).toEqual(["sign", "server album project", "relays"]);
    expect([song, project].map(isHere)).toEqual([true, false]);
  });
});

describe("where the deletion of a gated release goes", () => {
  const secret = track("unreleased-title", { visibility: "private" });

  it("goes only to the relays that have it: its address gives the title away", async () => {
    store.dispatch(addSpace({ id: "space-1", hostRelay: "wss://host.example", name: "S" } as never));
    const members = track("members-only", { visibility: "space", spaceIds: ["space-1"] });
    put(secret, members);
    await hook().run((d) => d.deleteTrack(secret));
    await hook().run((d) => d.deleteTrack(members));
    expect(h.sent.map((s) => s.relays)).toEqual([[APP_RELAY], [APP_RELAY, "wss://host.example"]]);
    expect(connect.mock.calls.map(([url]) => url)).toEqual([APP_RELAY, APP_RELAY, "wss://host.example"]);
  });

  it("goes to the public relays too when an earlier version was public", async () => {
    put(secret);
    h.deleteMusic.mockResolvedValueOnce(true);
    await hook().run((d) => d.deleteTrack(secret));
    expect(h.sent.map((s) => [named(s), s.relays])).toEqual([
      [["unreleased-title"], [APP_RELAY, "wss://public.example"]],
    ]);
    expect(h.signWith).toHaveBeenCalledTimes(1);
  });

  it("names no other release to the public relays, also on a second try", async () => {
    const other = track("other", { visibility: "private" });
    const project = album("private-project", [secret, other], { visibility: "private" });
    put(secret, other, project);
    // The first answer says that one was public. After the failure the server
    // no longer knows.
    h.deleteMusic.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("Delete failed: 503"));
    const { run } = hook();
    expect(await run((d) => d.deleteAlbum(project, true))).toBe(false);
    expect(await run((d) => d.deleteAlbum(project, true))).toBe(true);
    expect(h.sent.map((s) => [named(s), s.relays])).toEqual([
      [["unreleased-title", "other", "private-project"], [APP_RELAY]],
      [["unreleased-title"], ["wss://public.example", APP_RELAY]],
    ]);
  });

  it("sends nothing when the signer refuses that second deletion", async () => {
    const other = track("other", { visibility: "private" });
    const project = album("private-project", [secret, other], { visibility: "private" });
    put(secret, other, project);
    h.deleteMusic.mockResolvedValueOnce(true);
    h.signWith
      .mockImplementationOnce(async (unsigned: UnsignedEvent) => ({ ...unsigned, id: "d".repeat(64), sig: "0" }))
      .mockRejectedValueOnce(new Error("refused"));
    expect(await hook().run((d) => d.deleteAlbum(project, true))).toBe(false);
    expect(h.sent).toEqual([]);
    expect([secret, other, project].map(isHere)).toEqual([true, true, true]);
  });

  it("is a separate one for the public tracks of a private project", async () => {
    const open = track("open");
    const hidden = track("hidden", { visibility: "private" });
    const project = album("mixed", [open, hidden], { visibility: "private" });
    put(open, hidden, project);
    await hook().run((d) => d.deleteAlbum(project, true));
    expect(h.sent.map((s) => [named(s), s.relays])).toEqual([
      [["open"], undefined],
      [["hidden", "mixed"], [APP_RELAY]],
    ]);
  });
});

describe("drafts and the files they use", () => {
  it("removes a draft here and tells nobody", async () => {
    const draft = track("draft");
    const project = album("draft-project", [draft]);
    put(draft, project);
    h.drafts.add(draft.eventId).add(project.eventId);
    expect(await hook().run((d) => d.deleteAlbum(project, true))).toBe(true);
    expect(h.steps).toEqual([]);
    expect([draft, project].map(isHere)).toEqual([false, false]);
    expect(h.drafts.size).toBe(0);
  });

  it("does not name a published project's drafts to anybody", async () => {
    const [song, draft] = [track("song"), track("draft")];
    const project = album("project", [song, draft]);
    put(song, draft, project);
    h.drafts.add(draft.eventId);
    await hook().run((d) => d.deleteAlbum(project, true));
    expect(h.steps).toEqual(["sign", "server track song", "server album project", "relays"]);
    expect(h.sent.map(named)).toEqual([["song", "project"]]);
    expect(isHere(draft)).toBe(false);
  });

  it("asks the server to keep the files that a release which stays still uses", async () => {
    const variant = (n: number, hash?: string) => ({ url: `${AUDIO}/${sha(n)}`, mimeType: "audio/mpeg", hash });
    const song = track("song", { variants: [variant(1, sha(1)), variant(2, sha(2))], imageUrl: `${AUDIO}/${sha(3)}.jpg` });
    // A duplicated track names the audio by its URL alone.
    const draft = track("song-copy", { variants: [variant(1)] });
    const hidden = album("hidden", [], { visibility: "private", imageUrl: `${AUDIO}/${sha(3)}` });
    put(song, draft, hidden);
    h.drafts.add(draft.eventId);
    await hook().run((d) => d.deleteTrack(song));
    expect(h.deleteMusic.mock.calls[0][4]).toEqual([sha(1), sha(3)]);

    // Nothing is kept for what goes at the same time.
    h.deleteMusic.mockClear();
    const [one, two] = [track("one", { variants: [variant(4)] }), track("two", { variants: [variant(4)] })];
    const project = album("project", [one, two]);
    put(one, two, project);
    await hook().run((d) => d.deleteAlbum(project, true));
    expect(h.deleteMusic.mock.calls.map((c) => c[4])).toEqual([[], [], []]);
  });
});

describe("the panels", () => {
  it.each([
    ["track", "Delete Track", "Confirm Delete"],
    ["project", "Delete Project", "Project Only"],
  ])("the %s's stays open with the reason when it fails, and closes when it worked", async (kind, ask, confirm) => {
    const release = kind === "track" ? track("song") : album("project", []);
    put(release);
    const onClose = vi.fn();
    const props = { open: true, onClose, onEdit: vi.fn() };
    renderWithProviders(
      "trackRefs" in release ? (
        <AlbumActionPanel album={release} {...props} />
      ) : (
        <TrackActionPanel track={release} isOwner isLocal={false} {...props} />
      ),
      { store },
    );
    h.deleteMusic.mockRejectedValueOnce(new Error("Delete failed: 500"));
    fireEvent.click(screen.getByRole("button", { name: ask }));
    fireEvent.click(screen.getByRole("button", { name: confirm }));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't delete it. Try again in a moment.");
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: confirm }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(isHere(release)).toBe(false);
  });
});
