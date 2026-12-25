/**
 * Deleting a release: our server first, which finds the files through the
 * relay's copy, then the relays that have it. A failure on the way sends
 * nothing and says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import type { NostrEvent, NostrFilter, UnsignedEvent } from "@/types/nostr";
import type { MusicAlbum, MusicTrack } from "@/types/music";

const h = vi.hoisted(() => ({
  steps: [] as string[],
  sent: [] as { tags: string[][]; relays?: string[] }[],
  drafts: new Set<string>(),
  /** What each relay still holds, and what it was asked. */
  held: {} as Record<string, NostrEvent[]>,
  asked: [] as { url: string; filter: NostrFilter }[],
  /** Relays that are connected and never answer. */
  silent: new Set<string>(),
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
    forgetLocally: async (id: string) => void h.drafts.delete(id),
  };
});
vi.mock("@/lib/nostr/relayFetch", () => ({
  fetchPages: async (filter: NostrFilter, [url]: string[], opts: { onPage: (events: NostrEvent[]) => void }) => {
    h.asked.push({ url, filter });
    opts.onPage(h.held[url] ?? []);
    return !h.silent.has(url);
  },
}));
// What the relays hold has readable ids here, and no signatures. The check of
// those is in releaseDeletion.test.ts.
vi.mock("@/lib/nostr/validation", () => ({ isValidEventStructure: () => true }));
vi.mock("@/lib/nostr/verifyEvent", () => ({ verifyEventSync: () => true }));
vi.mock("@/lib/api/deleteMusic", () => ({ deleteMusic: h.deleteMusic }));
vi.mock("../ArtistZapButton", () => ({ useArtistZap: () => ({}) }));
vi.mock("@/features/profile/useProfileShowcase", () => ({
  useProfileShowcase: () => ({ isInShowcase: () => false }),
}));
vi.mock("@/lib/db/musicStore", async (original) => ({
  ...(await original<typeof import("@/lib/db/musicStore")>()),
  getLocalEventIds: async () => h.drafts,
  persistMusicLibraryFrom: async () => {},
}));

import { store } from "@/store";
import { addAlbum, addTrack, removeAlbum, removeTrack, setHeldProjectKeys } from "@/store/slices/musicSlice";
import { login, logout } from "@/store/slices/identitySlice";
import { addSpace, removeSpace } from "@/store/slices/spacesSlice";
import { getDB } from "@/lib/db/database";
import { getEvent, putEvents } from "@/lib/db/eventStore";
import { APP_RELAY } from "@/lib/nostr/constants";
import { relayManager } from "@/lib/nostr/relayManager";
import { writeRelays } from "@/__tests__/fixtures/relays";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { AlbumActionPanel } from "../AlbumActionPanel";
import { TrackActionPanel } from "../TrackActionPanel";
import { deleteReleases, useDeleteMusic } from "../useDeleteMusic";

const PUBLIC = "wss://public.example";
const HOST = "wss://host.example";
const connect = vi.spyOn(relayManager, "connect").mockReturnValue({} as never);
const relays = vi.spyOn(relayManager, "getAllConnections");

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
/** The releases a deletion names by address, and the events it names by id. */
const named = (sent: { tags: string[][] }) => sent.tags.filter((t) => t[0] === "a").map((t) => t[1].split(":")[2]);
const ids = (sent: { tags: string[][] }) => sent.tags.filter((t) => t[0] === "e").map((t) => t[1]);

/** A version of a release that only the storage of this computer has. */
const version = (slug: string, id: string, tags: string[][] = [], over: Partial<NostrEvent> = {}): NostrEvent => ({
  id, pubkey: ME, kind: 31683, created_at: 1, tags: [["d", slug], ...tags], content: "", sig: "0", ...over,
});
const audio = (n: number) => ["imeta", `url ${AUDIO}/${sha(n)}`, "m audio/mpeg"];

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
  h.steps.length = h.sent.length = h.asked.length = 0;
  h.held = {};
  h.silent.clear();
  relays.mockReturnValue(writeRelays({ [PUBLIC]: "connected", [APP_RELAY]: "connected" }));
  h.drafts.clear();
  connect.mockClear();
  h.signWith.mockReset().mockImplementation(async (unsigned: UnsignedEvent) => {
    h.steps.push("sign");
    return { ...unsigned, id: "d".repeat(64), sig: "0" };
  });
  h.deleteMusic.mockReset().mockImplementation(async (type: string, _pubkey: string, slug: string) => {
    h.steps.push(`server ${type} ${slug}`);
  });
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
});

afterEach(async () => {
  const { tracks, albums } = store.getState().music;
  for (const id of Object.keys(tracks)) store.dispatch(removeTrack(id));
  for (const id of Object.keys(albums)) store.dispatch(removeAlbum(id));
  store.dispatch(removeSpace("space-1"));
  store.dispatch(setHeldProjectKeys({}));
  store.dispatch(logout());
  await (await getDB()).clear("events");
});

describe("deleting a published release", () => {
  it("signs, deletes on our server, then tells the relays", async () => {
    const song = track("song");
    put(song);
    expect(await hook().run((d) => d.deleteTrack(song))).toBe(true);
    expect(h.steps).toEqual(["sign", "server track song", "relays"]);
    expect(h.sent[0].relays).toEqual([APP_RELAY, PUBLIC]);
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
    h.deleteMusic.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Delete failed: 500"));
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

describe("where a deletion goes", () => {
  const secret = track("unreleased-title", { visibility: "private" });
  const other = track("other", { visibility: "private" });
  const join = () => store.dispatch(addSpace({ id: "space-1", hostRelay: HOST, name: "S" } as never));
  /** What was asked of which relays: releases by address, events by id. */
  const requests = () => h.sent.map((s) => [named(s), ids(s), s.relays]);

  it("is only the relays that have the release, because its address gives the title away", async () => {
    join();
    const members = track("members-only", { visibility: "space", spaceIds: ["space-1"] });
    put(secret, members);
    await hook().run((d) => d.deleteTrack(secret));
    await hook().run((d) => d.deleteTrack(members));
    expect(requests()).toEqual([
      [["unreleased-title"], [secret.eventId], [APP_RELAY]],
      [["members-only"], [members.eventId], [APP_RELAY, HOST]],
    ]);
    expect(connect.mock.calls.map(([url]) => url)).toEqual([APP_RELAY, APP_RELAY, HOST]);
    // The other relays are asked for earlier versions, by author.
    expect(h.asked).toEqual([PUBLIC, HOST, PUBLIC].map((url) => ({
      url, filter: { kinds: [31683], authors: [ME], limit: 500 },
    })));
  });

  it("is a relay with an earlier public version too, with the one signature", async () => {
    h.held[PUBLIC] = [version("unreleased-title", "old"), version("something-else", "not-this")];
    put(secret);
    await hook().run((d) => d.deleteTrack(secret));
    expect(requests()).toEqual([[["unreleased-title"], [secret.eventId, "old"], [APP_RELAY, PUBLIC]]]);
  });

  it("is a relay with an earlier version for a space too, which is told no address", async () => {
    join();
    h.held[HOST] = [version("unreleased-title", "for-members", [["h", "space-1"]])];
    put(secret);
    await hook().run((d) => d.deleteTrack(secret));
    expect(requests()).toEqual([
      [["unreleased-title"], [secret.eventId], [APP_RELAY]],
      [[], ["for-members"], [HOST]],
    ]);
    expect(h.sent[1].tags).toContainEqual(["k", "31683"]);
    expect(connect).toHaveBeenCalledWith(HOST, "read+write");
  });

  it("names no other release to such a relay, also on a second try", async () => {
    const project = album("private-project", [secret, other], { visibility: "private" });
    put(secret, other, project);
    h.held[PUBLIC] = [version("unreleased-title", "old")];
    h.deleteMusic.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Delete failed: 503"));
    const { run } = hook();
    expect(await run((d) => d.deleteAlbum(project, true))).toBe(false);
    expect(await run((d) => d.deleteAlbum(project, true))).toBe(true);
    expect(requests()).toEqual([
      [["unreleased-title", "other", "private-project"], [secret, other, project].map((r) => r.eventId), [APP_RELAY]],
      [["unreleased-title"], ["old"], [PUBLIC]],
    ]);
  });

  it("is nowhere when the signer refuses the second deletion", async () => {
    join();
    h.held[HOST] = [version("unreleased-title", "for-members", [["h", "space-1"]])];
    put(secret);
    h.signWith
      .mockImplementationOnce(async (unsigned: UnsignedEvent) => ({ ...unsigned, id: "d".repeat(64), sig: "0" }))
      .mockRejectedValueOnce(new Error("refused"));
    expect(await hook().run((d) => d.deleteTrack(secret))).toBe(false);
    expect([h.steps, h.sent]).toEqual([[], []]);
    expect(isHere(secret)).toBe(true);
  });

  it("is the relay of a space that a public release was in before too", async () => {
    join();
    h.held[HOST] = [version("open", "for-members", [["h", "space-1"]])];
    const open = track("open");
    put(open);
    await hook().run((d) => d.deleteTrack(open));
    expect(requests()).toEqual([[["open"], [open.eventId, "for-members"], [APP_RELAY, PUBLIC, HOST]]]);
  });

  it("is a relay that is down too, which has the release when it is back", async () => {
    relays.mockReturnValue(writeRelays({ [PUBLIC]: "disconnected", [APP_RELAY]: "connected" }));
    const open = track("open");
    put(open);
    await hook().run((d) => d.deleteTrack(open));
    expect(requests()).toEqual([[["open"], [open.eventId], [APP_RELAY, PUBLIC]]]);
  });

  it.each([
    ["is down", "error", []],
    ["doesn't answer", "connected", [PUBLIC]],
  ] as const)("is a relay that %s if it was sent an earlier version", async (_, status, asked) => {
    relays.mockReturnValue(writeRelays({ [PUBLIC]: status, [APP_RELAY]: "connected" }));
    h.silent.add(PUBLIC);
    await putEvents([
      version("unreleased-title", "was-public"),
      version("unreleased-title", "now", [["visibility", "private"]], { created_at: 2 }),
      version("other", "always-private", [["visibility", "private"]]),
      version("something-else", "not-this"),
    ]);
    put(secret, other);
    await hook().run((d) => d.deleteTrack(secret));
    await hook().run((d) => d.deleteTrack(other));
    expect(requests()).toEqual([
      [["unreleased-title"], [secret.eventId, "was-public"], [APP_RELAY, PUBLIC]],
      [["other"], [other.eventId], [APP_RELAY]],
    ]);
    expect(h.asked.map((q) => q.url)).toEqual([...asked, ...asked]);
  });

  it("is no relay that I only read from, or that is another person's", async () => {
    const [READ, THEIRS] = ["wss://read.example", "wss://theirs.example"];
    const all = writeRelays({ [PUBLIC]: "connected", [READ]: "connected", [THEIRS]: "connected" });
    Object.assign(all.get(READ)!, { mode: "read" });
    relays.mockReturnValue(all);
    const peerOnly = vi.spyOn(relayManager, "isPeerOnly").mockImplementation((url) => url === THEIRS);
    const open = track("open");
    put(open, secret);
    await hook().run((d) => d.deleteTrack(open));
    await hook().run((d) => d.deleteTrack(secret));
    expect(h.sent.map((s) => s.relays)).toEqual([[APP_RELAY, PUBLIC], [APP_RELAY]]);
    expect(h.asked.map((q) => q.url)).toEqual([PUBLIC]);
    peerOnly.mockRestore();
  });

  it("gets no more in one deletion than a relay takes", async () => {
    h.held[PUBLIC] = Array.from({ length: 130 }, (_, i) => version("unreleased-title", `v${i}`));
    put(secret);
    await hook().run((d) => d.deleteTrack(secret));
    expect(h.sent.map((s) => [named(s).length, ids(s).length])).toEqual([[1, 99], [0, 32]]);
    expect(ids(h.sent[0]).slice(0, 2)).toEqual([secret.eventId, "v0"]);
  });

  it("is a separate one for the public tracks of a private project, which goes last", async () => {
    const open = track("open");
    const project = album("mixed", [other, open], { visibility: "private" });
    put(other, open, project);
    await hook().run((d) => d.deleteAlbum(project, true));
    expect(requests()).toEqual([
      [["open"], [open.eventId], [APP_RELAY, PUBLIC]],
      [["other", "mixed"], [other.eventId, project.eventId], [APP_RELAY]],
    ]);
  });

  it("takes every stored version of the release here with it", async () => {
    await putEvents([version("unreleased-title", "v1"), version("something-else", "not-this")]);
    put(secret);
    await hook().run((d) => d.deleteTrack(secret));
    expect([await getEvent("v1"), (await getEvent("not-this"))?.id]).toEqual([undefined, "not-this"]);
  });
});

describe("drafts and the files they use", () => {
  it("removes a draft here and tells nobody", async () => {
    const draft = track("draft", { visibility: "local" });
    const project = album("draft-project", [draft], { visibility: "local" });
    put(draft, project);
    h.drafts.add(draft.eventId).add(project.eventId);
    expect(await hook().run((d) => d.deleteAlbum(project, true))).toBe(true);
    expect(h.steps).toEqual([]);
    // Looking for a published version doesn't name it either.
    expect(h.asked).toEqual([APP_RELAY, PUBLIC].map((url) => ({
      url, filter: { kinds: [31683, 33123], authors: [ME], limit: 500 },
    })));
    expect([draft, project].map(isHere)).toEqual([false, false]);
    expect(h.drafts.size).toBe(0);
  });

  it("takes down what a draft was before, when a relay still has it", async () => {
    const [draft, other] = [track("draft", { visibility: "local" }), track("other", { visibility: "local" })];
    put(draft, other);
    h.drafts.add(draft.eventId).add(other.eventId);
    h.held[APP_RELAY] = h.held[PUBLIC] = [version("draft", "published")];
    await deleteReleases([draft, other]);
    expect(h.steps).toEqual(["sign", "server track draft", "relays"]);
    expect(h.sent.map((s) => [named(s), ids(s), s.relays])).toEqual([
      [["draft"], [draft.eventId, "published"], [APP_RELAY, PUBLIC]],
    ]);
    expect([draft, other].map(isHere)).toEqual([false, false]);
    expect(h.drafts.size).toBe(0);
  });

  it("tells a relay that is down of what it was sent, and of no draft", async () => {
    relays.mockReturnValue(writeRelays({ [PUBLIC]: "error", [APP_RELAY]: "error" }));
    const [draft, other] = [track("draft", { visibility: "local" }), track("other", { visibility: "local" })];
    put(draft, other);
    h.drafts.add(draft.eventId).add(other.eventId);
    await putEvents([
      version("draft", "published"),
      version("draft", draft.eventId, [["visibility", "local"]], { created_at: 2 }),
      // From before drafts had that tag
      version("other", other.eventId),
    ]);
    await deleteReleases([draft, other]);
    expect(h.sent.map((s) => [named(s), ids(s), s.relays])).toEqual([
      [["draft"], [draft.eventId, "published"], [APP_RELAY, PUBLIC]],
    ]);
  });

  it("does not name a published project's drafts to anybody", async () => {
    const [song, draft] = [track("song"), track("draft", { visibility: "local" })];
    const project = album("project", [song, draft]);
    put(song, draft, project);
    h.drafts.add(draft.eventId);
    await hook().run((d) => d.deleteAlbum(project, true));
    expect(h.steps).toEqual(["sign", "server track song", "server album project", "relays"]);
    expect(h.sent.map(named)).toEqual([["song", "project"]]);
    expect(isHere(draft)).toBe(false);
  });

  const lists = () => h.deleteMusic.mock.calls.map((call) => call[4]);
  const variant = (n: number, hash?: string) => ({ url: `${AUDIO}/${sha(n)}`, mimeType: "audio/mpeg", hash });

  it("names the files of a release, and those that a release which stays still uses", async () => {
    const song = track("song", { variants: [variant(1, sha(1)), variant(2, sha(2))], imageUrl: `${AUDIO}/${sha(3)}.jpg` });
    // A duplicated track names the audio by its URL alone.
    const draft = track("song-copy", { variants: [variant(1)] });
    const hidden = album("hidden", [], { visibility: "private", imageUrl: `${AUDIO}/${sha(3)}` });
    put(song, draft, hidden);
    h.drafts.add(draft.eventId);
    await hook().run((d) => d.deleteTrack(song));
    expect(lists()).toEqual([{ keep: [sha(1), sha(3)], files: [sha(2)] }]);

    // Nothing is kept for what goes at the same time.
    h.deleteMusic.mockClear();
    const [one, two] = [track("one", { variants: [variant(4)] }), track("two", { variants: [variant(4)] })];
    const project = album("project", [one, two]);
    put(one, two, project);
    await hook().run((d) => d.deleteAlbum(project, true));
    expect(lists().map((l) => l.keep)).toEqual([[], [], []]);
  });

  it("lets somebody else's release keep a picture that it shows, but not my audio", async () => {
    const song = track("song", { variants: [variant(1, sha(1))], imageUrl: `${AUDIO}/${sha(2)}` });
    const THEM = "c".repeat(64);
    put(song, { ...song, pubkey: THEM, addressableId: `31683:${THEM}:song`, eventId: "theirs" });
    await hook().run((d) => d.deleteTrack(song));
    expect(lists()).toEqual([{ keep: [sha(2)], files: [sha(1)] }]);
  });

  it("keeps the files of my releases that are not on the screen but in the storage", async () => {
    const song = track("song", { variants: [variant(1), variant(2), variant(3), variant(4)] });
    put(song);
    const SHARED = "b".repeat(64);
    store.dispatch(setHeldProjectKeys({ [SHARED]: `33123:${SHARED}:project` }));
    await putEvents([
      version("draft", "draft", [audio(1)]),
      version("shared-draft", "shared-draft", [audio(2)], { pubkey: SHARED }),
      // It used the third file before it was edited.
      version("edited", "edited-1", [audio(3)]),
      version("edited", "edited-2", [audio(9)], { created_at: 2 }),
      version("theirs", "theirs", [audio(4)], { pubkey: "c".repeat(64) }),
    ]);
    await hook().run((d) => d.deleteTrack(song));
    expect(lists()).toEqual([{ keep: [sha(1), sha(2)], files: [sha(3), sha(4)] }]);
  });

  it("keeps every file while one of my releases can't be read", async () => {
    const song = track("song", { variants: [variant(1)] });
    put(song);
    // The shape of an encrypted text, which nobody here can decrypt.
    const locked = btoa(`\x02${"x".repeat(98)}`);
    await putEvents([version("locked", "locked", [["visibility", "private"]], { content: locked })]);
    await hook().run((d) => d.deleteTrack(song));
    expect(lists()).toEqual([{ keep: "all", files: [] }]);

    // What goes itself does not count.
    h.deleteMusic.mockClear();
    put(song);
    const going = track("locked", { visibility: "private", variants: [variant(5)] });
    put(going);
    await hook().run((d) => d.deleteTrack(going));
    expect(lists()).toEqual([{ keep: [], files: [sha(5)] }]);
  });

  it("names the files of earlier versions too, the newest first and no more than the server takes", async () => {
    const song = track("song", { eventId: "now", variants: [variant(1)] });
    put(song);
    await putEvents([
      version("song", "now", [audio(1)], { created_at: 50 }),
      ...Array.from({ length: 30 }, (_, i) => version("song", `v${i}`, [audio(100 + i)], { created_at: i })),
    ]);
    await hook().run((d) => d.deleteTrack(song));
    expect(lists()[0].files).toEqual([sha(1), ...Array.from({ length: 19 }, (_, i) => sha(129 - i))]);
  });

  it("keeps every file when a list of those in use would be too long for the server", async () => {
    const song = track("song", { variants: [variant(1)] });
    put(song, track("best-of", { variants: Array.from({ length: 21 }, (_, i) => variant(100 + i)) }));
    const before = Array.from({ length: 21 }, (_, i) => version("song", `v${i}`, [audio(100 + i)]));
    await putEvents(before.slice(1));
    await hook().run((d) => d.deleteTrack(song));
    expect(lists()[0]).toEqual({ keep: expect.arrayContaining([sha(101), sha(120)]), files: [sha(1)] });

    h.deleteMusic.mockClear();
    put(song);
    await putEvents(before);
    await hook().run((d) => d.deleteTrack(song));
    expect(lists()[0]).toEqual({ keep: "all", files: [sha(1)] });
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
