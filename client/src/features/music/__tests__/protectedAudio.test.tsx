/**
 * The audio of a private or members-only track is read through the address the
 * server gives the listener: by the prefetch of the next track, by Download, by
 * Export and by the waveform, as by the player itself. A file that can't be
 * read is never saved, and the panel says so.
 */
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { makeTrack } from "@/__tests__/fixtures/music";
import type { MusicAccess } from "@/lib/api/music";

const h = vi.hoisted(() => ({ access: {} as Record<string, unknown>, saved: [] as unknown[][] }));
vi.mock("@/lib/api/music", async (original) => ({
  ...(await original<typeof import("@/lib/api/music")>()),
  getMusicAccess: async (id: string) => (h.access[id] as MusicAccess) ?? null,
  getAudioVariants: async () => null,
  reportPlay: vi.fn(async () => {}),
}));
vi.mock("@/lib/db/audioCache", () => ({
  cacheAudio: async (...args: unknown[]) => void h.saved.push(args),
  getCachedAudio: async () => null,
  getAllCachedIds: async () => [],
  removeCachedAudio: async () => {},
}));
vi.mock("@/lib/nostr/publish", () => ({ signAndPublish: vi.fn(), publishExisting: vi.fn() }));
vi.mock("../ArtistZapButton", () => ({ useArtistZap: () => ({ onZap: () => {}, label: "Zap", picker: null }) }));

import { store, resetAll } from "@/store";
import { musicTokenCache } from "@/lib/cache/tokenCache";
import { addTrack, setCurrentTrack } from "@/store/slices/musicSlice";
import { audioAddressFor } from "../audioAddress";
import { TrackActionPanel } from "../TrackActionPanel";
import { getAudio, useAudioPlayer } from "../useAudioPlayer";

const ARTIST = "a".repeat(64);
const plain = (d: string) => `https://media.example/${d}.mp3`;
const tokened = (d: string) => `${plain(d)}?tk=sha.1.x`;
const make = (d: string, over = {}) =>
  makeTrack(ARTIST, d, { variants: [{ url: plain(d), mimeType: "audio/mpeg" }], ...over });
const open = make("open");
const members = make("members", { visibility: "space", spaceIds: ["s"] });
const secret = make("secret", { visibility: "private" });
const mayHear = (d: string) => {
  h.access[`31683:${ARTIST}:${d}`] = {
    gated: true, exp: Date.now() / 1000 + 3600, token: "t", sha256: "f".repeat(64), blobUrl: tokened(d), hlsMaster: null,
  };
};

let answer: () => Response | Promise<Response>;
const fetched = vi.fn(async (_url: string, _init?: RequestInit) => answer());

beforeEach(() => {
  h.access = {};
  h.saved = [];
  musicTokenCache.clear();
  store.dispatch(resetAll());
  answer = () => new Response("audio");
  fetched.mockClear();
  vi.stubGlobal("fetch", fetched);
});
afterEach(() => vi.unstubAllGlobals());

describe("where a track's audio is read from", () => {
  it("is the given address for a protected track, and the plain one for a public one", async () => {
    mayHear("members");
    expect(await audioAddressFor(members)).toEqual({ url: tokened("members"), hlsMaster: null });
    expect(await audioAddressFor(open)).toEqual({ url: plain("open"), hlsMaster: null });
  });

  it("is asked for again once the track has a new version", async () => {
    h.access[members.addressableId] = { gated: false };
    expect((await audioAddressFor(members))?.url).toBe(plain("members"));
    mayHear("members");
    expect((await audioAddressFor({ ...members, eventId: "edited" }))?.url).toBe(tokened("members"));
  });

  it("is nowhere without access, unless the track may be public after all", async () => {
    expect(await audioAddressFor(secret)).toBeNull();
    expect(await audioAddressFor(make("hinted", { accessUnknown: true }))).toEqual({ url: plain("hinted"), hlsMaster: null });
  });
});

describe("the next track in the queue", () => {
  function Player() {
    useAudioPlayer();
    return null;
  }

  it("is fetched ahead through its own address when it is members-only", async () => {
    mayHear("members");
    Object.defineProperties(getAudio(), {
      play: { configurable: true, value: async () => {} },
      pause: { configurable: true, value: () => {} },
    });
    renderWithProviders(<Player />, { store });
    act(() => {
      for (const track of [open, members]) store.dispatch(addTrack(track));
      store.dispatch(
        setCurrentTrack({ trackId: open.addressableId, queue: [open.addressableId, members.addressableId], queueIndex: 0 }),
      );
    });
    act(() => void getAudio().dispatchEvent(new Event("canplaythrough")));
    await waitFor(() => expect(fetched).toHaveBeenCalled());
    expect(fetched.mock.calls.map(([url]) => String(url))).toEqual([tokened("members")]);
  });
});

describe("saving a protected track's file", () => {
  const panel = () =>
    renderWithProviders(<TrackActionPanel track={secret} isOwner={false} isLocal={false} open onClose={() => {}} onEdit={() => {}} />, {
      store,
    });
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

  beforeEach(() => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:file", revokeObjectURL: () => {} }));
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  });

  it("works for a listener who may hear it", async () => {
    mayHear("secret");
    panel();
    press("Export File");
    expect(await screen.findByText("Exported!")).toBeTruthy();
    press("Download");
    await waitFor(() => expect(h.saved).toHaveLength(1));
    expect(h.saved[0][0]).toBe(secret.addressableId);
    expect(new Set(fetched.mock.calls.map(([url]) => url))).toEqual(new Set([tokened("secret")]));
  });

  it("says so when there is no access, and asks for nothing", async () => {
    panel();
    press("Download");
    expect((await screen.findByRole("alert")).textContent).toMatch(/access/);
    expect(fetched).not.toHaveBeenCalled();
    expect(h.saved).toEqual([]);
  });

  it.each([
    ["refused", () => new Response("no", { status: 404 }), /404/],
    ["unreachable", () => Promise.reject(new TypeError("Load failed")), /reach/],
  ] as const)("says so when the file is %s, instead of saving the answer", async (_why, reply, message) => {
    mayHear("secret");
    answer = reply;
    panel();
    press("Export File");
    expect((await screen.findByRole("alert")).textContent).toMatch(message);
    expect(screen.queryByText("Exported!")).toBeNull();
    press("Download");
    await waitFor(() => expect(fetched).toHaveBeenCalledTimes(2));
    expect(h.saved).toEqual([]);
  });
});
