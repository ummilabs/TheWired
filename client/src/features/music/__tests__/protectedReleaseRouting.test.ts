/**
 * What is said about a private or members-only release goes where the release
 * goes, never to the default (public) write relays: notes, requests,
 * reactions, deletions, and the questions that name it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NostrEvent, NostrFilter, UnsignedEvent } from "@/types/nostr";

const PUBLIC = "wss://public.example";
const OTHER = "wss://other.example";
const HOST = "wss://host.example";

const h = vi.hoisted(() => ({
  sent: [] as { event: NostrEvent; to: string[] | undefined }[],
  asked: [] as { filters: NostrFilter[]; relayUrls?: string[] }[],
  /** What each relay answers a question with. */
  stored: {} as Record<string, NostrEvent[]>,
  down: null as string | null,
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
// What the relays hold has readable ids here, and no signatures. The check of
// those is in releaseDeletion.test.ts.
vi.mock("@/lib/nostr/validation", () => ({ isValidEventStructure: () => true }));
vi.mock("@/lib/nostr/verifyEvent", () => ({ verifyEventSync: () => true }));
vi.mock("@/lib/nostr/relayManager", async (original) => ({
  ...(await original<typeof import("@/lib/nostr/relayManager")>()),
  relayManager: {
    connect: vi.fn(),
    isSessionDropped: () => false,
    isPeerOnly: () => false,
    getAllConnections: () =>
      new Map(
        [PUBLIC, OTHER].map((url) => [
          url,
          { url, mode: "read+write", getStatus: () => (url === h.down ? "disconnected" : "connected") },
        ]),
      ),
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
          if (url === h.down) continue;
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
import { signAndPublish, signAndSaveLocally } from "@/lib/nostr/publish";
import { groupByRelays, relaysForRelease } from "@/lib/nostr/releaseRelays";
import type { Space } from "@/types/space";
import { deleteEvent, getEventsByKind, putEvents } from "@/lib/db/eventStore";
import { getLocalEventIds, removeLocalEventId } from "@/lib/db/musicStore";
import { clearAllUserState } from "@/lib/db/userStateStore";
import { deleteNote, postNote, releaseNoteScope, setNotePinned } from "../annotationActions";
import { parseAnnotationEvent } from "../annotationParser";
import { publishDraft } from "../drafts";
import { buildListenRequestEvent } from "../listenRequestWire";
import { buildTrackEvent } from "../musicEventBuilder";
import { deleteWiderCopies } from "../releaseDeletion";
import { watchSavedItemsForUpdates } from "../savedVersionSync";
import { buildTrackVersion, trackParamsFrom } from "../sharedKey/releaseEdit";
import { parseTrackEvent } from "../trackParser";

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

beforeEach(async () => {
  await clearAllUserState();
  for (const id of await getLocalEventIds()) await removeLocalEventId(id);
  for (const event of await getEventsByKind(31683)) await deleteEvent(event.id);
  h.sent = [];
  h.asked = [];
  h.stored = {};
  h.down = null;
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

describe("a release kept on this computer", () => {
  const params = {
    title: "Draft", artist: "me", slug: "draft", audioUrl: "https://blobs.example/a.mp3", visibility: "local" as const,
  };
  /** Saved some time ago, the way the upload form saves one. */
  async function draft() {
    const event = await signAndSaveLocally({ ...buildTrackEvent(ME, params), created_at: 1_700_000_000 });
    const track = parseTrackEvent(event);
    store.dispatch(addTrack(track));
    return track;
  }
  const kept = async () => (await getEventsByKind(31683)).map((event) => event.id);

  it("stays here when it is changed, and what is said about it goes to no public relay", async () => {
    const track = await draft();
    const next = await signAndPublish(await buildTrackVersion({ pubkey: ME }, track, trackParamsFrom(track)!));
    expect(h.sent).toEqual([]);
    expect([await kept(), [...(await getLocalEventIds())]]).toEqual([[next.id], [next.id]]);

    await signAndPublish(about(track.addressableId, 7));
    expect(h.sent.map((s) => s.to)).toEqual([[APP_RELAY]]);
    expect(relaysForRelease(track.addressableId)).toEqual([APP_RELAY]);
  });

  it("is published as a new version, released now, and names no private project", async () => {
    store.dispatch(addAlbum(makeAlbum(ME, "hidden", { visibility: "private" })));
    await publishDraft({ ...(await draft()), albumRef: `33123:${ME}:hidden` });
    const [{ event }] = h.sent;
    expect([tags(event, "visibility"), tags(event, "a")]).toEqual([[], []]);
    expect(event.created_at).toBeGreaterThan(1_700_000_000);
    expect(tags(event, "published_at")).toEqual([String(event.created_at)]);
    expect([await kept(), [...(await getLocalEventIds())]]).toEqual([[event.id], []]);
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

describe("a release that is now for fewer people", () => {
  const copy = (id: string, d: string, ...scope: string[][]): NostrEvent => ({
    id, kind: 31683, pubkey: ME, created_at: 1, tags: [["d", d], ...scope], content: "", sig: "0",
  });

  it("is deleted by event id where the old version stays behind, and nowhere else", async () => {
    h.stored[PUBLIC] = [copy("old-open", "open"), copy("unrelated", "something-else")];
    await deleteWiderCopies([open], { visibility: "private", spaceIds: [] }, {});

    expect(h.asked.flatMap((q) => q.relayUrls)).toEqual([PUBLIC, OTHER, HOST]);
    for (const { filters } of h.asked) expect(filters).toEqual([{ kinds: [31683], authors: [ME], limit: 500 }]);
    // Its address is still in use, and private: the request doesn't repeat it.
    expect(h.sent.map(({ event, to }) => [event.kind, event.tags, to])).toEqual([
      [5, [["e", "old-open"], ["k", "31683"]], [PUBLIC]],
    ]);
  });

  it("is deleted on a relay that is down, which has the version it was sent", async () => {
    h.down = PUBLIC;
    await putEvents([copy("old-open", "open"), copy("old-secret", "secret", ["visibility", "private"])]);
    await deleteWiderCopies([open, secret], { visibility: "private", spaceIds: [] }, {});
    // Only what was sent there: the other one was private before.
    expect(h.sent.map(({ event, to }) => [tags(event, "e"), to])).toEqual([[["old-open"], [PUBLIC]]]);
    expect(h.asked.flatMap((q) => q.relayUrls)).toEqual([OTHER, HOST]);
  });

  it("is deleted with its next edit where an earlier one didn't reach it", async () => {
    h.stored[PUBLIC] = [copy("old-secret", "secret")];
    await deleteWiderCopies([secret], secret, {});
    expect(h.sent.map(({ event, to }) => [tags(event, "e"), tags(event, "a"), to])).toEqual([
      [["old-secret"], [], [PUBLIC]],
    ]);
  });

  it("leaves a space's relay when it leaves the space", async () => {
    h.stored[HOST] = [copy("old-members", "members")];
    await deleteWiderCopies([members], { visibility: "private", spaceIds: [] }, {});
    expect(h.sent.map(({ to }) => to)).toEqual([[HOST]]);
  });

  it("asks nothing when the new version goes everywhere the old one was", async () => {
    await deleteWiderCopies([secret], { visibility: "public", spaceIds: [] }, {});
    await deleteWiderCopies([open], { visibility: "public", spaceIds: [] }, {});
    // A new project has no earlier version.
    await deleteWiderCopies([], { visibility: "private", spaceIds: [] }, {});
    expect(h.asked).toEqual([]);
    expect(h.sent).toEqual([]);
  });
});
