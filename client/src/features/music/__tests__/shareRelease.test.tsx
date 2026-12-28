/**
 * Sharing a release into a space from its action panel, and the panel's two
 * policy toggles: a members-only release is posted where its members are and
 * copied nowhere, and a change is signed by the key the release belongs to.
 */
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeAlbum, makeTrack } from "@/__tests__/fixtures/music";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import type { MusicTrack } from "@/types/music";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import type { Space, SpaceChannel, SpaceChannelType } from "@/types/space";

const h = vi.hoisted(() => ({
  signed: [] as { event: UnsignedEvent; to?: string[]; signer?: unknown }[],
  copied: [] as { event: NostrEvent; to?: string[] }[],
  fail: null as Error | null,
  /** Why the space's relay refuses a post. */
  refused: null as Error | null,
  projectSigner: null as unknown,
}));
vi.mock("@/lib/nostr/publish", () => ({
  signAndPublish: async (event: UnsignedEvent, to?: string[], opts?: { signer?: unknown }) => {
    if (h.fail) throw h.fail;
    h.signed.push({ event, to, signer: opts?.signer });
    return { ...event, id: "signed", sig: "s" };
  },
  publishExisting: async (event: NostrEvent, to?: string[]) => void h.copied.push({ event, to }),
}));
vi.mock("@/lib/nostr/spaceVerdicts", () => ({
  confirmSpacePost: async (id: string) => {
    if (id === "signed" && h.refused) throw h.refused;
  },
}));
vi.mock("../sharedKey/projectKeys", async (original) => ({
  ...(await original<typeof import("../sharedKey/projectKeys")>()),
  getProjectSigner: async () => h.projectSigner,
}));
vi.mock("../ArtistZapButton", () => ({ useArtistZap: () => ({ onZap: () => {}, label: "Zap", picker: null }) }));

import { store, resetAll } from "@/store";
import { addEvent } from "@/store/slices/eventsSlice";
import { login } from "@/store/slices/identitySlice";
import { setHeldProjectKeys } from "@/store/slices/musicSlice";
import { setChannels, setSpaces } from "@/store/slices/spacesSlice";
import { relayManager } from "@/lib/nostr/relayManager";
import { AlbumActionPanel } from "../AlbumActionPanel";
import { shareChannelTypes, shareReleaseToSpace } from "../shareRelease";
import { TrackActionPanel } from "../TrackActionPanel";

const ME = "a".repeat(64);
const ARTIST = "b".repeat(64);
const PROJECT = "c".repeat(64);
const HOST = "wss://host.example";

const space = (id: string, name: string): Space => ({
  id, name, hostRelay: HOST, isPrivate: true, adminPubkeys: [], memberPubkeys: [ME, ARTIST],
  feedPubkeys: [], mode: "read-write", creatorPubkey: ARTIST, createdAt: 1,
});
const channel = (type: SpaceChannelType, spaceId = "studio") =>
  ({ id: `${spaceId}-${type}`, spaceId, type, label: `The ${type}` }) as SpaceChannel;
const studio = space("studio", "Studio");
const lounge = space("lounge", "Lounge");
const sealed = space(`e2e1-${"0".repeat(32)}`, "Sealed");

const open = makeTrack(ARTIST, "open");
const members = makeTrack(ARTIST, "members", { visibility: "space", spaceIds: ["studio"] });
const secret = makeTrack(ARTIST, "secret", { visibility: "private" });
const eventOf = (track: MusicTrack, tags: string[][] = []): NostrEvent => ({
  id: track.eventId, pubkey: track.pubkey, kind: 31683, created_at: 100, content: "sealed content", sig: "s",
  tags: [["d", track.addressableId.split(":")[2]], ["title", track.title], ...tags],
});

beforeEach(() => {
  h.signed = [];
  h.copied = [];
  h.fail = null;
  h.refused = null;
  h.projectSigner = null;
  vi.spyOn(relayManager, "subscribe").mockReturnValue("sub");
  vi.spyOn(relayManager, "connect").mockImplementation(() => undefined as never);
  vi.spyOn(relayManager, "waitForConnection").mockResolvedValue(undefined as never);
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
  store.dispatch(setSpaces([studio, lounge, sealed]));
  for (const s of [studio, lounge]) {
    store.dispatch(setChannels({ spaceId: s.id, channels: (["chat", "notes", "music"] as const).map((t) => channel(t, s.id)) }));
  }
  store.dispatch(addEvent(eventOf(open)));
  store.dispatch(addEvent(eventOf(members, [["h", "studio"]])));
  store.dispatch(addEvent(eventOf(secret, [["visibility", "private"]])));
});

describe("posting a release in a space", () => {
  const post = (track: MusicTrack, to: Space, type: SpaceChannelType) =>
    shareReleaseToSpace({ kind: "track", track }, to, channel(type, to.id));

  it("takes a public one along to the space's relay", async () => {
    await post(open, lounge, "music");
    await post(open, lounge, "notes");
    expect(h.copied.map((c) => [c.event.id, c.to])).toEqual([[open.eventId, [HOST]], [open.eventId, [HOST]]]);
    expect(h.signed.map((s) => [s.event.kind, s.to])).toEqual([[9, [HOST]], [1, [HOST]]]);
    expect(h.signed[0].event.tags).toEqual(
      expect.arrayContaining([["h", "lounge"], ["channel", "lounge-music"], ["a", open.addressableId]]),
    );
  });

  it("names a members-only one in its own space, and copies it nowhere", async () => {
    await post(members, studio, "music");
    await post(members, studio, "chat");
    expect(h.copied).toEqual([]);
    for (const { event, to } of h.signed) {
      expect(event.kind).toBe(9);
      expect(event.tags).toContainEqual(["h", "studio"]);
      expect(to).toEqual([HOST]);
    }
    expect(h.signed).toHaveLength(2);
    // A note is public on its relay
    expect(shareChannelTypes("space")).not.toContain("notes");
  });

  it("sends nothing where the release may not go", async () => {
    await expect(post(members, lounge, "chat")).rejects.toThrow("Released to other spaces only");
    await expect(post(secret, studio, "chat")).rejects.toThrow("private");
    await expect(post(open, sealed, "music")).rejects.toThrow("Encrypted");
    expect([h.copied, h.signed]).toEqual([[], []]);
  });

  it("puts it on the shelf once the space's relay has taken the post, and says why it hasn't", async () => {
    const shelf = () => store.getState().events.spaceFeeds["lounge:music"] ?? [];
    h.refused = new Error("Only admins can post in this channel.");
    await expect(post(open, lounge, "chat")).rejects.toThrow("Only admins can post in this channel.");
    expect(shelf()).toEqual([]);
    h.refused = null;
    await post(open, lounge, "chat");
    expect(shelf()).toEqual([open.eventId]);
  });
});

describe("the action panel", () => {
  const onClose = vi.fn();
  const panel = (track: MusicTrack, isOwner = false) =>
    renderWithProviders(
      <TrackActionPanel track={track} isOwner={isOwner} isLocal={track.visibility === "local"} open onClose={onClose} onEdit={() => {}} />,
      { store },
    );
  const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
  /** Its code is loaded when it is first asked for. */
  const openPicker = async () => {
    fireEvent.click(button("Share to Space"));
    await screen.findByRole("button", { name: /Studio/ });
  };

  it("lists every space, and says which can't have the release and why", async () => {
    panel(members);
    await openPicker();
    expect(button(/Lounge/).disabled).toBe(true);
    expect(button(/Lounge/).textContent).toContain("Released to other spaces only");
    expect(button(/Sealed/).textContent).toContain("Encrypted: music can't be posted here yet");
    fireEvent.click(button(/Studio/));
    expect(screen.queryByText("The notes")).toBeNull();
    fireEvent.click(button(/The music/));
    await waitFor(() => expect(h.signed).toHaveLength(1));
    expect(h.copied).toEqual([]);
  });

  it("does the same for a project, and offers no space for a private release", async () => {
    const album = makeAlbum(ARTIST, "lp", { visibility: "space", spaceIds: ["studio"] });
    const view = renderWithProviders(<AlbumActionPanel album={album} open onClose={() => {}} onEdit={() => {}} />, { store });
    await openPicker();
    expect(button(/Lounge/).disabled).toBe(true);
    expect(button(/Studio/).disabled).toBe(false);
    view.unmount();
    panel(secret);
    expect(screen.queryByRole("button", { name: "Share to Space" })).toBeNull();
  });

  it("keeps the picker open and says so when a post fails", async () => {
    h.fail = new Error("Signing was cancelled");
    panel(open);
    await openPicker();
    fireEvent.click(button(/Studio/));
    fireEvent.click(button(/The chat/));
    expect((await screen.findByRole("alert")).textContent).toBe("Signing was cancelled");
    expect(button(/The music/)).toBeTruthy();
  });

  it("offers to publish a track that is kept here, and says why when that fails", async () => {
    onClose.mockClear();
    h.fail = new Error("Signing was cancelled");
    panel(makeTrack(ME, "draft", { visibility: "local", variants: [{ url: "https://m.example/a.mp3", mimeType: "audio/mpeg" }] }), true);
    expect(screen.queryByRole("button", { name: /Share to Space|Copy Link|File export/ })).toBeNull();
    fireEvent.click(button("Publish"));
    expect((await screen.findByRole("alert")).textContent).toBe("Signing was cancelled");
    expect(onClose).not.toHaveBeenCalled();
    h.fail = null;
    fireEvent.click(button("Publish"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(h.signed.map(({ event }) => event.tags.some((t) => t[0] === "visibility"))).toEqual([false]);
  });

  describe("changing whether the file can be exported, or the track is listed", () => {
    const shared = makeTrack(PROJECT, "shared", { visibility: "private" });
    const signedEvent = eventOf(shared, [["visibility", "private"], ["imeta", "url https://m.example/a.mp3", "x f00d"]]);

    beforeEach(() => {
      store.dispatch(setHeldProjectKeys({ [PROJECT]: `33123:${PROJECT}:lp` }));
      store.dispatch(addEvent(signedEvent));
      h.projectSigner = { pubkey: PROJECT };
    });

    it("signs with the project's key, at the same address, and keeps everything else", async () => {
      panel(shared, true);
      fireEvent.click(button("File export: On"));
      // Each change starts from the signed track: the other has to wait
      expect(button("In catalog: Yes").disabled).toBe(true);
      await waitFor(() => expect(button("In catalog: Yes").disabled).toBe(false));
      fireEvent.click(button("In catalog: Yes"));
      await waitFor(() => expect(h.signed).toHaveLength(2));
      expect(h.signed.map((s) => s.event.tags)).toEqual([
        [...signedEvent.tags, ["sharing", "disabled"]],
        [...signedEvent.tags, ["catalog", "none"]],
      ]);
      for (const { event, to, signer } of h.signed) {
        expect(event).toMatchObject({ pubkey: PROJECT, kind: 31683, content: "sealed content" });
        expect(event.created_at).toBeGreaterThan(signedEvent.created_at);
        expect([to, signer]).toEqual([undefined, h.projectSigner]);
      }
    });

    it("says why when it can't", async () => {
      h.projectSigner = null;
      panel(shared, true);
      fireEvent.click(button("File export: On"));
      expect((await screen.findByRole("alert")).textContent).toBe("This project's key isn't on this device.");
      expect(h.signed).toEqual([]);
    });

    it("is not offered to a collaborator, whose signature makes another track", () => {
      panel(makeTrack(ARTIST, "duet", { collaborators: [ME] }));
      expect(button("Edit Track")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /File export|In catalog/ })).toBeNull();
    });
  });
});
