/**
 * Saving a project and moving a track: a list never names a release to people
 * who may not know of it, and private releases can be moved like any other.
 */
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { makeAlbum, makeTrack } from "@/__tests__/fixtures/music";
import { login } from "@/store/slices/identitySlice";
import { addAlbum, addTrack } from "@/store/slices/musicSlice";
import type { MusicAlbum, MusicTrack } from "@/types/music";
import type { UnsignedEvent } from "@/types/nostr";

const h = vi.hoisted(() => ({ published: [] as unknown[], widened: [] as unknown[][] }));
vi.mock("@/store", async () => {
  const { createTestStore } = await import("@/__tests__/helpers/createTestStore");
  return { store: createTestStore() };
});
vi.mock("@/lib/nostr/publish", () => ({
  signAndPublish: async (unsigned: unknown) => (h.published.push(unsigned), unsigned),
  signAndSaveLocally: vi.fn(),
}));
vi.mock("../releaseDeletion", () => ({ deleteWiderCopies: async (...args: unknown[]) => void h.widened.push(args) }));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));

import { store } from "@/store";
import { CreateAlbumModal } from "../CreateAlbumModal";
import { MoveTrackModal } from "../MoveTrackModal";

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
  h.widened = [];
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

  it("is refused into a project more people can see", () => {
    move(open);
    expect(screen.getByText(/for fewer people than that project/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Move Track" })).toBeDisabled();
  });
});
