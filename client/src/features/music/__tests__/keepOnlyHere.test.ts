/**
 * Saving a published release as Local, through the real pipeline and cache:
 * what is published is taken down, and this computer goes on with the draft.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";

const h = vi.hoisted(() => ({
  steps: [] as string[],
  sent: [] as { event: NostrEvent; to?: string[] }[],
  signEvent: vi.fn(),
  deleteMusic: vi.fn(),
}));
vi.mock("@/lib/nostr/loginFlow", () => ({
  getSignerTimeoutMs: () => 1_000,
  getSigner: () => ({ signEvent: h.signEvent }),
}));
vi.mock("@/lib/nostr/publishOutbox", () => ({ publishOutbox: { record: vi.fn() } }));
vi.mock("@/lib/api/deleteMusic", () => ({ deleteMusic: h.deleteMusic }));
vi.mock("@/lib/nostr/relayFetch", () => ({
  fetchPage: async () => ({ events: [], complete: true }),
}));

import { writeRelays } from "@/__tests__/fixtures/relays";
import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { addFavoritedTrack } from "@/store/slices/musicSlice";
import { deleteEvent, getEventsByKind } from "@/lib/db/eventStore";
import { getLocalEventIds, removeLocalEventId } from "@/lib/db/musicStore";
import { clearAllUserState } from "@/lib/db/userStateStore";
import { APP_RELAY } from "@/lib/nostr/constants";
import { resetEventPipelineCaches } from "@/lib/nostr/eventPipeline";
import { signAndPublish } from "@/lib/nostr/publish";
import { relayManager } from "@/lib/nostr/relayManager";
import type { MusicVisibility } from "@/types/music";
import { keepOnlyHere } from "../drafts";
import { buildAlbumEvent, buildTrackEvent } from "../musicEventBuilder";

const PUBLIC = "wss://public.example";
const key = generateSecretKey();
const ME = getPublicKey(key);
const SONG = `31683:${ME}:song`;
const PROJECT = `33123:${ME}:project`;
const [AUDIO, COVER] = ["1", "2"].map((n) => n.repeat(64));
const file = (sha: string) => `https://media.example/${sha}`;

vi.spyOn(relayManager, "connect").mockReturnValue({} as never);
vi.spyOn(relayManager, "getAllConnections").mockReturnValue(writeRelays({ [PUBLIC]: "connected" }));
vi.spyOn(relayManager, "publish").mockImplementation((event, to) => {
  h.steps.push(`relays ${event.kind}`);
  return h.sent.push({ event, to });
});

const song = (visibility: MusicVisibility): UnsignedEvent =>
  buildTrackEvent(ME, {
    title: "Song", artist: "Me", slug: "song", audioUrl: file(AUDIO), audioHash: AUDIO, imageUrl: file(COVER),
    albumRef: PROJECT, visibility,
  });
const project = (visibility: MusicVisibility): UnsignedEvent =>
  buildAlbumEvent(ME, {
    title: "Project", artist: "Me", slug: "project", imageUrl: file(COVER), trackRefs: [SONG], projectType: "album", visibility,
  });

const music = () => store.getState().music;
const drafts = async () => [...(await getLocalEventIds())].sort();

beforeEach(async () => {
  await clearAllUserState();
  for (const id of await getLocalEventIds()) await removeLocalEventId(id);
  for (const kind of [5, 31683, 33123]) for (const event of await getEventsByKind(kind)) await deleteEvent(event.id);
  store.dispatch(resetAll());
  resetEventPipelineCaches();
  h.signEvent.mockReset().mockImplementation(async (unsigned: UnsignedEvent) => {
    h.steps.push(`sign ${unsigned.kind}`);
    return finalizeEvent(unsigned, key);
  });
  h.deleteMusic.mockReset().mockImplementation(async (type: string) => void h.steps.push(`server ${type}`));
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  await signAndPublish(song("public"));
  await signAndPublish(project("public"));
  h.steps = [];
  h.sent = [];
});

describe("a published release saved as Local", () => {
  it("is taken down everywhere it went, and stays here as a draft", async () => {
    store.dispatch(addFavoritedTrack(SONG));
    const before = music().tracks[SONG];
    await keepOnlyHere([song("local")], { pubkey: ME });

    expect(h.steps).toEqual(["sign 5", "sign 31683", "server track", "relays 5"]);
    const [{ event: deletion, to }] = h.sent;
    expect(to).toEqual([APP_RELAY, PUBLIC]);
    expect(deletion.tags).toEqual([["e", before.eventId], ["a", SONG], ["k", "31683"]]);
    // The draft plays the same file.
    expect(h.deleteMusic).toHaveBeenCalledWith("track", ME, "song", { signer: undefined }, {
      keep: [AUDIO, COVER], files: [],
    });

    const draft = music().tracks[SONG];
    expect(draft.visibility).toBe("local");
    // Or the deletion would hide the draft after a restart.
    expect(draft.createdAt).toBeGreaterThan(deletion.created_at);
    expect(await drafts()).toEqual([draft.eventId]);
    expect((await getEventsByKind(31683)).map((e) => e.id)).toContain(draft.eventId);
    expect(music().library.favoritedTrackIds).toEqual([SONG]);
  });

  it("takes its tracks along with one deletion, and keeps every file they use", async () => {
    await keepOnlyHere([song("local"), project("local")], { pubkey: ME });
    expect(h.steps).toEqual(["sign 5", "sign 31683", "sign 33123", "server track", "server album", "relays 5"]);
    expect(h.sent[0].event.tags.filter((t) => t[0] === "a").map((t) => t[1])).toEqual([SONG, PROJECT]);
    expect(h.deleteMusic.mock.calls.map((call) => call[4])).toEqual([
      { keep: [AUDIO, COVER], files: [] },
      { keep: [COVER], files: [] },
    ]);
    expect([music().tracks[SONG].visibility, music().albums[PROJECT].visibility]).toEqual(["local", "local"]);
    expect(await drafts()).toHaveLength(2);
  });

  it.each([
    ["our server fails", () => h.deleteMusic.mockRejectedValueOnce(new Error("Delete failed: 503"))],
    ["the draft isn't signed", () => h.signEvent.mockImplementation(async (unsigned: UnsignedEvent) => {
      if (unsigned.kind !== 5) throw new Error("refused");
      return finalizeEvent(unsigned, key);
    })],
  ])("stays published when %s", async (_, breakIt) => {
    breakIt();
    await expect(keepOnlyHere([song("local")], { pubkey: ME })).rejects.toThrow("Couldn't take down what is published");
    expect(h.sent).toEqual([]);
    expect(music().tracks[SONG].visibility).toBe("public");
    expect(await drafts()).toEqual([]);
  });

  it("tells nobody about a release that was never published", async () => {
    const fresh = { ...song("local"), tags: song("local").tags.map((t) => (t[0] === "d" ? ["d", "fresh"] : t)) };
    await keepOnlyHere([fresh], { pubkey: ME });
    await keepOnlyHere([{ ...fresh, created_at: fresh.created_at + 5 }], { pubkey: ME });
    expect(h.steps).toEqual(["sign 31683", "sign 31683"]);
    expect(await drafts()).toEqual([music().tracks[`31683:${ME}:fresh`].eventId]);
  });
});
