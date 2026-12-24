/**
 * Uploading and saving a project or a track, and moving a track: a list never
 * names a release to people who may not know of it, private releases can be
 * moved like any other, and no release replaces another one.
 */
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { makeAlbum, makeTrack } from "@/__tests__/fixtures/music";
import { login } from "@/store/slices/identitySlice";
import { addAlbum, addTrack, setHeldProjectKeys } from "@/store/slices/musicSlice";
import type { MusicAlbum, MusicTrack } from "@/types/music";
import type { UnsignedEvent } from "@/types/nostr";

const h = vi.hoisted(() => ({
  published: [] as unknown[],
  /** kind:d of every event that was to go out, refused ones too. */
  addresses: [] as string[],
  widened: [] as unknown[][],
  /** What was to stay on this device from now on, per save. */
  keptHere: [] as unknown[][],
  takeDownFails: false,
  refusedKind: null as number | null,
  keyMissing: false,
}));
vi.mock("@/store", async () => {
  const { createTestStore } = await import("@/__tests__/helpers/createTestStore");
  return { store: createTestStore() };
});
vi.mock("@/lib/nostr/publish", () => ({
  signAndPublish: async (unsigned: { kind: number; tags: string[][] }) => {
    h.addresses.push(`${unsigned.kind}:${unsigned.tags.find((t) => t[0] === "d")?.[1]}`);
    if (unsigned.kind === h.refusedKind) throw new Error("Signing was refused");
    h.published.push(unsigned);
    return unsigned;
  },
  signAndSaveLocally: vi.fn(),
}));
vi.mock("../releaseDeletion", () => ({ deleteWiderCopies: async (...args: unknown[]) => void h.widened.push(args) }));
vi.mock("../drafts", () => ({
  keepOnlyHere: async (versions: unknown[]) => {
    if (h.takeDownFails) throw new Error("Couldn't take down what is published.");
    h.keptHere.push(versions);
  },
}));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("music-metadata", () => ({ parseBlob: async () => ({ common: {}, format: {} }) }));
vi.mock("@/lib/api/music", () => ({
  uploadAudio: async () => ({ url: "https://x/a.mp3", sha256: "f".repeat(64), size: 3, mimeType: "audio/mpeg" }),
  uploadCoverArt: vi.fn(),
}));
vi.mock("@/lib/nostr/relayFetch", () => ({ fetchPage: async () => ({ events: [], complete: true }) }));
vi.mock("../sharedKey/projectKeys", () => ({
  createProjectKey: vi.fn(),
  getProjectSigner: async (pubkey: string) => (h.keyMissing ? null : { pubkey }),
}));

import { store } from "@/store";
import { CreateAlbumModal } from "../CreateAlbumModal";
import { EditTrackModal } from "../EditTrackModal";
import { MoveTrackModal } from "../MoveTrackModal";
import { UploadTrackModal } from "../UploadTrackModal";

const ME = "a".repeat(64);
const FRIEND = "b".repeat(64);
const variants = [{ url: "https://x/a.mp3", mimeType: "audio/mpeg", hash: "f".repeat(64) }];

const published = () => h.published as UnsignedEvent[];
const values = (event: UnsignedEvent | undefined, name: string) => event?.tags.filter((t) => t[0] === name).map((t) => t[1]);
const ofKind = (kind: number) => published().filter((e) => e.kind === kind);

function show(ui: React.ReactElement, items: { tracks: MusicTrack[]; albums: MusicAlbum[] }) {
  act(() => {
    store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
    for (const t of items.tracks) store.dispatch(addTrack(t));
    for (const a of items.albums) store.dispatch(addAlbum(a));
  });
  return renderWithProviders(ui, { store });
}

beforeEach(() => {
  h.published = [];
  h.addresses = [];
  h.widened = [];
  h.keptHere = [];
  h.takeDownFails = false;
  h.refusedKind = null;
  h.keyMissing = false;
  store.dispatch({ type: "store/RESET_ALL" });
});

describe("a project made public", () => {
  const open = makeTrack(ME, "open", { variants });
  const secret = makeTrack(ME, "secret", { variants, visibility: "private" });
  const album = makeAlbum(ME, "lp", {
    visibility: "private",
    trackRefs: [secret.addressableId, open.addressableId],
    members: [{ pubkey: FRIEND, role: "collaborator" }],
  });
  const edit = () => show(<CreateAlbumModal open onClose={() => {}} album={album} />, { tracks: [open, secret], albums: [album] });

  it("says which tracks it won't list, and doesn't", async () => {
    edit();
    expect(screen.queryByText(/won't list/)).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /^Public/ }));
    expect(screen.getByText(/1 track is for fewer people than this project/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(published()).toHaveLength(1));
    expect(values(published()[0], "a")).toEqual([open.addressableId]);
  });

  it("takes its tracks along when asked to", async () => {
    edit();
    fireEvent.click(screen.getByRole("radio", { name: /^Public/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Change 1 of its tracks/ }));
    expect(screen.queryByText(/won't list/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(ofKind(33123)).toHaveLength(1));
    expect(values(ofKind(31683)[0], "d")).toEqual(["secret"]);
    expect(values(ofKind(31683)[0], "visibility")).toEqual([]);
    expect(values(ofKind(33123)[0], "a")).toEqual([secret.addressableId, open.addressableId]);
  });
});

describe("a project made private", () => {
  it("opens the tracks it takes along to its members, and clears the public copies", async () => {
    const song = makeTrack(ME, "song", { variants });
    const album = makeAlbum(ME, "lp", { trackRefs: [song.addressableId], members: [{ pubkey: FRIEND, role: "collaborator" }] });
    show(<CreateAlbumModal open onClose={() => {}} album={album} />, { tracks: [song], albums: [album] });
    fireEvent.click(screen.getByRole("radio", { name: /^Private/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Change 1 of its tracks/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    await waitFor(() => expect(h.widened).toHaveLength(1));
    expect(ofKind(31683)[0].tags).toEqual(expect.arrayContaining([["visibility", "private"], ["p", FRIEND, "", "collaborator"]]));
    const [releases, audience] = h.widened[0] as [MusicTrack[], unknown];
    expect(releases.map((r) => r.addressableId)).toEqual([album.addressableId, song.addressableId]);
    expect(audience).toEqual({ visibility: "private", spaceIds: [] });
  });

  it("is no longer named by a track that stays public", async () => {
    const lp = `33123:${ME}:lp`;
    const song = makeTrack(ME, "song", { variants, albumRef: lp });
    const elsewhere = makeTrack(ME, "elsewhere", { variants, albumRef: `33123:${ME}:ep` });
    const theirs = makeTrack(FRIEND, "theirs", { variants, albumRef: lp });
    const album = makeAlbum(ME, "lp", { trackRefs: [song.addressableId] });
    show(<CreateAlbumModal open onClose={() => {}} album={album} />, { tracks: [song, elsewhere, theirs], albums: [album] });
    expect(screen.queryByText(/won't mention it/)).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /^Private/ }));
    expect(screen.getByText(/1 track stays for more people/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    await waitFor(() => expect(ofKind(33123)).toHaveLength(1));
    expect(ofKind(31683).map((e) => values(e, "d"))).toEqual([["song"]]);
    expect(values(ofKind(31683)[0], "a")).toEqual([]);
    expect(values(ofKind(33123)[0], "a")).toEqual([song.addressableId]);
  });
});

describe("a published release saved as Local", () => {
  const song = makeTrack(ME, "song", { variants, albumRef: `33123:${ME}:lp` });
  const album = makeAlbum(ME, "lp", { title: "LP", trackRefs: [song.addressableId] });
  const NOTE = "What is published will be deleted, with its plays and earlier versions.";
  const onClose = vi.fn();
  const editTrack = (track = song) =>
    show(<EditTrackModal track={track} onClose={onClose} />, { tracks: [track], albums: [album] });
  const editProject = () => show(<CreateAlbumModal open onClose={onClose} album={album} />, { tracks: [song], albums: [album] });
  const makeLocal = () => fireEvent.click(screen.getByRole("radio", { name: /^Local/ }));
  const save = () => fireEvent.click(screen.getByRole("button", { name: /^Save (Changes|Locally)$/ }));
  const saved = () => waitFor(() => expect(onClose).toHaveBeenCalled());
  const kept = () => h.keptHere.map((versions) => (versions as UnsignedEvent[]).map((e) => [e.kind, values(e, "visibility"), values(e, "a")]));
  beforeEach(() => onClose.mockClear());

  it("leaves the list of my published project first, and says that it is deleted", async () => {
    editTrack();
    expect(screen.queryByText(NOTE)).toBeNull();
    makeLocal();
    expect(screen.getByText(NOTE)).toBeInTheDocument();
    save();
    await saved();
    expect(published().map((e) => [e.kind, values(e, "a")])).toEqual([[33123, []]]);
    expect(kept()).toEqual([[[31683, ["local"], [album.addressableId]]]]);
  });

  it("is no longer named by a track that stays published", async () => {
    editProject();
    makeLocal();
    expect(screen.getByText(/1 track stays for more people/)).toBeInTheDocument();
    save();
    await saved();
    expect(published().map((e) => [e.kind, values(e, "a")])).toEqual([[31683, []]]);
    expect(kept()).toEqual([[[33123, ["local"], [song.addressableId]]]]);
  });

  it("takes its tracks along in the same step when asked to", async () => {
    editProject();
    makeLocal();
    fireEvent.click(screen.getByRole("checkbox", { name: /Change 1 of its tracks/ }));
    save();
    await saved();
    expect(published()).toEqual([]);
    expect(kept()).toEqual([
      [[31683, ["local"], [album.addressableId]], [33123, ["local"], [song.addressableId]]],
    ]);
  });

  it("stays as it was when that fails, and the form says so", async () => {
    h.takeDownFails = true;
    editTrack();
    makeLocal();
    save();
    expect(await screen.findByText("Couldn't take down what is published.")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("has nothing to delete when it was a draft already", () => {
    editTrack({ ...song, visibility: "local" });
    expect(screen.getByRole("radio", { name: /^Local/ })).toBeChecked();
    expect(screen.queryByText(NOTE)).toBeNull();
  });
});

describe("a track made private", () => {
  const song = makeTrack(ME, "song", { variants });
  const lists = (d: string, over: Partial<MusicAlbum> = {}) => makeAlbum(ME, d, { trackRefs: [song.addressableId, "31683:x:other"], ...over });
  const lp = lists("lp", { title: "LP" });

  const onClose = vi.fn();
  function edit() {
    const albums = [lp, lists("demos", { visibility: "private" }), { ...lists("theirs"), pubkey: FRIEND, addressableId: `33123:${FRIEND}:theirs` }];
    onClose.mockClear();
    show(<EditTrackModal track={song} onClose={onClose} />, { tracks: [song], albums });
  }
  const save = () => fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  const makePrivate = () => fireEvent.click(screen.getByRole("radio", { name: /^Private/ }));
  const box = () => screen.queryByRole("checkbox", { name: "Take it off “LP”, which is for more people" });

  it("leaves my public project's list first", async () => {
    edit();
    expect(box()).toBeNull();
    makePrivate();
    expect(box()).toBeChecked();
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(published().map((e) => [e.kind, values(e, "d")])).toEqual([[33123, ["lp"]], [31683, ["song"]]]);
    expect(values(published()[0], "a")).toEqual(["31683:x:other"]);
  });

  it("doesn't change when the project can't be saved", async () => {
    h.refusedKind = 33123;
    edit();
    makePrivate();
    save();
    expect(await screen.findByText("Signing was refused")).toBeInTheDocument();
    expect(published()).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("stays on the list when I say so", async () => {
    edit();
    makePrivate();
    fireEvent.click(box()!);
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(published().map((e) => e.kind)).toEqual([31683]);
  });
});

describe("the public profile of a shared project's key", () => {
  const KEY = "c".repeat(64);

  /** Save a shared project with `change` made in the form, and return what went out as its key's profile. */
  async function saved(visibility: "public" | "private", change: () => void) {
    const project = makeAlbum(KEY, "lp", { title: "Basement Tapes", visibility, owners: [ME], members: [{ pubkey: ME, role: "owner" }] });
    store.dispatch(setHeldProjectKeys({ [KEY]: project.addressableId }));
    const onClose = vi.fn();
    show(<CreateAlbumModal open onClose={onClose} album={project} />, { tracks: [], albums: [project] });
    change();
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(ofKind(33123)).toHaveLength(1);
    return ofKind(0);
  }

  it("is emptied when the project stops being public", async () => {
    const profiles = await saved("public", () => fireEvent.click(screen.getByRole("radio", { name: /^Private/ })));
    expect(profiles).toMatchObject([{ pubkey: KEY, tags: [], content: "{}" }]);
  });

  it("names the project when it becomes public", async () => {
    const profiles = await saved("private", () => fireEvent.click(screen.getByRole("radio", { name: /^Public/ })));
    expect(profiles.map((e) => JSON.parse(e.content))).toEqual([{ name: "Basement Tapes" }]);
  });

  it("isn't there while the project is private", async () => {
    const profiles = await saved("private", () =>
      fireEvent.change(screen.getByDisplayValue("Basement Tapes"), { target: { value: "Attic Tapes" } }));
    expect(profiles).toEqual([]);
  });
});

describe("moving a track", () => {
  const secret = makeTrack(ME, "secret", { variants, visibility: "private", albumRef: `33123:${ME}:from` });
  const from = makeAlbum(ME, "from", { visibility: "private", trackRefs: [secret.addressableId] });
  const to = makeAlbum(ME, "to", { visibility: "private", members: [{ pubkey: FRIEND, role: "editor" }] });
  const open = makeAlbum(ME, "open");
  const move = (target: MusicAlbum) => {
    show(<MoveTrackModal track={secret} onClose={() => {}} />, { tracks: [secret], albums: [from, to, open] });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: target.addressableId } });
  };

  it("works for private ones, and lets the project's members open the track", async () => {
    move(to);
    fireEvent.click(screen.getByRole("button", { name: "Move Track" }));
    await waitFor(() => expect(published()).toHaveLength(3));
    const [track, source, target] = published();
    expect(track.tags).toEqual(
      expect.arrayContaining([["visibility", "private"], ["a", to.addressableId], ["p", FRIEND, "", "editor"]]),
    );
    expect(values(source, "a")).toEqual([]);
    expect(values(target, "a")).toEqual([secret.addressableId]);
    for (const event of [source, target]) expect(values(event, "visibility")).toEqual(["private"]);
  });

  it("isn't offered into someone else's project", () => {
    const theirs = makeAlbum(FRIEND, "theirs", { featuredArtists: [ME] });
    show(<MoveTrackModal track={secret} onClose={() => {}} />, { tracks: [secret], albums: [from, theirs, to] });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["None (single)", "from", "to"]);
  });

  it("changes nothing without the key of a shared project", async () => {
    const key = "c".repeat(64);
    const shared = makeAlbum(key, "shared");
    const song = makeTrack(ME, "song", { variants });
    store.dispatch(setHeldProjectKeys({ [key]: shared.addressableId }));
    h.keyMissing = true;
    show(<MoveTrackModal track={song} onClose={() => {}} />, { tracks: [song], albums: [shared] });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: shared.addressableId } });
    fireEvent.click(screen.getByRole("button", { name: "Move Track" }));
    expect(await screen.findByText("This project's key isn't on this device.")).toBeInTheDocument();
    expect(published()).toEqual([]);
  });

  it("is refused into a project more people can see", () => {
    move(open);
    expect(screen.getByText(/for fewer people than that project/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Move Track" })).toBeDisabled();
  });
});

describe("a title that was used before", () => {
  const ENDING = /^intro-[0-9a-z]{6}$/;
  const intro = makeTrack(ME, "intro", { title: "Intro", variants });
  const pick = (...names: string[]) =>
    fireEvent.change(document.body.querySelector('input[type="file"][accept*=".mp3"]')!, {
      target: { files: names.map((name) => new File(["mp3"], name, { type: "audio/mpeg" })) },
    });

  it("gives an upload an address of its own, and the same one when it is sent again", async () => {
    const onClose = vi.fn();
    show(<UploadTrackModal open onClose={onClose} />, { tracks: [intro], albums: [] });
    const upload = () => fireEvent.click(screen.getByRole("button", { name: "Upload & Publish" }));
    pick("Intro.mp3");
    await screen.findByDisplayValue("Intro");
    h.refusedKind = 31683;
    upload();
    await screen.findByText("Signing was refused");
    h.refusedKind = null;
    upload();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const [first, second] = h.addresses.map((d) => d.split(":")[1]);
    expect(first).toMatch(ENDING);
    expect(second).toBe(first);
  });

  it("holds for two tracks of a new project, also when it is saved a second time", async () => {
    const onClose = vi.fn();
    show(<CreateAlbumModal open onClose={onClose} />, { tracks: [], albums: [] });
    pick("Intro.mp3", "intro.wav");
    await screen.findByDisplayValue("intro");
    fireEvent.change(screen.getByPlaceholderText("Project title"), { target: { value: "Intro" } });
    h.refusedKind = 33123;
    const save = () => fireEvent.click(screen.getByRole("button", { name: "Create Project" }));
    save();
    await screen.findByText("Signing was refused");
    const sent = ofKind(31683).map((e) => values(e, "d")![0]);
    act(() => sent.forEach((d) => void store.dispatch(addTrack(makeTrack(ME, d, { variants })))));

    h.published = [];
    h.refusedKind = null;
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect([...sent].sort()).toEqual(["intro", expect.stringMatching(ENDING)]);
    expect(ofKind(31683).map((e) => values(e, "d")![0]).sort()).toEqual([...sent].sort());
    expect(values(ofKind(33123)[0], "d")).toEqual(["intro"]);
    expect(new Set(values(ofKind(33123)[0], "a"))).toEqual(new Set(sent.map((d) => `31683:${ME}:${d}`)));
  });

  it.each([
    ["track", (onClose: () => void) => <EditTrackModal track={intro} onClose={onClose} />],
    ["project", (onClose: () => void) => <CreateAlbumModal open onClose={onClose} album={makeAlbum(ME, "intro", { title: "Intro" })} />],
  ])("changes nothing about where an edited %s is", async (_, form) => {
    const onClose = vi.fn();
    show(form(onClose), { tracks: [intro], albums: [makeAlbum(ME, "intro", { title: "Intro" })] });
    fireEvent.change(screen.getByDisplayValue("Intro"), { target: { value: "Outro" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(published().map((e) => [values(e, "d"), values(e, "title")])).toEqual([[["intro"], ["Outro"]]]);
  });
});
