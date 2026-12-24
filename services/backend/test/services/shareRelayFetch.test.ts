/**
 * Fetch-on-miss (services/share/relayFetch.ts): a share link for an event this
 * server never saw is looked up on the allowlisted public relays. Only those
 * relays are dialed, the answer must verify and pass the public gate, a
 * deletion on the relay wins, and nothing this server keeps private or
 * deleted is ever looked up elsewhere.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";
import { sql } from "drizzle-orm";
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { config } from "../../src/config.js";
import { db } from "../../src/db/connection.js";
import { stopgapsGiven } from "../../src/lib/stopgap.js";
import { CACHE_BYTES, __clearRelayFetchCache, fetchPublicFromRelays, relaysFor } from "../../src/services/share/relayFetch.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { withFailingQuery } from "../helpers/failingQuery.js";
import type { PublicEvent } from "../../src/services/publicEvents.js";
import { ensureRelayEventsTable, insertRelayEvent, deleteRelayEventsByPubkey } from "../helpers/relayEvents.js";

const SK = generateSecretKey();
const PK = getPublicKey(SK);
const now = () => Math.floor(Date.now() / 1000);
let n = 0;
const mk = (kind: number, tags: string[][], content: string, sk = SK, createdAt = now() - 100 + ++n): PublicEvent =>
  finalizeEvent({ kind, tags, content, created_at: createdAt }, sk) as unknown as PublicEvent;

interface FakeRelay {
  url: string;
  events: PublicEvent[];
  reqs: number;
  filters: Array<Record<string, unknown>>;
  silent: boolean;
  /** Leave this many REQs without an answer, then answer again. */
  ignoreNext: number;
  /** Answer a REQ that asks for kind 5s with CLOSED instead of EOSE. */
  refuseDeletions: boolean;
  close(): Promise<void>;
}

/** A tiny relay: answers REQ with matching stored events, then EOSE. */
async function fakeRelay(): Promise<FakeRelay> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const relay: FakeRelay = {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    events: [],
    reqs: 0,
    filters: [],
    silent: false,
    ignoreNext: 0,
    refuseDeletions: false,
    close: () => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }),
  };
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg[0] !== "REQ") return;
      relay.reqs += 1;
      if (relay.silent) return;
      if (relay.ignoreNext > 0) {
        relay.ignoreNext -= 1;
        return;
      }
      const [, sub, ...filters] = msg as [string, string, ...Array<Record<string, unknown>>];
      relay.filters.push(...filters);
      if (relay.refuseDeletions && filters.some((f) => Array.isArray(f.kinds) && (f.kinds as number[]).includes(5))) {
        ws.send(JSON.stringify(["CLOSED", sub, "restricted: not today"]));
        return;
      }
      for (const ev of relay.events) {
        const hit = filters.some((f) => {
          if (Array.isArray(f.ids) && !f.ids.includes(ev.id)) return false;
          if (Array.isArray(f.kinds) && !f.kinds.includes(ev.kind)) return false;
          if (Array.isArray(f.authors) && !f.authors.includes(ev.pubkey)) return false;
          for (const key of ["#e", "#a", "#d"]) {
            const want = f[key] as string[] | undefined;
            if (want && !ev.tags.some((t) => t[0] === key[1] && want.includes(t[1]))) return false;
          }
          return true;
        });
        if (hit) ws.send(JSON.stringify(["EVENT", sub, ev]));
      }
      ws.send(JSON.stringify(["EOSE", sub]));
    });
  });
  return relay;
}

let server: FastifyInstance;
let relay: FakeRelay;
let stranger: FakeRelay;
const saved = { on: config.shareFetchOnMiss, relays: config.shareFetchRelays };
const cfg = config as { shareFetchOnMiss: boolean; shareFetchRelays: string[] };

beforeAll(async () => {
  server = await buildTestServer();
  await ensureRelayEventsTable();
  relay = await fakeRelay();
  stranger = await fakeRelay();
  cfg.shareFetchOnMiss = true;
  cfg.shareFetchRelays = [relay.url];
});

beforeEach(() => {
  __clearRelayFetchCache();
  relay.events = [];
  relay.reqs = 0;
  relay.filters = [];
  relay.silent = false;
  relay.ignoreNext = 0;
  relay.refuseDeletions = false;
  stranger.reqs = 0;
});

afterAll(async () => {
  cfg.shareFetchOnMiss = saved.on;
  cfg.shareFetchRelays = saved.relays;
  await deleteRelayEventsByPubkey([PK]);
  await relay.close();
  await stranger.close();
  await closeTestServer();
});

const page = (url: string) => server.inject({ method: "GET", url, headers: { "user-agent": "iPhone" } });
const missing = async () => (await page(`/e/${nip19.neventEncode({ id: "0".repeat(64) })}`)).payload;

describe("relaysFor", () => {
  const list = ["wss://one.example", "wss://two.example/", "wss://three.example", "wss://four.example"];
  const withList = <T>(fn: () => T): T => {
    const before = cfg.shareFetchRelays;
    cfg.shareFetchRelays = list;
    try {
      return fn();
    } finally {
      cfg.shareFetchRelays = before;
    }
  };

  it("puts hinted relays first, and only ones on the allowlist", () => {
    withList(() => {
      expect(relaysFor(["wss://four.example"])).toEqual(["wss://four.example", "wss://one.example", "wss://two.example"]);
      // Written another way, it is still the same relay.
      expect(relaysFor([" WSS://Four.Example// "])[0]).toBe("wss://four.example");
      expect(relaysFor(["wss://elsewhere.example"])).toEqual(relaysFor([]));
    });
  });

  it("reads a hint in linear time, and ignores one too long to be a relay", () => {
    withList(() => {
      const started = performance.now();
      expect(relaysFor([`wss://a${"/".repeat(100_000)}a`])).toEqual(relaysFor([]));
      expect(performance.now() - started).toBeLessThan(1_500);
      expect(relaysFor([`wss://four.example${"/".repeat(100_000)}`])).toEqual(relaysFor([]));
    });
  });
});

describe("fetch-on-miss", () => {
  it("renders a public note found on an allowlisted relay, and caches it", async () => {
    const ev = mk(1, [], "found elsewhere");
    relay.events.push(ev);
    const html = (await page(`/e/${nip19.neventEncode({ id: ev.id, relays: [stranger.url] })}`)).payload;
    expect(html).toContain("found elsewhere");
    // The event, then (its author now known) the author's deletions.
    expect(relay.reqs).toBe(2);
    // A hint that isn't on the allowlist is never dialed.
    expect(stranger.reqs).toBe(0);
    await page(`/e/${nip19.noteEncode(ev.id)}`);
    expect(relay.reqs).toBe(2);
  });

  it("finds an addressable event by naddr", async () => {
    const ev = mk(30023, [["d", "remote-article"], ["title", "Remote article"]], "Body.");
    relay.events.push(ev);
    const html = (await page(`/e/${nip19.naddrEncode({ kind: 30023, pubkey: PK, identifier: "remote-article" })}`)).payload;
    expect(html).toContain("<h1>Remote article</h1>");
  });

  it("refuses what fails the gate, a deleted event and a bad signature", async () => {
    const generic = await missing();
    const spaced = mk(1, [["h", "space"]], "space words");
    const dm = mk(4, [], "dm words");
    const deleted = mk(1, [], "deleted words");
    const forged = { ...mk(1, [], "honest"), content: "forged words" };
    relay.events.push(spaced, dm, deleted, mk(5, [["e", deleted.id]], ""), forged);
    for (const ev of [spaced, dm, deleted, forged]) {
      const html = (await page(`/e/${nip19.neventEncode({ id: ev.id })}`)).payload;
      expect(html).toBe(generic);
      expect(html).not.toContain("words");
    }
  });

  it("never looks up an event this server holds, even a private one", async () => {
    const local = mk(1, [["visibility", "private"]], "kept private here");
    await insertRelayEvent(local);
    relay.events.push({ ...local });
    const html = (await page(`/e/${nip19.neventEncode({ id: local.id })}`)).payload;
    expect(html).toBe(await missing());
    expect(relay.reqs).toBe(1); // only the missing-page lookup above dialed
  });

  it("asks for deletions by the author only, so strangers' kind 5s can't crowd the real one out", async () => {
    const ev = mk(1, [], "deleted by its author");
    const strangerSk = generateSecretKey();
    const strangerDeletes = Array.from({ length: 12 }, () =>
      finalizeEvent({ kind: 5, tags: [["e", ev.id]], content: "", created_at: now() }, strangerSk) as unknown as PublicEvent,
    );
    relay.events.push(ev, mk(5, [["e", ev.id]], ""), ...strangerDeletes);
    // No author in the link: the author's deletions are asked for once the event is in.
    const html = (await page(`/e/${nip19.neventEncode({ id: ev.id })}`)).payload;
    expect(html).toBe(await missing());
    const deletionFilters = relay.filters.filter((f) => Array.isArray(f.kinds) && (f.kinds as number[]).includes(5));
    expect(deletionFilters.length).toBeGreaterThan(0);
    for (const f of deletionFilters) expect(f.authors).toEqual([PK]);
  });

  it("a deletion held only by a relay that dropped the note still hides it, whatever the link names", async () => {
    const ev = mk(1, [], "deleted on the other relay");
    const other = await fakeRelay();
    cfg.shareFetchRelays = [relay.url, other.url];
    try {
      relay.events.push(ev); // this relay never honoured the deletion
      other.events.push(mk(5, [["e", ev.id]], "")); // this one did, and dropped the note
      for (const link of [nip19.noteEncode(ev.id), nip19.neventEncode({ id: ev.id, author: PK })]) {
        const html = (await page(`/e/${link}`)).payload;
        expect(html).toBe(await missing());
        expect(html).not.toContain("deleted on the other relay");
      }
      // The relay without the note was asked for the author's deletions.
      expect(other.filters.some((f) => Array.isArray(f.authors) && (f.authors as string[]).includes(PK))).toBe(true);
    } finally {
      cfg.shareFetchRelays = [relay.url];
      await other.close();
    }
  });

  it("a relay that won't answer the deletion question counts as a deletion", async () => {
    const ev = mk(1, [], "unconfirmed");
    relay.events.push(ev);
    relay.refuseDeletions = true;
    const html = (await page(`/e/${nip19.noteEncode(ev.id)}`)).payload;
    expect(html).toBe(await missing());
    expect(html).not.toContain("unconfirmed");
  });

  it("an answer too large to read is no answer", async () => {
    const ev = mk(1, [], "deleted with thousands of others");
    const others = Array.from({ length: 4000 }, (_, i) => ["e", String(i).padStart(64, "0")]);
    relay.events.push(ev, mk(5, [["e", ev.id], ...others], ""));
    expect((await page(`/e/${nip19.noteEncode(ev.id)}`)).payload).toBe(await missing());
  });

  it("a stranger's deletion doesn't hide a note", async () => {
    const ev = mk(1, [], "still here");
    const strangerSk = generateSecretKey();
    relay.events.push(ev, finalizeEvent({ kind: 5, tags: [["e", ev.id]], content: "", created_at: now() }, strangerSk) as unknown as PublicEvent);
    expect((await page(`/e/${nip19.neventEncode({ id: ev.id, author: PK })}`)).payload).toContain("still here");
  });

  it("asks the relays about an address even when this server holds it privately, and refuses it", async () => {
    const local = mk(31683, [["d", "held-privately"], ["title", "Private demo"], ["visibility", "private"]], "");
    await insertRelayEvent(local);
    relay.events.push(mk(31683, [["d", "held-privately"], ["title", "Older public demo"]], ""));
    const html = (await page(`/music/track/${PK}/held-privately`)).payload;
    expect(html).toBe(await missing());
    expect(html).not.toContain("demo");
    // Looked up, like an address this server never saw, so the two take as long.
    expect(relay.filters.some((f) => Array.isArray(f["#d"]) && (f["#d"] as string[]).includes("held-privately"))).toBe(true);
  });

  it("refuses an address when a relay was too slow to say which version it holds", async () => {
    const track = (title: string, ago: number, extra: string[][] = []) =>
      mk(31683, [["d", "answered-late"], ["title", title], ...extra], "", SK, now() - ago);
    const other = await fakeRelay();
    cfg.shareFetchRelays = [relay.url, other.url];
    try {
      const generic = await missing();
      relay.events.push(track("Older public title", 500));
      other.events.push(track("Private title", 400, [["visibility", "private"]]));
      // Too late for the first question, in time for the one about deletions.
      other.ignoreNext = 1;
      expect((await page(`/music/track/${PK}/answered-late`)).payload).toBe(generic);
    } finally {
      cfg.shareFetchRelays = [relay.url];
      await other.close();
    }
  });

  describe("a link by id to one version of an addressable event", () => {
    const version = (slug: string, title: string, ago: number, extra: string[][] = []) =>
      mk(31683, [["d", slug], ["title", title], ...extra], "", SK, now() - ago);
    const byId = (ev: PublicEvent) => `/e/${nip19.neventEncode({ id: ev.id, author: PK, kind: ev.kind })}`;
    /** A repost, stored here, that carries `ev` in its content. */
    const repostOf = async (ev: PublicEvent) => {
      const repost = mk(16, [["e", ev.id], ["k", String(ev.kind)], ["p", PK]], JSON.stringify(ev));
      await insertRelayEvent(repost);
      return byId(repost);
    };

    it("shows nothing when the current version is private here", async () => {
      const older = version("since-private", "Older public title", 500);
      relay.events.push(older);
      await insertRelayEvent(version("since-private", "Private title", 400, [["visibility", "private"]]));
      for (const url of [byId(older), await repostOf(older)]) {
        const html = (await page(url)).payload;
        expect(html).toBe(await missing());
        expect(html).not.toContain("title</");
      }
    });

    it("shows the current version, whether it is here or on a relay", async () => {
      const olderHere = version("since-renamed", "Working title", 500);
      relay.events.push(olderHere);
      await insertRelayEvent(version("since-renamed", "Final title", 400));
      const olderThere = version("renamed-elsewhere", "Working title", 500);
      relay.events.push(olderThere, version("renamed-elsewhere", "Final title", 400));
      for (const older of [olderHere, olderThere]) {
        for (const url of [byId(older), await repostOf(older)]) {
          const html = (await page(url)).payload;
          expect(html).toContain("Final title");
          expect(html).not.toContain("Working title");
        }
      }
    });

    /** An older version stored here, and a newer one published in another app. */
    const editedElsewhere = async (slug: string) => {
      await insertRelayEvent(version(slug, "Old title", 500));
      return version(slug, "New title", 400);
    };

    it("shows the newer version when the one stored here is older", async () => {
      const newer = await editedElsewhere("edited-elsewhere");
      relay.events.push(newer);
      for (const url of [byId(newer), await repostOf(newer)]) {
        const html = (await page(url)).payload;
        expect(html).toContain("New title");
        expect(html).not.toContain("Old title");
      }
    });

    it("shows the newer version a repost carries when no relay has a newer one or a deletion", async () => {
      const newer = await editedElsewhere("only-in-the-repost");
      expect((await page(await repostOf(newer))).payload).toContain("New title");
    });

    it("shows the newer version when the relays gave an older one a moment ago", async () => {
      const [older, newer] = [version("edited-just-now", "Old title", 500), version("edited-just-now", "New title", 400)];
      relay.events = [older];
      const address = nip19.naddrEncode({ kind: 31683, pubkey: PK, identifier: "edited-just-now" });
      expect((await page(`/e/${address}`)).payload).toContain("Old title");
      relay.events = [newer];
      expect((await page(byId(newer))).payload).toContain("New title");
    });

    it("shows neither version once the newer one is private or deleted", async () => {
      const other = await fakeRelay();
      const since: Array<[string, (newer: PublicEvent, slug: string) => unknown]> = [
        ["private-elsewhere", (_, slug) => other.events.push(version(slug, "Private title", 300, [["visibility", "private"]]))],
        ["deleted-elsewhere", (_, slug) => other.events.push(mk(5, [["a", `31683:${PK}:${slug}`]], ""))],
        ["deleted-here", (newer) => insertRelayEvent(mk(5, [["e", newer.id]], ""))],
      ];
      cfg.shareFetchRelays = [relay.url, other.url];
      try {
        for (const [slug, happens] of since) {
          const newer = await editedElsewhere(slug);
          relay.events.push(newer);
          await happens(newer, slug);
          for (const url of [byId(newer), await repostOf(newer)]) {
            expect((await page(url)).payload, slug).toBe(await missing());
          }
        }
      } finally {
        cfg.shareFetchRelays = [relay.url];
        await other.close();
      }
    });

    it("shows nothing once its author has deleted the address", async () => {
      const deleted = version("since-deleted", "Deleted by address", 500);
      relay.events.push(deleted, mk(5, [["a", `31683:${PK}:since-deleted`]], ""));
      for (const url of [byId(deleted), await repostOf(deleted)]) {
        expect((await page(url)).payload).toBe(await missing());
      }
    });
  });

  it("shows nothing an account signed before it asked this server to forget it", async () => {
    const sk = generateSecretKey();
    const upto = now() - 300;
    await db.execute(
      sql`INSERT INTO relay.vanished (pubkey, vanished_upto, event_id) VALUES (${getPublicKey(sk)}, ${upto}, ${"a".repeat(64)})`,
    );
    const before = mk(1, [], "said before", sk, upto - 10);
    const track = mk(31683, [["d", "made-before"], ["title", "Made before"]], "", sk, upto - 10);
    const after = mk(1, [], "said after", sk, upto + 10);
    relay.events.push(before, track, after);
    try {
      const link = (ev: PublicEvent) => `/e/${nip19.neventEncode({ id: ev.id, author: ev.pubkey })}`;
      for (const url of [link(before), link(track), `/music/track/${track.pubkey}/made-before`]) {
        expect((await page(url)).payload, url).toBe(await missing());
      }
      expect((await page(link(after))).payload).toContain("said after");
    } finally {
      await db.execute(sql`DELETE FROM relay.vanished WHERE pubkey = ${getPublicKey(sk)}`);
    }
  });

  it("never looks up kinds the pages can't render", async () => {
    await page(`/e/${nip19.naddrEncode({ kind: 30078, pubkey: PK, identifier: "app-data" })}`);
    await page(`/e/${nip19.neventEncode({ id: "9".repeat(64), kind: 4 })}`);
    expect(relay.reqs).toBe(0);
  });

  it("gives up after the 2 s budget when a relay never answers", async () => {
    relay.silent = true;
    const started = Date.now();
    const html = (await page(`/e/${nip19.neventEncode({ id: "7".repeat(64) })}`)).payload;
    expect(Date.now() - started).toBeLessThan(3500);
    relay.silent = false;
    expect(html).toBe(await missing());
  });

  it("no answer is cached while lookups are being turned away", async () => {
    const generic = await missing();
    const ev = mk(1, [], "there all along");
    const stored = mk(1, [], "stored here");
    const held = mk(1, [["visibility", "private"]], "kept private here");
    await insertRelayEvent(stored);
    await insertRelayEvent(held);
    relay.events.push(ev);
    const link = `/e/${nip19.noteEncode(ev.id)}`;

    // As many lookups as may run at once, on a relay that doesn't answer.
    relay.silent = true;
    relay.reqs = 0;
    const waiting = Array.from({ length: 16 }, (_, i) => page(`/e/${nip19.noteEncode(String(i + 10).repeat(32))}`));
    while (relay.reqs < 16) await new Promise((r) => setTimeout(r, 10));

    // One more isn't looked up. It reads like any note that isn't there, and
    // so does a private one, header included.
    for (const url of [link, `/e/${nip19.noteEncode(held.id)}`, `/music/track/${PK}/no-such-track`]) {
      const res = await page(url);
      expect(res.payload, url).toBe(generic);
      expect(res.headers["cache-control"], url).toBe("no-store");
    }
    expect(relay.reqs).toBe(16);
    // Counted, for a page that is still being built once lookups are free again.
    const before = stopgapsGiven();
    expect(await fetchPublicFromRelays({ type: "event", id: ev.id })).toBeNull();
    expect(stopgapsGiven()).toBe(before + 1);
    const kept = await page(`/e/${nip19.noteEncode(stored.id)}`);
    expect(kept.payload).toContain("stored here");
    expect(kept.headers["cache-control"]).toBe("no-store");

    relay.silent = false;
    await Promise.all(waiting);
    // Nothing remembers the note as missing.
    const res = await page(link);
    expect(res.payload).toContain("there all along");
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
  });

  it("no answer is cached when a read here failed on the way to a relay's copy", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const note = mk(1, [], "on a relay only");
    const article = mk(30023, [["d", "reads-elsewhere"], ["title", "On a relay only"]], "Words.");
    const older = mk(30023, [["d", "edited-elsewhere-since"], ["title", "Stored here"]], "Old words.");
    const newer = mk(30023, [["d", "edited-elsewhere-since"], ["title", "On a relay only"]], "New words.");
    await insertRelayEvent(older);
    relay.events.push(note, article, newer);
    const address = nip19.naddrEncode({ kind: 30023, pubkey: PK, identifier: "reads-elsewhere" });
    try {
      for (const url of [`/e/${nip19.noteEncode(note.id)}`, `/e/${address}`, `/e/${nip19.noteEncode(newer.id)}`]) {
        await suspensionService.suspendedSet();
        const cachedFor = async () => (await page(url)).headers["cache-control"];
        const { result: usual, queries } = await withFailingQuery(0, cachedFor);
        expect(usual, url).toBe("public, max-age=300");
        for (let nth = 1; nth <= queries; nth += 1) {
          expect((await withFailingQuery(nth, cachedFor)).result, `${url}, read ${nth} of ${queries}`).toBe("no-store");
        }
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("a note already looked up is gone once its author is suspended", async () => {
    const sk = generateSecretKey();
    const ev = mk(1, [], "seen before the suspension", sk);
    relay.events.push(ev);
    const link = `/e/${nip19.noteEncode(ev.id)}`;
    expect((await page(link)).payload).toContain("seen before the suspension");
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${ev.pubkey}, 'op')`);
    suspensionService.invalidate();
    try {
      expect((await page(link)).payload).toBe(await missing());
    } finally {
      await db.execute(sql`DELETE FROM relay.suspended_pubkeys WHERE pubkey = ${ev.pubkey}`);
      suspensionService.invalidate();
    }
  });

  it("remembers what it found by size: large events push the oldest ones out", async () => {
    const find = (ev: PublicEvent) => fetchPublicFromRelays({ type: "event", id: ev.id, author: PK });
    const chars = 200_000;
    // Two bytes a character: one more than fit.
    const large = Array.from({ length: Math.floor(CACHE_BYTES / (chars * 2)) + 1 }, (_, i) => mk(1, [], `${i} `.padEnd(chars, "word ")));
    for (const ev of large) {
      relay.events = [ev];
      expect((await find(ev))?.id).toBe(ev.id);
    }
    relay.events = [];
    relay.reqs = 0;
    const latest = large[large.length - 1];
    expect((await find(latest))?.content).toBe(latest.content);
    expect(relay.reqs).toBe(0);
    expect(await find(large[0])).toBeNull();
    expect(relay.reqs).toBeGreaterThan(0);
  });
});
