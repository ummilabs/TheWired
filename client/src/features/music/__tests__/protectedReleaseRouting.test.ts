/**
 * What is said about a private or members-only release goes where the release
 * goes, never to the default (public) write relays: notes, requests,
 * reactions, deletions, and the questions that name it.
 */
import type { EventSigner } from "@ishtarservices/core";
import { matchFilter } from "nostr-tools/filter";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NostrEvent, NostrFilter, UnsignedEvent } from "@/types/nostr";

const PUBLIC = "wss://public.example";
const OTHER = "wss://other.example";
const HOST = "wss://host.example";

const h = vi.hoisted(() => ({
  sent: [] as { event: NostrEvent; to: string[] | undefined }[],
  asked: [] as { filters: NostrFilter[]; relayUrls?: string[] }[],
  /** What each relay answers a question with. */
  stored: {} as Record<string, NostrEvent[]>,
  /** The most that a relay sends for one question. */
  pageSize: 500,
  down: null as string | null,
  /** Connected, and never answers. */
  silent: null as string | null,
  /** A kind that the signer refuses, and the account it is on by now. */
  refused: null as number | null,
  signsAs: null as string | null,
  nextId: 0,
}));

vi.mock("@/lib/nostr/loginFlow", () => ({
  getSignerTimeoutMs: () => 1_000,
  getSigner: () => ({
    signEvent: async (unsigned: UnsignedEvent) => {
      if (unsigned.kind === h.refused) throw new Error("The signer said no");
      return { ...unsigned, ...(h.signsAs ? { pubkey: h.signsAs } : {}), id: `signed-${h.nextId++}`, sig: "sig" };
    },
  }),
}));
vi.mock("@/lib/nostr/publishOutbox", () => ({ publishOutbox: { record: vi.fn(), awaitsHost: () => false } }));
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
          if (url === h.down || url === h.silent) continue;
          const held = (h.stored[url] ?? []).filter((event) => matchFilter(opts.filters[0], event));
          held.sort((a, b) => b.created_at - a.created_at);
          for (const event of held.slice(0, h.pageSize)) opts.onEvent(event, url);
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
import { addAlbum, addTrack, setHeldProjectKeys } from "@/store/slices/musicSlice";
import { setSpaces } from "@/store/slices/spacesSlice";
import { makeAlbum, makeTrack } from "@/__tests__/fixtures/music";
import { APP_RELAY, PROFILE_RELAYS } from "@/lib/nostr/constants";
import { signAndPublish, signAndSaveLocally } from "@/lib/nostr/publish";
import { scopeTagsOf } from "@/lib/nostr/gatedTargets";
import { groupByRelays, relaysForRelease } from "@/lib/nostr/releaseRelays";
import type { MusicTrack } from "@/types/music";
import type { Space } from "@/types/space";
import { deleteEvent, getEventsByKind, putEvents } from "@/lib/db/eventStore";
import { getLocalEventIds, removeLocalEventId } from "@/lib/db/musicStore";
import { clearAllUserState } from "@/lib/db/userStateStore";
import { deleteNote, postNote, releaseNoteScope, setNotePinned } from "../annotationActions";
import { parseAnnotationEvent } from "../annotationParser";
import { publishDraft } from "../drafts";
import { buildListenRequestEvent } from "../listenRequestWire";
import { buildTrackEvent } from "../musicEventBuilder";
import { publishFor, signDeletion } from "../releaseDeletion";
import type { Audience } from "../releaseListing";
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
  h.pageSize = 500;
  h.down = h.silent = h.refused = h.signsAs = null;
  store.dispatch(logout());
  store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
  store.dispatch(setSpaces([{ id: "space-a", hostRelay: HOST }, { id: "space-here", hostRelay: APP_RELAY }] as Space[]));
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

describe("saving a release for other people", () => {
  const onlyMe: Audience = { visibility: "private", spaceIds: [] };
  const everyone: Audience = { visibility: "public", spaceIds: [] };
  const spaceA: Audience = { visibility: "space", spaceIds: ["space-a"] };
  const spaceHere: Audience = { visibility: "space", spaceIds: ["space-here"] };
  const inSpaceHere = makeTrack(ME, "here", { visibility: "space", spaceIds: ["space-here"] });

  /** A version of a track that a relay has. */
  const copy = (id: string, track: MusicTrack, scope: string[][] = [], created_at = 5): NostrEvent => ({
    id, kind: 31683, pubkey: track.pubkey, created_at, tags: [["d", track.title], ...scope], content: "", sig: "0",
  });
  /** What an edit form does with the new version of `tracks`. */
  const save = (tracks: MusicTrack[], audience: Audience, meanwhile = async () => {}, signer?: EventSigner) =>
    publishFor(
      audience,
      tracks.map((track) => ({ ...copy("", track, scopeTagsOf(audience)), created_at: 10 })),
      tracks,
      // A space's releases go to its own relay.
      audience.visibility === "space" ? audience.spaceIds.map((id) => (id === "space-a" ? HOST : APP_RELAY)) : undefined,
      { signer },
      meanwhile,
    );
  const askedRelays = () => h.asked.flatMap((q) => q.relayUrls);
  const sentKinds = () => h.sent.map(({ event }) => event.kind);
  /** The events that each deletion names, and the relays it is for. */
  const deletions = () => h.sent.flatMap(({ event, to }) => (event.kind === 5 ? [[tags(event, "e"), to]] : []));

  it("deletes the old version by event id where it stays behind, and nowhere else", async () => {
    h.stored[PUBLIC] = [copy("old-open", open), copy("unrelated", makeTrack(ME, "something-else"))];
    await save([open], onlyMe);

    expect(askedRelays().sort()).toEqual([HOST, OTHER, PUBLIC, PUBLIC]);
    for (const { filters } of h.asked) expect(filters[0]).toMatchObject({ kinds: [31683], authors: [ME], limit: 500 });
    // Its address is still in use, and private: the request doesn't repeat it.
    expect(h.sent.map(({ event, to }) => [event.kind, event.tags, to])).toEqual([
      [31683, [["d", "open"], ["visibility", "private"]], [APP_RELAY]],
      [5, [["e", "old-open"], ["k", "31683"]], [PUBLIC]],
    ]);
  });

  it("deletes it on our relay too when the new version is for a space on another one", async () => {
    h.stored = { [APP_RELAY]: [copy("old-open", open)], [PUBLIC]: [copy("old-open", open)] };
    await save([open], spaceA);
    expect(h.sent.map(({ event, to }) => [event.kind, to])).toEqual([[31683, [HOST]], [5, [APP_RELAY, PUBLIC]]]);

    h.sent = [];
    h.stored = { [APP_RELAY]: [copy("old-here", inSpaceHere, [["h", "space-here"]])] };
    await save([inSpaceHere], spaceA);
    expect(deletions()).toEqual([[["old-here"], [APP_RELAY]]]);
  });

  it("leaves a version for the same people on our relay, which checks who asks", async () => {
    h.stored[APP_RELAY] = [copy("theirs", members, [["h", "space-a"]]), copy("wider", members)];
    await save([members], spaceA);
    await vi.waitFor(() => expect(deletions()).toEqual([[["wider"], [APP_RELAY]]]));
  });

  it("deletes it on a relay that is down, which has the version it was sent", async () => {
    h.down = PUBLIC;
    await putEvents([copy("old-open", open), copy("old-secret", secret, [["visibility", "private"]])]);
    await save([open, secret], onlyMe);
    // Only what was sent there: the other one was private before.
    expect(deletions()).toEqual([[["old-open"], [PUBLIC]]]);
    expect(askedRelays()).toEqual([OTHER, HOST]);
  });

  it("leaves a space's relay when it leaves the space", async () => {
    h.stored[HOST] = [copy("old-members", members, [["h", "space-a"]])];
    await save([members], onlyMe);
    expect(deletions()).toEqual([[["old-members"], [HOST]]]);
  });

  it("finds a version behind more newer ones than a relay sends at once", async () => {
    h.pageSize = 100;
    const newer = Array.from({ length: 150 }, (_, i) => copy(`newer-${i}`, makeTrack(ME, `newer-${i}`), [], 10 + i));
    h.stored[PUBLIC] = [...newer, copy("old-open", open)];
    await save([open], onlyMe);
    expect(deletions()).toEqual([[["old-open"], [PUBLIC]]]);
  });

  it("sends nothing at all when something can't be signed, or can't be done along with it", async () => {
    h.stored[PUBLIC] = [copy("old-open", open)];
    h.refused = 5;
    await expect(save([open], onlyMe)).rejects.toThrow("The signer said no");
    h.refused = 31683;
    await expect(save([open], onlyMe)).rejects.toThrow("The signer said no");
    h.refused = null;
    await expect(save([open], onlyMe, () => Promise.reject(new Error("A project can't be saved")))).rejects.toThrow("A project");
    // The person changed the account while the relays were asked.
    h.signsAs = GUEST;
    await expect(save([open], onlyMe)).rejects.toThrow("another account");
    expect(h.sent).toEqual([]);
  });

  it("waits for no relay when the new version goes everywhere the old one was", async () => {
    h.silent = PUBLIC;
    await save([secret], spaceHere);
    expect(sentKinds()).toEqual([31683]);

    h.asked = [];
    await save([secret], everyone);
    await save([open], everyone);
    // A new one has no earlier version.
    await publishFor(onlyMe, [], [], undefined, {}, async () => {});
    expect(h.asked).toEqual([]);
  });

  it("deletes with the next edit what an earlier one missed, and says so when it can't", async () => {
    h.stored[PUBLIC] = [copy("old-secret", secret)];
    await save([secret], onlyMe);
    await vi.waitFor(() => expect(deletions()).toEqual([[["old-secret"], [PUBLIC]]]));

    h.refused = 5;
    await save([secret], onlyMe);
    const said = () => store.getState().notifications.notifications;
    await vi.waitFor(() => expect(said()).toHaveLength(1));
    expect(said()[0]).toMatchObject({
      title: "An earlier version of “secret” may still be online",
      contextId: secret.addressableId,
    });
    expect(sentKinds().filter((kind) => kind === 31683)).toHaveLength(2);
  });

  describe("with a relay that doesn't answer", () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
    afterEach(() => void vi.useRealTimers());

    it("takes five seconds, and tells it to delete what it was sent", async () => {
      h.silent = PUBLIC;
      await putEvents([copy("old-open", open)]);
      const saved = save([open], onlyMe);
      await vi.advanceTimersByTimeAsync(4_900);
      expect(h.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      await saved;
      expect(deletions()).toEqual([[["old-open"], [PUBLIC]]]);
    });
  });

  describe("by a project with a key of its own", () => {
    const KEY = "d".repeat(64);
    const shared = makeTrack(KEY, "shared", { visibility: "private" });
    const signer = {
      getPublicKey: async () => KEY,
      signEvent: async (unsigned: UnsignedEvent) => ({ ...unsigned, id: `by-key-${h.nextId++}`, sig: "sig" }),
    } as EventSigner;
    const profile: NostrEvent = { ...copy("profile", shared), kind: 0, tags: [] };

    it("asks other relays for that key only once something of it was public", async () => {
      await save([shared], onlyMe, undefined, signer);
      await signDeletion([shared], [APP_RELAY], [], { signer });
      await vi.waitFor(() => expect(h.asked).toHaveLength(2));
      expect(h.asked.map((q) => [q.filters[0].kinds, q.relayUrls])).toEqual([
        [[0], [APP_RELAY]],
        [[0], [APP_RELAY]],
      ]);

      // Its key has a profile, which a project gets when it is published.
      h.stored = { [APP_RELAY]: [profile], [PUBLIC]: [copy("old-shared", shared)] };
      await save([shared], onlyMe, undefined, signer);
      await vi.waitFor(() => expect(deletions()).toEqual([[["old-shared"], [PUBLIC]]]));
    });

    it("knows that by itself from a public version it has", async () => {
      await save([{ ...shared, visibility: "public" }], onlyMe, undefined, signer);
      expect(askedRelays().sort()).toEqual([HOST, OTHER, PUBLIC]);

      h.asked = [];
      store.dispatch(setHeldProjectKeys({ [KEY]: `33123:${KEY}:project` }));
      await putEvents([copy("old-shared", shared)]);
      await save([shared], onlyMe, undefined, signer);
      await vi.waitFor(() => expect(askedRelays().sort()).toEqual([HOST, OTHER, PUBLIC]));
    });
  });
});
