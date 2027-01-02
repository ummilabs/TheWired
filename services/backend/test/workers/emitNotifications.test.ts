/**
 * emitNotifications end-to-end through processEvent: real signed events, the
 * real preference gate, real queue rows. Covers the reply/mention/chat/dm
 * paths on the own relay, graceful degradation when relay.events has no row
 * for a parent, the h_tag publicness gate on reaction previews, wrap replay
 * dedupe, typing wraps never queueing, and that an external-relay context
 * never queues anything.
 *
 * Harness TRUNCATEs app.* between tests. Needs Postgres `thewired_test`.
 * relay.events is NOT truncated — rows seeded here use file-unique ids and
 * are deleted in afterAll. Redis is ioredis-mock.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { finalizeEvent } from "nostr-tools";
import { eq } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { spaceChannels } from "../../src/db/schema/channels.js";
import { spaceMembers, memberRoles } from "../../src/db/schema/members.js";
import { spaceRoles, rolePermissions, channelOverrides } from "../../src/db/schema/permissions.js";
import { notificationPreferences } from "../../src/db/schema/notifications.js";
import { notificationQueue } from "../../src/db/schema/notifications.js";
import { processEvent, type IngestContext, type NostrEvent } from "../../src/workers/ingestHandlers.js";
import { profileCacheService } from "../../src/services/profileCacheService.js";
import { pushService } from "../../src/services/pushService.js";
import { getRedis } from "../../src/lib/redis.js";
import { bans } from "../../src/db/schema/moderation.js";
import { ensureRelayEventsTable, insertRelayEvent } from "../helpers/relayEvents.js";
import { LUNA, MARCUS, SAGE, JAYDEE } from "../helpers/testUsers.js";
import { invoiceForSats } from "../helpers/bolt11.js";
import { givePhone } from "../helpers/pushTargets.js";
import { config } from "../../src/config.js";

const own: IngestContext = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };
const ext: IngestContext = {
  relayUrl: "wss://ext",
  isOwnRelay: false,
  allowedSpaceIds: new Set(["emit-space"]),
};

const SPACE = "emit-space";
const seededRelayIds: string[] = [];

function signed(
  secretKey: Uint8Array,
  over: { kind: number; tags?: string[][]; content?: string },
): NostrEvent {
  return finalizeEvent(
    {
      kind: over.kind,
      created_at: Math.floor(Date.now() / 1000),
      tags: over.tags ?? [],
      content: over.content ?? "",
    },
    secretKey,
  ) as NostrEvent;
}

/** Seed a relay.events row the parent/preview lookup can hit. */
async function seedRelayRow(row: {
  pubkey: string;
  content: string;
  hTag?: string;
  kind?: number;
  tags?: string[][];
}): Promise<string> {
  await ensureRelayEventsTable();
  const id = createHash("sha256").update(`emit-notif:${randomUUID()}`).digest("hex");
  await db.execute(
    sql`INSERT INTO relay.events (id, pubkey, kind, tags, content, created_at, sig, h_tag, h_tags)
        VALUES (${id}, ${row.pubkey}, ${row.kind ?? 1}, ${JSON.stringify(row.tags ?? [])}::jsonb, ${row.content},
                ${Math.floor(Date.now() / 1000)}, ${"0".repeat(128)},
                ${row.hTag ?? null},
                ${row.hTag ? sql`ARRAY[${row.hTag}]::text[]` : sql`'{}'::text[]`})`,
  );
  seededRelayIds.push(id);
  return id;
}

const rowsFor = (pubkey: string) =>
  db.select().from(notificationQueue).where(eq(notificationQueue.pubkey, pubkey));

beforeEach(async () => {
  // The redis mock is shared across tests in this file; clear the notif keys.
  const redis = getRedis();
  const keys = await redis.keys("notif:*");
  if (keys.length > 0) await redis.del(...keys);
});

afterAll(async () => {
  for (const id of seededRelayIds) {
    await db.execute(sql`DELETE FROM relay.events WHERE id = ${id}`);
  }
});

describe("kind 1 through processEvent (own relay)", () => {
  beforeEach(() => givePhone(LUNA.pubkey));

  it("a name of any length is cut before it reaches a title", async () => {
    await profileCacheService.upsert({
      pubkey: MARCUS.pubkey,
      createdAt: Math.floor(Date.now() / 1000),
      content: JSON.stringify({ name: "m".repeat(5000) }),
    });
    await processEvent(signed(MARCUS.secretKey, { kind: 1, tags: [["p", LUNA.pubkey]], content: "hi" }), own);
    const [row] = await rowsFor(LUNA.pubkey);
    expect(row.title.length).toBeLessThan(90);
    expect(row.title).toMatch(/^m+… mentioned you$/);
  });

  it("an event the relay replays after a reconnect is pushed once, not again", async () => {
    // The ingester resubscribes from its cursor on every reconnect and
    // restart; the newest events come back. Seen live: one mention, two
    // pushes — the second 40 minutes later, when the backend restarted.
    const note = signed(MARCUS.secretKey, { kind: 1, tags: [["p", LUNA.pubkey]], content: "tagging you" });
    await processEvent(note, own);
    await processEvent(note, own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
    // A like of Luna's note, replayed: the same.
    const noteId = await seedRelayRow({ pubkey: LUNA.pubkey, content: "mine" });
    const like = signed(MARCUS.secretKey, { kind: 7, tags: [["e", noteId], ["p", LUNA.pubkey]], content: "+" });
    await processEvent(like, own);
    await processEvent(like, own);
    expect((await rowsFor(LUNA.pubkey)).filter((r) => r.type === "reaction")).toHaveLength(1);
    // A different note from the same person still pushes.
    await processEvent(signed(MARCUS.secretKey, { kind: 1, tags: [["p", LUNA.pubkey]], content: "and again" }), own);
    expect((await rowsFor(LUNA.pubkey)).filter((r) => r.type === "mention")).toHaveLength(2);
  });

  it("tagging someone with no phone and no browser queues nothing", async () => {
    // Most people a note tags never installed anything, and each row for
    // them was read back and retired by the dispatcher.
    const note = signed(MARCUS.secretKey, {
      kind: 1,
      tags: [["p", SAGE.pubkey], ["p", LUNA.pubkey]],
      content: "hello both",
    });
    await processEvent(note, own);
    expect(await rowsFor(SAGE.pubkey)).toHaveLength(0);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
    // The day they register, the next tag reaches them at once.
    await givePhone(SAGE.pubkey);
    await processEvent(
      signed(MARCUS.secretKey, { kind: 1, tags: [["p", SAGE.pubkey]], content: "welcome" }),
      own,
    );
    expect(await rowsFor(SAGE.pubkey)).toHaveLength(1);
  });

  it("degrades to a mention when the parent is not in relay.events, without throwing", async () => {
    const reply = signed(MARCUS.secretKey, {
      kind: 1,
      tags: [["e", "f".repeat(64), "", "root"], ["p", LUNA.pubkey]],
      content: "nice one",
    });
    await processEvent(reply, own);

    const rows = await rowsFor(LUNA.pubkey);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "mention", body: "nice one", url: `soot://note/${reply.id}` });
  });

  it("detects a reply when the parent row exists and is authored by the recipient", async () => {
    const parentId = await seedRelayRow({ pubkey: LUNA.pubkey, content: "my note" });
    const reply = signed(MARCUS.secretKey, {
      kind: 1,
      tags: [["e", parentId, "", "root"], ["p", LUNA.pubkey]],
      content: "agreed",
    });
    await processEvent(reply, own);

    const rows = await rowsFor(LUNA.pubkey);
    expect(rows).toHaveLength(1);
    // The reply itself: its thread shows the note it answers above it.
    expect(rows[0]).toMatchObject({ type: "reply", url: `soot://note/${reply.id}` });
  });
});

describe("a post an operator took down and put back", () => {
  it("isn't announced a second time", async () => {
    await givePhone(LUNA.pubkey);
    await ensureRelayEventsTable();
    const mention = signed(MARCUS.secretKey, { kind: 1, tags: [["p", LUNA.pubkey]], content: "you should hear this" });
    await processEvent(mention, own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);

    // Removed, then restored: the relay serves the same event to the ingester again.
    await db.execute(
      sql`INSERT INTO relay.tombstones (event_id, pubkey, kind, event, removed_by, restored_at)
          VALUES (${mention.id}, ${mention.pubkey}, 1, ${JSON.stringify(mention)}::jsonb, 'admin', NOW())`,
    );
    try {
      await processEvent(mention, own);
      expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
    } finally {
      await db.execute(sql`DELETE FROM relay.tombstones WHERE event_id = ${mention.id}`);
    }
  });
});

describe("kind 7 preview gate (own relay)", () => {
  beforeEach(() => givePhone(LUNA.pubkey));

  it("previews a PUBLIC target for its author, but never an h-tagged one", async () => {
    const publicId = await seedRelayRow({ pubkey: LUNA.pubkey, content: "public words" });
    const spaceScopedId = await seedRelayRow({ pubkey: LUNA.pubkey, content: "private space words", hTag: SPACE });

    await processEvent(
      signed(MARCUS.secretKey, { kind: 7, tags: [["e", publicId], ["p", LUNA.pubkey]], content: "+" }),
      own,
    );
    await processEvent(
      signed(MARCUS.secretKey, { kind: 7, tags: [["e", spaceScopedId], ["p", LUNA.pubkey]], content: "+" }),
      own,
    );

    const rows = await rowsFor(LUNA.pubkey);
    expect(rows).toHaveLength(2);
    const byUrl = Object.fromEntries(rows.map((r) => [r.url, r]));
    expect(byUrl[`soot://note/${publicId}`].body).toBe("public words");
    // The h-tagged row's author still gets the push — but content-free.
    expect(byUrl[`soot://note/${spaceScopedId}`].body).toBe("");
    expect(JSON.stringify(rows)).not.toContain("private space words");
  });
});

describe("kind 7 on a space message through processEvent", () => {
  // Luna wrote in the space; Marcus reacts. The push opens the channel at
  // her message.
  beforeEach(async () => {
    await db.insert(spaces).values({ id: SPACE, name: "neon dungeon", hostRelay: "wss://relay.test", createdAt: Date.now() });
    await db.insert(spaceMembers).values([MARCUS, LUNA, SAGE].map((u) => ({ spaceId: SPACE, pubkey: u.pubkey })));
    await db.insert(spaceChannels).values([
      { id: "general", spaceId: SPACE, type: "chat", label: "#general", position: 0, isDefault: true },
      { id: "bars", spaceId: SPACE, type: "chat", label: "#bars", position: 1, isDefault: false },
    ]);
    await givePhone(LUNA.pubkey, SAGE.pubkey);
  });

  const message = (tags: string[][], kind = 9) =>
    seedRelayRow({ pubkey: LUNA.pubkey, content: "doors at ten", hTag: SPACE, kind, tags: [["h", SPACE], ...tags] });
  const react = (target: string, extra: string[][] = []) =>
    signed(MARCUS.secretKey, { kind: 7, tags: [["e", target], ["p", LUNA.pubkey], ["k", "9"], ["h", SPACE], ...extra], content: "🔥" });

  it("links the message's own channel, at the message", async () => {
    const id = await message([["channel", "bars"]]);
    await processEvent(react(id), own);
    const rows = await rowsFor(LUNA.pubkey);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "reaction", body: "", url: `soot://space/${SPACE}/channel/bars?m=${id}` });
    expect(JSON.stringify(rows)).not.toContain("doors at ten");
  });

  it("an untagged message is in the space's default chat channel", async () => {
    const id = await message([]);
    await processEvent(react(id), own);
    expect((await rowsFor(LUNA.pubkey))[0].url).toBe(`soot://space/${SPACE}/channel/general?m=${id}`);
  });

  it("a message we do not hold links the space", async () => {
    await processEvent(react("f".repeat(64)), own);
    expect((await rowsFor(LUNA.pubkey))[0].url).toBe(`soot://space/${SPACE}`);
  });

  it("a reaction that names this space on a message from another one never carries that message's channel", async () => {
    const elsewhere = await seedRelayRow({
      pubkey: LUNA.pubkey,
      content: "other room",
      hTag: "another-space",
      kind: 9,
      tags: [["h", "another-space"], ["channel", "secret-room"]],
    });
    await processEvent(react(elsewhere), own);
    // Today the gate drops it outright; if it ever lets it through, the link is the space.
    for (const row of await rowsFor(LUNA.pubkey)) expect(row.url).toBe(`soot://space/${SPACE}`);
    expect(JSON.stringify(await rowsFor(LUNA.pubkey))).not.toContain("secret-room");
  });

  it("someone the reaction names who did not write the message gets the space, not the channel", async () => {
    const id = await message([["channel", "bars"]]);
    await processEvent(react(id, [["p", SAGE.pubkey]]), own);
    expect((await rowsFor(LUNA.pubkey))[0].url).toBe(`soot://space/${SPACE}/channel/bars?m=${id}`);
    const sage = await rowsFor(SAGE.pubkey);
    for (const row of sage) expect(row.url).toBe(`soot://space/${SPACE}`);
  });

  it("a reaction to a note posted into the space opens the note, whatever the reaction says it is", async () => {
    const id = await message([], 1);
    await processEvent(react(id), own);
    const [row] = await rowsFor(LUNA.pubkey);
    expect(row).toMatchObject({ body: "", url: `soot://note/${id}` });
    expect(row.title).toContain("to your note in neon dungeon");
  });
});

describe("the recipient's mute list", () => {
  /** What the relay holds after LUNA published a mute list. */
  async function lunaMutes(tags: string[][]) {
    await ensureRelayEventsTable();
    const list = signed(LUNA.secretKey, { kind: 10000, tags });
    await insertRelayEvent(list);
  }
  // relay.events outlives a test: a list left behind would mute the next one.
  afterEach(() => db.execute(sql`DELETE FROM relay.events WHERE kind = 10000 AND pubkey = ${LUNA.pubkey}`));

  it("a muted person's reply, mention, like and repost push nothing; everyone else hears as before", async () => {
    await givePhone(LUNA.pubkey, SAGE.pubkey);
    const note = await seedRelayRow({ pubkey: LUNA.pubkey, content: "listening party friday" });
    await lunaMutes([["p", MARCUS.pubkey]]);
    await db.insert(notificationPreferences).values({ pubkey: LUNA.pubkey, reposts: true });
    const both = [["p", LUNA.pubkey], ["p", SAGE.pubkey]];
    await processEvent(signed(MARCUS.secretKey, { kind: 1, tags: both, content: "hey you two" }), own);
    await processEvent(signed(MARCUS.secretKey, { kind: 1, tags: [["e", note, "", "root"], ["p", LUNA.pubkey]], content: "hm" }), own);
    await processEvent(signed(MARCUS.secretKey, { kind: 7, tags: [["e", note], ["p", LUNA.pubkey]], content: "+" }), own);
    await processEvent(signed(MARCUS.secretKey, { kind: 6, tags: [["e", note], ["p", LUNA.pubkey]] }), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
    expect(await rowsFor(SAGE.pubkey)).toHaveLength(1);
    // Someone she did not mute.
    await processEvent(signed(SAGE.secretKey, { kind: 7, tags: [["e", note], ["p", LUNA.pubkey]], content: "+" }), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
  });

  it("a muted thread and a muted word hold back anyone's note about them", async () => {
    await givePhone(LUNA.pubkey);
    const loud = await seedRelayRow({ pubkey: SAGE.pubkey, content: "the long thread" });
    await lunaMutes([["e", loud], ["word", "airdrop"]]);
    await processEvent(signed(MARCUS.secretKey, { kind: 1, tags: [["e", loud, "", "root"], ["p", LUNA.pubkey]], content: "still going" }), own);
    await processEvent(signed(MARCUS.secretKey, { kind: 1, tags: [["p", LUNA.pubkey]], content: "Airdrop for you" }), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
    await processEvent(signed(MARCUS.secretKey, { kind: 1, tags: [["p", LUNA.pubkey]], content: "lunch?" }), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
  });

  it("a muted thread holds back what names it in a q tag: a quote, a chat reply", async () => {
    await givePhone(LUNA.pubkey);
    const loud = await seedRelayRow({ pubkey: SAGE.pubkey, content: "the long thread" });
    await lunaMutes([["e", loud]]);
    await processEvent(signed(MARCUS.secretKey, { kind: 1, tags: [["q", loud], ["p", LUNA.pubkey]], content: "look" }), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
  });

  it("a zap is held back by who paid, not by the wallet that signed the receipt", async () => {
    await givePhone(LUNA.pubkey);
    const zap = (payer: { secretKey: Uint8Array }) =>
      signed(JAYDEE.secretKey, {
        kind: 9735,
        tags: [
          ["p", LUNA.pubkey],
          ["bolt11", invoiceForSats(21)],
          ["description", JSON.stringify(signed(payer.secretKey, { kind: 9734, tags: [["p", LUNA.pubkey], ["amount", "21000"]] }))],
        ],
      });
    await lunaMutes([["p", MARCUS.pubkey]]);
    await processEvent(zap(MARCUS), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
    await processEvent(zap(SAGE), own);
    expect((await rowsFor(LUNA.pubkey)).map((r) => r.type)).toEqual(["zap"]);
  });

  it("a muted word in a zap's comment holds the zap back: the push would print it", async () => {
    await givePhone(LUNA.pubkey);
    const zap = (comment: string) => {
      const request = signed(MARCUS.secretKey, {
        kind: 9734, tags: [["p", LUNA.pubkey], ["amount", "21000"]], content: comment,
      });
      return signed(JAYDEE.secretKey, {
        kind: 9735,
        tags: [["p", LUNA.pubkey], ["bolt11", invoiceForSats(21)], ["description", JSON.stringify(request)]],
      });
    };
    await lunaMutes([["word", "airdrop"]]);
    await processEvent(zap("claim your Airdrop"), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
    await processEvent(zap("great set"), own);
    expect((await rowsFor(LUNA.pubkey)).map((r) => r.body)).toEqual(["great set"]);
  });

  it("a dm is never held back by it: the server does not know who wrote one", async () => {
    await givePhone(LUNA.pubkey);
    const wrap = signed(MARCUS.secretKey, { kind: 1059, tags: [["p", LUNA.pubkey]], content: "opaque" });
    await lunaMutes([["p", MARCUS.pubkey]]);
    await processEvent(wrap, own);
    expect((await rowsFor(LUNA.pubkey)).map((r) => r.type)).toEqual(["dm"]);
  });
});

describe("what a like or a repost may quote", () => {
  it("never the ciphertext of a dm or a private event, even to its author", async () => {
    await givePhone(LUNA.pubkey);
    const sealed = await seedRelayRow({ pubkey: LUNA.pubkey, kind: 4, content: "c2VjcmV0?iv=abc" });
    await db.insert(notificationPreferences).values({ pubkey: LUNA.pubkey, reposts: true });
    const hidden = await seedRelayRow({
      pubkey: LUNA.pubkey, content: "not for everyone", tags: [["visibility", "private"]],
    });
    for (const kind of [7, 6]) {
      for (const id of [sealed, hidden]) {
        await processEvent(signed(MARCUS.secretKey, { kind, tags: [["e", id], ["p", LUNA.pubkey]], content: kind === 7 ? "+" : "" }), own);
      }
    }
    const rows = await rowsFor(LUNA.pubkey);
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.body === "")).toBe(true);
  });

  it("a repost of a note in a channel its author can no longer see tells them nothing", async () => {
    await db.insert(spaces).values({
      id: SPACE, name: "neon dungeon", hostRelay: "wss://relay.test", creatorPubkey: MARCUS.pubkey, createdAt: Date.now(),
    });
    await db.insert(spaceMembers).values([MARCUS, LUNA].map((u) => ({ spaceId: SPACE, pubkey: u.pubkey })));
    await givePhone(LUNA.pubkey);
    await db.insert(notificationPreferences).values({ pubkey: LUNA.pubkey, reposts: true });
    // The channel is gone: its history is closed to members.
    const note = await seedRelayRow({
      pubkey: LUNA.pubkey, content: "backstage", hTag: SPACE, tags: [["h", SPACE], ["channel", "rp-gone"]],
    });
    await processEvent(signed(MARCUS.secretKey, { kind: 6, tags: [["e", note], ["p", LUNA.pubkey]] }), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
  });
});

describe("a repost of my note", () => {
  it("is pushed only to someone whose app turned reposts on", async () => {
    await givePhone(LUNA.pubkey);
    const note = await seedRelayRow({ pubkey: LUNA.pubkey, content: "the long way home" });
    const repost = (who: { secretKey: Uint8Array }) => signed(who.secretKey, { kind: 6, tags: [["e", note], ["p", LUNA.pubkey]] });
    await processEvent(repost(MARCUS), own);
    // An app that sent its settings, without a word about reposts.
    await db.insert(notificationPreferences).values({ pubkey: LUNA.pubkey, reactions: true });
    const [prefs] = await db.select().from(notificationPreferences).where(eq(notificationPreferences.pubkey, LUNA.pubkey));
    expect(prefs.reposts).toBeNull();
    await processEvent(repost(SAGE), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);

    await db.update(notificationPreferences).set({ reposts: true }).where(eq(notificationPreferences.pubkey, LUNA.pubkey));
    await processEvent(repost(JAYDEE), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
  });
});

describe("kind 9 @everyone through processEvent", () => {
  // Marcus created the space (the creator is its admin and may ping
  // everyone); Luna, Sage and JayDee are members. JayDee has no phone.
  beforeEach(async () => {
    await db.insert(spaces).values({
      id: SPACE,
      name: "neon dungeon",
      hostRelay: "wss://relay.test",
      creatorPubkey: MARCUS.pubkey,
      createdAt: Date.now(),
    });
    await db
      .insert(spaceMembers)
      .values([MARCUS, LUNA, SAGE, JAYDEE].map((u) => ({ spaceId: SPACE, pubkey: u.pubkey })));
    // A tagged channel has to be one of the space's own to be shown to anyone.
    await db.insert(spaceChannels).values({ id: "general", spaceId: SPACE, type: "chat", label: "#general", position: 0, isDefault: true });
    await givePhone(MARCUS.pubkey, LUNA.pubkey, SAGE.pubkey);
  });

  const ping = (author: { secretKey: Uint8Array }, content = "@everyone doors at ten") =>
    signed(author.secretKey, { kind: 9, tags: [["h", SPACE], ["channel", "general"]], content });
  const allRows = () => db.select().from(notificationQueue);

  it("pushes every member who has a phone, never the author, when the author may ping everyone", async () => {
    const sent = ping(MARCUS);
    await processEvent(sent, own);
    const rows = await allRows();
    expect(rows.map((r) => r.pubkey).sort()).toEqual([LUNA.pubkey, SAGE.pubkey].sort());
    expect(rows[0]).toMatchObject({
      type: "chat",
      body: "mentioned everyone",
      // The channel, at the message.
      url: `soot://space/${SPACE}/channel/general?m=${sent.id}`,
    });
    expect(rows[0].title).toMatch(/ in neon dungeon$/);
    expect(JSON.parse(rows[0].data!)).toMatchObject({ spaceId: SPACE, everyone: true });
  });

  it("leaves out someone who is banned, even while their member row is still there", async () => {
    await db.insert(bans).values({ id: "everyone-ban", spaceId: SPACE, pubkey: LUNA.pubkey, bannedBy: MARCUS.pubkey });
    await processEvent(ping(MARCUS), own);
    expect((await allRows()).map((r) => r.pubkey)).toEqual([SAGE.pubkey]);
  });

  it("skips a member who muted the author", async () => {
    await ensureRelayEventsTable();
    await insertRelayEvent(signed(LUNA.secretKey, { kind: 10000, tags: [["p", MARCUS.pubkey]] }));
    try {
      await processEvent(ping(MARCUS), own);
      expect((await allRows()).map((r) => r.pubkey)).toEqual([SAGE.pubkey]);
    } finally {
      await db.execute(sql`DELETE FROM relay.events WHERE kind = 10000 AND pubkey = ${LUNA.pubkey}`);
    }
  });

  it("editing a message pings nobody again, by @everyone or by name", async () => {
    const original = ping(MARCUS);
    await processEvent(original, own);
    expect(await allRows()).toHaveLength(2);
    // As the desktop publishes an edit: a new kind 9 with the whole text.
    const edit = (extra: string[][] = []) =>
      signed(MARCUS.secretKey, {
        kind: 9,
        tags: [["h", SPACE], ["e", original.id, "", "edit"], ["channel", "general"], ...extra],
        content: "@everyone doors at eleven",
      });
    await processEvent(edit(), own);
    await processEvent(edit([["p", LUNA.pubkey]]), own);
    expect(await allRows()).toHaveLength(2);
    // A reply that says @everyone is a message of its own.
    await processEvent(
      signed(MARCUS.secretKey, {
        kind: 9,
        tags: [["h", SPACE], ["e", original.id, "", "reply"], ["channel", "general"]],
        content: "@everyone and bring a coat",
      }),
      own,
    );
    expect(await allRows()).toHaveLength(4);
  });

  it("an ordinary member typing @everyone pings nobody", async () => {
    // MENTION_EVERYONE is a role permission; the default member role lacks it.
    await processEvent(ping(LUNA), own);
    expect(await allRows()).toHaveLength(0);
    // Someone who was removed from the space: the same.
    await db.delete(spaceMembers).where(eq(spaceMembers.pubkey, SAGE.pubkey));
    await processEvent(ping(SAGE, "@everyone it is me again"), own);
    expect(await allRows()).toHaveLength(0);
  });

  it("respects each member's switches: @everyone off, off for this space, the space on nothing or muted", async () => {
    const prefs = (pubkey: string, over: Record<string, unknown>) =>
      db.insert(notificationPreferences).values({ pubkey, ...over });
    await prefs(LUNA.pubkey, { everyoneMutedSpaces: [SPACE] });
    await prefs(SAGE.pubkey, { everyone: false });
    await processEvent(ping(MARCUS), own);
    expect(await allRows()).toHaveLength(0);

    await db.delete(notificationPreferences);
    await prefs(LUNA.pubkey, { spaceModes: { [SPACE]: "nothing" } });
    await prefs(SAGE.pubkey, { mutedSpaces: [SPACE] });
    await processEvent(ping(MARCUS, "@everyone second call"), own);
    expect(await allRows()).toHaveLength(0);

    // "mentions only" counts an @everyone, as the in-app badge does.
    await db.delete(notificationPreferences);
    await prefs(LUNA.pubkey, { spaceModes: { [SPACE]: "mentions" } });
    await processEvent(ping(MARCUS, "@everyone last call"), own);
    expect((await allRows()).map((r) => r.pubkey).sort()).toEqual([LUNA.pubkey, SAGE.pubkey].sort());
  });

  it("a channel hidden from some members pings only those who may see it", async () => {
    await db.insert(spaceRoles).values([
      { id: "ev-admin", spaceId: SPACE, name: "Admin", position: 0, isDefault: false, isAdmin: true },
      { id: "ev-member", spaceId: SPACE, name: "Member", position: 1, isDefault: true, isAdmin: false },
      { id: "ev-staff", spaceId: SPACE, name: "Staff", position: 2, isDefault: false, isAdmin: false },
    ]);
    await db.insert(memberRoles).values({ spaceId: SPACE, pubkey: SAGE.pubkey, roleId: "ev-staff" });
    await db.insert(spaceChannels).values({ id: "ev-backstage", spaceId: SPACE, type: "chat", label: "#backstage", position: 1 });
    await db.insert(channelOverrides).values([
      { roleId: "ev-member", channelId: "ev-backstage", permission: "VIEW_CHANNEL", effect: "deny" },
      { roleId: "ev-staff", channelId: "ev-backstage", permission: "VIEW_CHANNEL", effect: "allow" },
    ]);
    const to = (channel: string) =>
      signed(MARCUS.secretKey, { kind: 9, tags: [["h", SPACE], ["channel", channel]], content: "@everyone soundcheck" });
    await processEvent(to("ev-backstage"), own);
    expect((await allRows()).map((r) => r.pubkey)).toEqual([SAGE.pubkey]);
    // A channel the space does not have (deleted): nobody.
    await db.delete(notificationQueue);
    await processEvent(to("ev-gone"), own);
    expect(await allRows()).toHaveLength(0);
  });

  it("a denial of @everyone on the default chat channel also holds for a message that leaves the channel out", async () => {
    await db.insert(spaceRoles).values([
      { id: "ev-member", spaceId: SPACE, name: "Member", position: 1, isDefault: true, isAdmin: false },
      { id: "ev-host", spaceId: SPACE, name: "Host", position: 2, isDefault: false, isAdmin: false },
    ]);
    await db.insert(memberRoles).values({ spaceId: SPACE, pubkey: LUNA.pubkey, roleId: "ev-host" });
    await db.insert(rolePermissions).values({ roleId: "ev-host", permission: "MENTION_EVERYONE" });
    const say = (tags: string[][], content: string) =>
      signed(LUNA.secretKey, { kind: 9, tags: [["h", SPACE], ...tags], content });
    await processEvent(say([], "@everyone the role allows it"), own);
    expect((await allRows()).length).toBeGreaterThan(0);

    await db.delete(notificationQueue);
    await db.insert(channelOverrides).values({
      roleId: "ev-host", channelId: "general", permission: "MENTION_EVERYONE", effect: "deny",
    });
    await processEvent(say([["channel", "general"]], "@everyone named"), own);
    await processEvent(say([], "@everyone unnamed"), own);
    await processEvent(say([["channel", ""]], "@everyone empty"), own);
    expect(await allRows()).toHaveLength(0);
  });

  it("someone tagged by name in the same message gets the personal push, not both", async () => {
    const both = signed(MARCUS.secretKey, {
      kind: 9,
      tags: [["h", SPACE], ["p", LUNA.pubkey]],
      content: "@everyone and luna especially",
    });
    await processEvent(both, own);
    const luna = await rowsFor(LUNA.pubkey);
    expect(luna).toHaveLength(1);
    expect(luna[0].body).toBe("mentioned you");
    expect((await rowsFor(SAGE.pubkey))[0].body).toBe("mentioned everyone");
  });
});

describe("kind 9 space mention through processEvent", () => {
  beforeEach(() => givePhone(LUNA.pubkey));

  it("names the sender and space on the own relay; an external relay queues nothing", async () => {
    await db.insert(spaces).values({
      id: SPACE,
      name: "neon dungeon",
      hostRelay: "wss://relay.test",
      createdAt: Date.now(),
    });
    await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: LUNA.pubkey });
    await profileCacheService.upsert({
      pubkey: MARCUS.pubkey,
      createdAt: Math.floor(Date.now() / 1000),
      content: JSON.stringify({ name: "marcus" }),
    });

    const chat = signed(MARCUS.secretKey, {
      kind: 9,
      tags: [["h", SPACE], ["p", LUNA.pubkey]],
      content: "yo luna",
    });
    await processEvent(chat, own);

    const rows = await rowsFor(LUNA.pubkey);
    expect(rows).toHaveLength(1);
    expect(rows[0].body).not.toContain("luna");
    expect(rows[0]).toMatchObject({
      type: "chat",
      title: "marcus in neon dungeon",
      body: "mentioned you",
      collapseKey: `space:${SPACE}:${LUNA.pubkey}`,
    });

    // Same event from an external relay (even one scoped to this space):
    // chat indexing may run, but notifications never do.
    await db.delete(notificationQueue).where(eq(notificationQueue.pubkey, LUNA.pubkey));
    await processEvent(chat, ext);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
  });

  // People keep mentioning someone after a ban; it must not keep buzzing them.
  it("queues nothing for someone who is not in the space, or is banned from it", async () => {
    await db.insert(spaces).values({ id: SPACE, name: "neon dungeon", hostRelay: "wss://relay.test", createdAt: Date.now() });
    const mention = (content: string) =>
      signed(MARCUS.secretKey, { kind: 9, tags: [["h", SPACE], ["p", LUNA.pubkey]], content });
    await processEvent(mention("left already"), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);

    await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: LUNA.pubkey });
    const nowS = Math.floor(Date.now() / 1000);
    // A ban counts even beside a membership row it failed to clear.
    await db.insert(bans).values({ id: "emit-ban", spaceId: SPACE, pubkey: LUNA.pubkey, bannedBy: MARCUS.pubkey, expiresAt: nowS + 3600 });
    await processEvent(mention("banned"), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);

    await db.update(bans).set({ expiresAt: nowS - 1 }).where(eq(bans.id, "emit-ban"));
    await processEvent(mention("back again"), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
  });
});

describe("space pushes and private channels", () => {
  it("a mention from a channel hidden from the recipient never queues", async () => {
    await givePhone(LUNA.pubkey);
    await db.insert(spaces).values({ id: SPACE, name: "neon dungeon", hostRelay: "wss://relay.test", createdAt: Date.now() });
    await db.insert(spaceRoles).values({ id: "emit-member", spaceId: SPACE, name: "Member", position: 1, isDefault: true, isAdmin: false });
    await db.insert(rolePermissions).values([
      { roleId: "emit-member", permission: "VIEW_CHANNEL" },
      { roleId: "emit-member", permission: "SEND_MESSAGES" },
    ]);
    for (const pk of [LUNA.pubkey, MARCUS.pubkey]) {
      await db.insert(spaceMembers).values({ spaceId: SPACE, pubkey: pk });
      await db.insert(memberRoles).values({ spaceId: SPACE, pubkey: pk, roleId: "emit-member" });
    }
    await db.insert(spaceChannels).values([
      { id: "emit-general", spaceId: SPACE, type: "chat", label: "#general", position: 0, isDefault: true },
      { id: "emit-staff", spaceId: SPACE, type: "chat", label: "#staff", position: 1 },
    ]);
    await db.insert(channelOverrides).values({ roleId: "emit-member", channelId: "emit-staff", permission: "VIEW_CHANNEL", effect: "deny" });

    let n = 0;
    const mention = (channel?: string) =>
      signed(MARCUS.secretKey, {
        kind: 9,
        tags: [["h", SPACE], ...(channel ? [["channel", channel]] : []), ["p", LUNA.pubkey]],
        content: `yo luna ${++n}`,
      });
    const reset = async () => {
      await db.delete(notificationQueue).where(eq(notificationQueue.pubkey, LUNA.pubkey));
      const keys = await getRedis().keys("notif:*");
      if (keys.length > 0) await getRedis().del(...keys);
    };

    await processEvent(mention("emit-staff"), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);

    await processEvent(mention("emit-general"), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);

    // Untagged chat belongs to the default channel.
    await reset();
    await processEvent(mention(), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);

    // A space note names no space in its push: its h tag does.
    const note = (channel: string) =>
      signed(MARCUS.secretKey, {
        kind: 1,
        tags: [["h", SPACE], ["channel", channel], ["p", LUNA.pubkey]],
        content: `a note for luna ${++n}`,
      });
    await reset();
    await processEvent(note("emit-staff"), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
    await processEvent(note("emit-general"), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);

    await reset();
    await db.insert(channelOverrides).values({ roleId: "emit-member", channelId: "emit-general", permission: "VIEW_CHANNEL", effect: "deny" });
    await processEvent(mention(), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
  });
});

describe("kind 1059 wrap through processEvent", () => {
  it("queues one content-free dm row for the recipient, and a replay never re-queues", async () => {
    await pushService.registerDevice({
      pubkey: LUNA.pubkey,
      provider: "expo",
      token: "ExponentPushToken[emitluna]",
      platform: "ios",
    });
    // Ephemeral wrap author, backdated created_at (as NIP-59 prescribes).
    const wrap = finalizeEvent(
      {
        kind: 1059,
        created_at: Math.floor(Date.now() / 1000) - 24 * 3600,
        tags: [["p", LUNA.pubkey]],
        content: "opaque-ciphertext",
      },
      MARCUS.secretKey,
    ) as NostrEvent;

    await processEvent(wrap, own);
    let rows = await rowsFor(LUNA.pubkey);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "dm", title: "soot", body: "new message", url: "soot://dm?segment=messages" });
    // Content-free: the wrap id + where to fetch it (DMPushData) — no sender,
    // no ciphertext, not the account's pubkey (the payload passes through
    // Expo/APNs/FCM); no `expiresAt` for a wrap without an expiration.
    expect(JSON.parse(rows[0].data!)).toEqual({ type: "dm", eventId: wrap.id, relay: config.publicRelayUrl });
    expect(rows[0].data).not.toContain(LUNA.pubkey);
    expect(JSON.stringify(rows[0])).not.toContain("opaque-ciphertext");
    expect(JSON.stringify(rows[0])).not.toContain(wrap.pubkey);

    // Reconnect replay (the wraps REQ looks back 2 days): same wrap id
    // again — still no second row.
    await processEvent(wrap, own);
    rows = await rowsFor(LUNA.pubkey);
    expect(rows).toHaveLength(1);

    // And from an external relay a wrap is dropped outright.
    await getRedis().del(`notif:wrap:${wrap.id}`);
    await db.delete(notificationQueue).where(eq(notificationQueue.pubkey, LUNA.pubkey));
    await processEvent(wrap, ext);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
  });

  it("never queues a self-published wrap (the relay flagged the sender's own copy)", async () => {
    await pushService.registerDevice({
      pubkey: LUNA.pubkey,
      provider: "expo",
      token: "ExponentPushToken[emitluna2]",
      platform: "ios",
    });
    const selfWrap = finalizeEvent(
      {
        kind: 1059,
        created_at: Math.floor(Date.now() / 1000) - 3600,
        tags: [["p", LUNA.pubkey]],
        content: "opaque-ciphertext",
      },
      MARCUS.secretKey,
    ) as NostrEvent;
    // The relay stored it from a socket authenticated as LUNA → self_published.
    await ensureRelayEventsTable();
    await db.execute(
      sql`INSERT INTO relay.events (id, pubkey, kind, tags, content, created_at, sig, h_tags, self_published)
          VALUES (${selfWrap.id}, ${selfWrap.pubkey}, 1059, '[]'::jsonb, '', ${selfWrap.created_at},
                  ${"0".repeat(128)}, '{}'::text[], TRUE)`,
    );
    seededRelayIds.push(selfWrap.id);

    await processEvent(selfWrap, own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);

    // A wrap the relay did NOT flag (or has no row for) still pushes.
    const inbound = finalizeEvent(
      { kind: 1059, created_at: Math.floor(Date.now() / 1000) - 60, tags: [["p", LUNA.pubkey]], content: "x" },
      MARCUS.secretKey,
    ) as NostrEvent;
    await processEvent(inbound, own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
  });

  it("a typing wrap never queues and records 'signal'; the message right after it still pushes", async () => {
    await pushService.registerDevice({
      pubkey: LUNA.pubkey,
      provider: "expo",
      token: "ExponentPushToken[emitluna3]",
      platform: "ios",
    });
    const now = Math.floor(Date.now() / 1000);
    // Typing (20014): wrap expiration = created_at + 30.
    const typing = finalizeEvent(
      { kind: 1059, created_at: now, tags: [["p", LUNA.pubkey], ["expiration", String(now + 30)]], content: "t" },
      MARCUS.secretKey,
    ) as NostrEvent;
    await processEvent(typing, own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
    expect(await pushService.lastDmOutcome(LUNA.pubkey)).toMatchObject({ outcome: "signal" });
    // No wrap marker was spent on it.
    expect(await getRedis().exists(`notif:wrap:${typing.id}`)).toBe(0);

    const message = finalizeEvent(
      { kind: 1059, created_at: now - 3600, tags: [["p", LUNA.pubkey]], content: "m" },
      MARCUS.secretKey,
    ) as NostrEvent;
    await processEvent(message, own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(1);
    expect(await pushService.lastDmOutcome(LUNA.pubkey)).toMatchObject({ outcome: "queued" });

    // A call invite (+120 s) is not a signal.
    const invite = finalizeEvent(
      { kind: 1059, created_at: now, tags: [["p", LUNA.pubkey], ["expiration", String(now + 120)]], content: "c" },
      MARCUS.secretKey,
    ) as NostrEvent;
    await processEvent(invite, own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(2);
  });

  it("a wrap marked quiet never queues and records 'signal'; an unmarked one still pushes", async () => {
    await pushService.registerDevice({
      pubkey: LUNA.pubkey,
      provider: "expo",
      token: "ExponentPushToken[emitluna4]",
      platform: "ios",
    });
    const now = Math.floor(Date.now() / 1000);
    const wrap = (content: string, ...tags: string[][]) =>
      finalizeEvent(
        { kind: 1059, created_at: now - 3600, tags: [["p", LUNA.pubkey], ...tags], content },
        MARCUS.secretKey,
      ) as NostrEvent;
    const week = ["expiration", String(now + 7 * 86_400)];

    // A receipt (20015, +7 d) from a sender that marks it.
    const receipt = wrap("r", week, ["quiet"]);
    await processEvent(receipt, own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);
    expect(await pushService.lastDmOutcome(LUNA.pubkey)).toMatchObject({ outcome: "signal" });
    // Nothing was spent on it: no once-per-wrap marker, so no state to expire.
    expect(await getRedis().exists(`notif:wrap:${receipt.id}`)).toBe(0);

    // An edit / delete / un-react: no expiration, only the mark.
    await processEvent(wrap("e", ["quiet"]), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(0);

    // The message behind them queues, and is the newest decision.
    const message = wrap("m");
    await processEvent(message, own);
    const rows = await rowsFor(LUNA.pubkey);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].data!)).toMatchObject({ type: "dm", eventId: message.id });
    expect(await pushService.lastDmOutcome(LUNA.pubkey)).toMatchObject({ outcome: "queued" });

    // The same receipt from a sender that does not mark (an older app) still
    // pushes: the phone discards it, as before the mark existed.
    await processEvent(wrap("r2", week), own);
    expect(await rowsFor(LUNA.pubkey)).toHaveLength(2);
  });

  it("stamps ingest:lastwrap for every own-relay wrap, not for an external relay's", async () => {
    await getRedis().del("ingest:lastwrap");
    const wrap = finalizeEvent(
      { kind: 1059, created_at: Math.floor(Date.now() / 1000) - 60, tags: [["p", LUNA.pubkey]], content: "x" },
      MARCUS.secretKey,
    ) as NostrEvent;
    await processEvent(wrap, ext);
    expect(await pushService.lastWrapIngestedAt()).toBeNull();
    const before = Date.now();
    await processEvent(wrap, own); // no device: nothing queues, the stamp still lands
    const at = await pushService.lastWrapIngestedAt();
    expect(at).not.toBeNull();
    expect(at!).toBeGreaterThanOrEqual(before);
    expect(await pushService.lastDmOutcome(LUNA.pubkey)).toMatchObject({ outcome: "no-devices" });
    await getRedis().del("ingest:lastwrap");
  });
});
