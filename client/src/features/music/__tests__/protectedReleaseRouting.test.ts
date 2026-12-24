/**
 * What is said about a private or members-only release goes where the release
 * goes, never to the default (public) write relays: notes, requests,
 * reactions, deletions, and the questions that name it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NostrEvent, NostrFilter, UnsignedEvent } from "@/types/nostr";

const PUBLIC = "wss://public.example";
const HOST = "wss://host.example";

const h = vi.hoisted(() => ({
  sent: [] as { event: NostrEvent; to: string[] | undefined }[],
  asked: [] as { filters: NostrFilter[]; relayUrls?: string[] }[],
  /** What each relay answers a question with. */
  stored: {} as Record<string, NostrEvent[]>,
  nextId: 0,
}));

vi.mock("@/lib/nostr/loginFlow", () => ({
  getSignerTimeoutMs: () => 1_000,
  getSigner: () => ({
    signEvent: async (unsigned: UnsignedEvent) => ({ ...unsigned, id: `signed-${h.nextId++}`, sig: "sig" }),
  }),
}));
vi.mock("@/lib/nostr/publishOutbox", () => ({ publishOutbox: { record: vi.fn() } }));
vi.mock("@/lib/nostr/eventPipeline", () => ({ processIncomingEvent: vi.fn(async () => {}) }));
vi.mock("@/lib/nostr/relayManager", async (original) => ({
  ...(await original<typeof import("@/lib/nostr/relayManager")>()),
  relayManager: {
    connect: vi.fn(),
    isSessionDropped: () => false,
    getWriteRelays: () => [{ url: PUBLIC }, { url: "wss://other.example" }],
    publish: (event: NostrEvent, to?: string[]) => h.sent.push({ event, to }),
    subscribe: (opts: {
      filters: NostrFilter[];
      relayUrls?: string[];
      onEvent: (event: NostrEvent, relayUrl: string) => void;
      onEOSE?: (subId: string, relayUrl: string) => void;
    }) => {
      h.asked.push({ filters: opts.filters, relayUrls: opts.relayUrls });
      queueMicrotask(() => {
        for (const url of opts.relayUrls ?? []) {
          for (const event of h.stored[url] ?? []) opts.onEvent(event, url);
          opts.onEOSE?.("sub", url);
        }
      });
      return "sub";
    },
    closeSubscription: vi.fn(),
    getSubscriptionDelivery: () => null,
  },
}));

import { store } from "@/store";
import { login, logout } from "@/store/slices/identitySlice";
import { addAlbum, addTrack } from "@/store/slices/musicSlice";
import { setSpaces } from "@/store/slices/spacesSlice";
import { makeAlbum, makeTrack } from "@/__tests__/fixtures/music";
import { APP_RELAY, PROFILE_RELAYS } from "@/lib/nostr/constants";
import { publishExisting, signAndPublish } from "@/lib/nostr/publish";
import { publishOutbox } from "@/lib/nostr/publishOutbox";
import { groupByRelays, relaysForRelease } from "@/lib/nostr/releaseRelays";
import type { Space } from "@/types/space";
import { getEventsByKind } from "@/lib/db/eventStore";
import { getLocalEventIds } from "@/lib/db/musicStore";
import { deleteNote, postNote, releaseNoteScope, setNotePinned } from "../annotationActions";
import { parseAnnotationEvent } from "../annotationParser";
import { buildListenRequestEvent } from "../listenRequestWire";
import { deleteWiderCopies, publishDeletion } from "../releaseDeletion";
import { watchSavedItemsForUpdates } from "../savedVersionSync";

const ME = "a".repeat(64);
const GUEST = "b".repeat(64);
const open = makeTrack(ME, "open");
const secret = makeTrack(ME, "secret", {
  visibility: "private",
  collaborators: [GUEST],
  featuredArtists: ["c".repeat(64)],
});
const members = makeTrack(ME, "members", { visibility: "space", spaceIds: ["space-a"] });
const tags = (event: NostrEvent, name: string) => event.tags.filter((t) => t[0] === name).map((t) => t[1]);

beforeEach(() => {
  h.sent = [];
  h.asked = [];
  h.stored = {};
  store.dispatch(logout());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  store.dispatch(setSpaces([{ id: "space-a", hostRelay: HOST } as Space]));
  for (const track of [open, secret, members]) store.dispatch(addTrack(track));
});

const about = (address: string, kind: number): UnsignedEvent => ({
  pubkey: ME,
  created_at: 1,
  kind,
  tags: [["a", address]],
  content: "",
});

describe("a draft that is published later", () => {
  const draft: NostrEvent = {
    ...about("", 31683),
    tags: [["d", "draft"], ["title", "Draft"], ["h", "space-a"]],
    id: "draft",
    sig: "sig",
  };

  it("goes where it belongs and waits for a relay's OK; a copy for one more relay doesn't", async () => {
    vi.mocked(publishOutbox.record).mockClear();
    await publishExisting(draft);
    await publishExisting(draft, [HOST]);
    expect(h.sent.map((s) => s.to)).toEqual([[APP_RELAY, HOST], [HOST]]);
    expect(vi.mocked(publishOutbox.record).mock.calls).toEqual([[draft, [APP_RELAY, HOST]]]);
  });
});

describe("an event about a release", () => {
  it.each([5, 6, 7, 1111, 31686])("of kind %i stays on the relays of a protected one", async (kind) => {
    await signAndPublish(about(secret.addressableId, kind));
    await signAndPublish(about(members.addressableId, kind));
    await signAndPublish(about(open.addressableId, kind));
    expect(h.sent.map((s) => s.to)).toEqual([[APP_RELAY], [APP_RELAY, HOST], undefined]);
  });

  it("goes to the app relay when it asks an owner for something, known release or not", async () => {
    const theirs = makeTrack(GUEST, "theirs", { visibility: "space", spaceIds: ["space-a"] });
    store.dispatch(addTrack(theirs));
    await signAndPublish(buildListenRequestEvent(ME, `31683:${GUEST}:never-seen`));
    await signAndPublish(buildListenRequestEvent(ME, theirs.addressableId));
    expect(h.sent.map((s) => s.to)).toEqual([[APP_RELAY], [APP_RELAY, HOST]]);
  });

  it("is not held back when it only lists releases", async () => {
    // A public project with a private track in it is still a public project.
    await signAndPublish({ ...about(secret.addressableId, 33123), tags: [["d", "p"], ["a", secret.addressableId]] });
    expect(h.sent[0].to).not.toEqual([APP_RELAY, HOST]);
    await signAndPublish(about(secret.addressableId, 30078));
    expect(h.sent[1].to).toBeUndefined();
  });
});

describe("a note on a release", () => {
  const note = { targetRef: secret.addressableId, content: "the hook came first", spaceId: null };

  it("is for the people who may open a private one, and names nobody else", async () => {
    await postNote(ME, { ...note, audience: "release" });
    const [{ event, to }] = h.sent;
    expect(to).toEqual([APP_RELAY]);
    expect(tags(event, "visibility")).toEqual(["private"]);
    expect(tags(event, "p")).toEqual([GUEST]);
    expect(tags(event, "h")).toEqual([]);
  });

  it("is for the members of a space release's spaces", async () => {
    await postNote(ME, { ...note, targetRef: members.addressableId, audience: "release" });
    const [{ event, to }] = h.sent;
    expect(to).toEqual([APP_RELAY, HOST]);
    expect(tags(event, "h")).toEqual(["space-a"]);
    expect(tags(event, "visibility")).toEqual([]);
  });

  it("stays in the release's channel, which not every member may be able to open", async () => {
    const shared = { ...members, spaceIds: ["space-a", "space-b"], channelId: "back-room" };
    store.dispatch(addTrack(shared));
    await postNote(ME, { ...note, targetRef: shared.addressableId, audience: "release" });
    await setNotePinned(ME, parseAnnotationEvent(h.sent[0].event)!, true);
    expect(h.sent.map(({ event }) => tags(event, "channel"))).toEqual([["back-room"], ["back-room"]]);

    // It is a channel of the first space: the second would hide a note that names it.
    expect(releaseNoteScope(shared, [{ id: "space-b" }])).toMatchObject({ spaceIds: ["space-b"], channelId: undefined });
  });

  it("can't be public when the release isn't", async () => {
    await expect(postNote(ME, { ...note, audience: "public" })).rejects.toThrow(/has changed/);
    await expect(postNote(ME, { ...note, targetRef: "31683:x:unknown", audience: "public" })).rejects.toThrow();
    expect(h.sent).toEqual([]);
  });

  it("kept on this device stays there when it is pinned or deleted", async () => {
    const stored = async () =>
      (await getEventsByKind(31686)).flatMap((event) => {
        const kept = parseAnnotationEvent(event);
        return kept?.content === "a reminder" ? [kept] : [];
      });
    await postNote(ME, { ...note, content: "a reminder", audience: "me" });
    await setNotePinned(ME, (await stored())[0], true);
    const pinned = await stored();
    expect(pinned.map((n) => n.isPinned)).toEqual([true]);
    expect([...(await getLocalEventIds())]).toEqual([pinned[0].eventId]);

    await deleteNote(ME, pinned[0]);
    expect(await stored()).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it("is deleted on the relays it went to", async () => {
    await postNote(ME, { ...note, audience: "release" });
    await deleteNote(ME, parseAnnotationEvent(h.sent[0].event)!);
    expect(h.sent.map((s) => [s.event.kind, s.to])).toEqual([[31686, [APP_RELAY]], [5, [APP_RELAY]]]);
  });
});

describe("a question about a release", () => {
  it("goes to the relays of a protected one, and to the app relay for an unknown one", () => {
    expect(relaysForRelease(open.addressableId)).toBeUndefined();
    expect(relaysForRelease(secret.addressableId)).toEqual([APP_RELAY]);
    expect(relaysForRelease(members.addressableId)).toEqual([APP_RELAY, HOST]);
    expect(relaysForRelease(`31683:${GUEST}:never-seen`)).toEqual([APP_RELAY]);
  });

  it("is split so that no relay hears of another one's release", () => {
    const groups = groupByRelays([open, secret, members]);
    expect(groups.map((g) => [g.relays, g.items.map((i) => i.title)])).toEqual([
      [undefined, ["open"]],
      [[APP_RELAY], ["secret"]],
      [[APP_RELAY, HOST], ["members"]],
    ]);
  });

  it("covers the check for newer versions of saved items", async () => {
    const saved = [
      makeTrack(GUEST, "their-open"),
      makeTrack(GUEST, "their-secret", { visibility: "private", collaborators: [ME] }),
    ];
    for (const track of saved) store.dispatch(addTrack(track));
    watchSavedItemsForUpdates(saved.map((t) => t.addressableId));
    await vi.waitFor(() => expect(h.asked).toHaveLength(2));
    const named = h.asked.map((q) => [q.filters.flatMap((f) => f["#d"] ?? []), q.relayUrls]);
    expect(named).toEqual([
      [["their-open"], PROFILE_RELAYS],
      [["their-secret"], [APP_RELAY]],
    ]);
  });
});

describe("the deletion of a release", () => {
  const oldCopy = (track: typeof secret) =>
    ({ kind: 31683, pubkey: ME, tags: [["d", track.title]] }) as unknown as NostrEvent;
  const settled = () => vi.waitFor(() => expect(h.asked.length).toBeGreaterThan(0)).then(() => new Promise((r) => setTimeout(r)));

  it("names a protected track of a public project only to that track's relays", async () => {
    const album = makeAlbum(ME, "album");
    store.dispatch(addAlbum(album));
    await publishDeletion([album, open, secret], {});
    expect(h.sent.map(({ event, to }) => [tags(event, "a"), to])).toEqual([
      [[album.addressableId, open.addressableId], undefined],
      [[secret.addressableId], [APP_RELAY]],
    ]);
  });

  it("reaches a public relay that still holds a copy, and only for that copy", async () => {
    h.stored[PUBLIC] = [oldCopy(secret)];
    await publishDeletion([secret, makeTrack(ME, "never-public", { visibility: "private" })].map((t) => {
      store.dispatch(addTrack(t));
      return t;
    }), {});
    await settled();
    // The question itself names no release.
    for (const { filters } of h.asked) expect(filters).toEqual([{ kinds: [31683], authors: [ME], limit: 500 }]);
    const toPublic = h.sent.filter((s) => s.to?.includes(PUBLIC));
    expect(toPublic.map((s) => tags(s.event, "a"))).toEqual([[secret.addressableId]]);
    expect(h.sent.some((s) => s.to?.includes("wss://other.example"))).toBe(false);
  });
});

describe("a release that is now for fewer people", () => {
  const copy = (id: string, d: string) => ({ id, kind: 31683, pubkey: ME, tags: [["d", d]] }) as unknown as NostrEvent;

  it("is deleted by event id where the old version stays behind, and nowhere else", async () => {
    h.stored[PUBLIC] = [copy("old-open", "open"), copy("unrelated", "something-else")];
    await deleteWiderCopies([open], { visibility: "private", spaceIds: [] }, {});

    expect(h.asked.flatMap((q) => q.relayUrls)).toEqual([PUBLIC, "wss://other.example"]);
    for (const { filters } of h.asked) expect(filters).toEqual([{ kinds: [31683], authors: [ME], limit: 500 }]);
    // Its address is still in use, and private: the request doesn't repeat it.
    expect(h.sent.map(({ event, to }) => [event.kind, event.tags, to])).toEqual([[5, [["e", "old-open"]], [PUBLIC]]]);
  });

  it("leaves a space's relay when it leaves the space", async () => {
    h.stored[HOST] = [copy("old-members", "members")];
    await deleteWiderCopies([members], { visibility: "private", spaceIds: [] }, {});
    expect(h.sent.map(({ to }) => to)).toEqual([[HOST]]);
  });

  it("asks nothing when the new version goes everywhere the old one was", async () => {
    await deleteWiderCopies([secret], { visibility: "public", spaceIds: [] }, {});
    await deleteWiderCopies([open], { visibility: "public", spaceIds: [] }, {});
    expect(h.asked).toEqual([]);
    expect(h.sent).toEqual([]);
  });
});
