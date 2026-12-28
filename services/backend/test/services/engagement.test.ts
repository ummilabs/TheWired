/**
 * Whose engagement counts, and for which post. Read from the relay's table the
 * way it stores events, so each case is a small history.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { finalizeEvent } from "nostr-tools";
import { db } from "../../src/db/connection.js";
import { readEngagement, readNewest, readSpaceZaps, readZaps } from "../../src/services/engagement.js";
import { verifyEvent } from "../../src/lib/nostr/eventVerifier.js";
import { TRENDING } from "../../src/lib/ranking/params.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import { resetRelayModeration } from "../helpers/relayEvents.js";
import { invoiceForSats } from "../helpers/bolt11.js";
import { act, people, person, stranger, zap, zapRequest, type Person } from "../helpers/people.js";

vi.mock("../../src/lib/nostr/eventVerifier.js", async (original) => {
  const real = await original<typeof import("../../src/lib/nostr/eventVerifier.js")>();
  return { ...real, verifyEvent: vi.fn(real.verifyEvent) };
});

const NOW = Math.floor(Date.now() / 1000);
const DAY = 24 * 3600;
const window = { since: NOW - DAY, now: NOW };
const KINDS = [1, 30023, 31683];

const react = (who: Person, id: string, content = "+") => act(who, 7, [["e", id]], content);
const play = (who: Person, address: string) =>
  db.execute(sql`INSERT INTO app.music_play_listeners (addressable_id, pubkey, play_count) VALUES (${address}, ${who.pubkey}, 900)`);

const nothing = { zappers: 0, sats: 0, commenters: 0, reposters: 0, reactors: 0, listeners: 0 };
async function engagementOf(id: string) {
  const posts = await readEngagement(KINDS, window);
  return posts.find((p) => p.eventId === id)?.engagement ?? nothing;
}

beforeEach(async () => {
  await db.execute(sql`DELETE FROM relay.events`);
  await resetRelayModeration();
  suspensionService.invalidate();
});
afterAll(async () => {
  await db.execute(sql`DELETE FROM relay.events`);
  await resetRelayModeration();
  suspensionService.invalidate();
});

describe("what counts for a post", () => {
  it("is every kind of thing people do with it", async () => {
    const [author, a, b, c, d, e, f] = await people(7);
    const note = await act(author, 1, [], "hello");
    await react(a, note.id);
    await act(b, 6, [["e", note.id]]);
    await act(c, 16, [["e", note.id]]);
    await act(d, 1, [["e", note.id, "", "root"]], "a reply");
    await act(e, 1111, [["E", note.id], ["e", note.id]], "a comment");
    await zap(f, note.id, { sats: 500 });
    expect(await engagementOf(note.id)).toEqual({ ...nothing, reactors: 1, reposters: 2, commenters: 2, zappers: 1, sats: 500 });

    const track = await act(author, 31683, [["d", "song"]]);
    await play(a, `31683:${author.pubkey}:song`);
    await play(b, `31683:${author.pubkey}:song`);
    expect(await engagementOf(track.id)).toEqual({ ...nothing, listeners: 2 });
  });

  it("is people, however often one of them does it", async () => {
    const [author, fan] = await people(2);
    const note = await act(author, 1);
    for (const emoji of ["🔥", "🖤", "😭", "+"]) await react(fan, note.id, emoji);
    for (let i = 0; i < 4; i++) await act(fan, 1, [["e", note.id, "", "root"]], `reply ${i}`);
    for (let i = 0; i < 4; i++) await zap(fan, note.id, { at: NOW - 100 - i, sats: 1 });
    expect(await engagementOf(note.id)).toEqual({ ...nothing, reactors: 1, commenters: 1, zappers: 1, sats: 4 });
  });

  it("is not what the author does with it, nor a downvote", async () => {
    const [author, critic] = await people(2);
    const note = await act(author, 1);
    await react(author, note.id);
    await act(author, 1, [["e", note.id, "", "root"]], "one more thing");
    await zap(author, note.id);
    await react(critic, note.id, "-");
    expect(await engagementOf(note.id)).toEqual(nothing);
  });

  it("is not what accounts made for the occasion do, nor suspended ones", async () => {
    const [author, suspended, back] = await people(3);
    const note = await act(author, 1);
    for (let i = 0; i < 5; i++) {
      const sock = stranger();
      // The dates it gives its own events say nothing.
      await act(sock, 1, [], "I have been here for years", NOW - 900 * DAY);
      await react(sock, note.id);
      await zap(sock, note.id);
      await play(sock, note.id);
    }
    await react(suspended, note.id);
    await zap(suspended, note.id);
    await react(back, note.id);
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${suspended.pubkey}, 'test')`);
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by, lifted_at) VALUES (${back.pubkey}, 'test', NOW())`);
    suspensionService.invalidate();
    expect(await engagementOf(note.id)).toEqual({ ...nothing, reactors: 1 });
  });

  it("is what happened in the last day, however old the post is", async () => {
    const [author, a, b] = await people(3);
    const note = await act(author, 1, [], "", NOW - 300 * DAY);
    await act(a, 7, [["e", note.id]], "+", NOW - 2 * DAY);
    await act(b, 7, [["e", note.id]], "+", NOW - DAY / 2);
    await act(a, 6, [["e", note.id]], "", NOW + DAY);
    await db.execute(sql`INSERT INTO app.music_play_listeners (addressable_id, pubkey, last_played_at) VALUES (${note.id}, ${a.pubkey}, NOW() - INTERVAL '2 days')`);
    expect(await engagementOf(note.id)).toEqual({ ...nothing, reactors: 1 });
  });
});

describe("which post it counts for", () => {
  it("a reply: the note it answers and the one the thread started with, not one it mentions", async () => {
    const [author, fan, other] = await people(3);
    const [root, middle, parent, quoted] = await Promise.all(
      [1, 2, 3, 4].map((i) => act(author, 1, [], `note ${i}`)),
    );
    await act(fan, 1, [
      ["e", root.id, "", "root"],
      ["e", middle.id],
      ["e", quoted.id, "", "mention"],
      ["e", parent.id, "", "reply"],
    ]);
    const counted = async () =>
      Promise.all([root, middle, parent, quoted].map(async (n) => (await engagementOf(n.id)).commenters));
    expect(await counted()).toEqual([1, 0, 1, 0]);

    // Without marks: the first and the last.
    await act(other, 1, [["e", root.id], ["e", middle.id], ["e", parent.id]]);
    expect(await counted()).toEqual([2, 0, 2, 0]);

    // Only a mention: no reply at all.
    await act(other, 1, [["e", quoted.id, "", "mention"]]);
    expect(await counted()).toEqual([2, 0, 2, 0]);
  });

  it("a comment deep in a discussion: what the discussion is about", async () => {
    const [author, fan] = await people(2);
    const article = await act(author, 30023, [["d", "essay"]]);
    const address = `30023:${author.pubkey}:essay`;
    const comment = await act(author, 1111, [["A", address], ["a", address]]);
    await act(fan, 1111, [["A", address], ["K", "30023"], ["e", comment.id], ["k", "1111"]]);
    expect(await engagementOf(article.id)).toEqual({ ...nothing, commenters: 1 });
  });

  it("an article or a track: the version there is now, once", async () => {
    const [author, a, b] = await people(3);
    const address = `30023:${author.pubkey}:essay: part 2`;
    const first = await act(author, 30023, [["d", "essay: part 2"]], "draft", NOW - 200);
    await act(a, 7, [["e", first.id], ["a", address]], "+");
    const edited = await act(author, 30023, [["d", "essay: part 2"]], "better", NOW - 100);
    await act(b, 7, [["e", edited.id], ["a", address]], "+");
    await zap(b, edited.id, { target: [["e", first.id], ["a", address]], sats: 50 });
    expect(await engagementOf(first.id)).toEqual(nothing);
    expect(await engagementOf(edited.id)).toEqual({ ...nothing, reactors: 2, zappers: 1, sats: 50 });
  });

  it("nothing in a space, nothing private, and no kind that was not asked for", async () => {
    const [author, fan] = await people(2);
    const hidden = [
      await act(author, 1, [["h", "space"]]),
      await act(author, 31683, [["d", "demo"], ["visibility", "private"]]),
      await act(author, 9, [], "chat"),
    ];
    for (const post of hidden) await react(fan, post.id);
    expect(await readEngagement(KINDS, window)).toEqual([]);
  });

  it("two posts at most, whatever an event names", async () => {
    const [author, fan] = await people(2);
    const notes = await Promise.all(Array.from({ length: 6 }, (_, i) => act(author, 1, [], `note ${i}`)));
    for (const kind of [1, 6, 7, 1111]) await act(fan, kind, notes.map((n) => ["e", n.id]));
    const lifted = await readEngagement(KINDS, window);
    const byKind = (key: "commenters" | "reposters" | "reactors") => lifted.filter((p) => p.engagement[key] > 0).length;
    expect([byKind("commenters"), byKind("reposters"), byKind("reactors")]).toEqual([2, 1, 1]);
  });

  it("is not confused by what a tag can hold", async () => {
    const [author, fan] = await people(2);
    const note = await act(author, 1);
    for (const ref of ["", "30023", "30023:nobody:x", "99999999999:x:y", `30023:${"a".repeat(64)}`, "'); DROP TABLE x;--", "%"]) {
      await act(fan, 7, [["e", ref], ["a", ref]]);
    }
    await act(fan, 7, [["e"], ["a"], ["e", note.id]]);
    expect(await engagementOf(note.id)).toEqual({ ...nothing, reactors: 1 });
  });
});

describe("a zap counts", () => {
  it("only when the payer signed the request inside the receipt", async () => {
    const [author, famous] = await people(2);
    const note = await act(author, 1);
    const real = zapRequest(famous, note.id);
    await zap(famous, note.id, { request: { ...real, sig: "0".repeat(128) } });
    await zap(famous, note.id, { request: { ...zapRequest(stranger(), note.id), pubkey: famous.pubkey } });
    await zap(famous, note.id, { request: { ...real, tags: [["e", "f".repeat(64)], ["amount", "100000"]] } });
    await zap(famous, note.id, { request: { ...zapRequest(stranger(), note.id), for: { pubkey: famous.pubkey } } });
    expect(await readZaps(window)).toEqual([]);
    await zap(famous, note.id, { request: real });
    expect(await readZaps(window)).toEqual([{ payer: famous.pubkey, ref: note.id, sats: 100 }]);
  });

  it("once, however many receipts repeat the request, and not again another day", async () => {
    const [author, fan] = await people(2);
    const note = await act(author, 1);
    const request = zapRequest(fan, note.id);
    for (let i = 0; i < 3; i++) await zap(fan, note.id, { request });
    await zap(fan, note.id, { request: zapRequest(fan, note.id, { at: NOW - 3 * DAY }) });
    expect(await readZaps(window)).toHaveLength(1);
  });

  it("for the post the payer named, not the one the receipt names", async () => {
    const [author, fan] = await people(2);
    const note = await act(author, 1);
    const other = await act(author, 1, [], "other");
    await zap(fan, other.id, { request: zapRequest(fan, note.id) });
    expect(await engagementOf(other.id)).toEqual(nothing);
    expect(await engagementOf(note.id)).toMatchObject({ zappers: 1 });
  });

  it("only when the invoice is for what was asked, and one person's sats up to a limit", async () => {
    const [author, whale, fan] = await people(3);
    const note = await act(author, 1);
    // Asks for a million, pays 100.
    await zap(whale, note.id, { request: zapRequest(whale, note.id, { sats: 1_000_000 }) });
    expect(await engagementOf(note.id)).toEqual(nothing);
    for (let i = 0; i < 3; i++) await zap(whale, note.id, { sats: TRENDING.sats.perPerson, at: NOW - 100 - i });
    await zap(fan, note.id, { sats: 10 });
    expect(await engagementOf(note.id)).toEqual({ ...nothing, zappers: 2, sats: TRENDING.sats.perPerson + 10 });
  });

  it("however the request inside is written", async () => {
    const [author, fan] = await people(2);
    const note = await act(author, 1);
    const written = [
      (r: object) => JSON.stringify(r, null, 2),
      (r: object) => JSON.stringify(Object.fromEntries(Object.entries(r).reverse())),
      (r: object) => JSON.stringify(r).replace('"pubkey":', '"pubkey"\t:\r\n '),
    ];
    for (const [i, write] of written.entries()) {
      const request = finalizeEvent(
        { kind: 9734, created_at: NOW - 60 - i, tags: [["e", note.id], ["amount", "5000"]], content: 'for "pubkey": thanks 🖤' },
        fan.sk,
      );
      await act(stranger(), 9735, [["bolt11", invoiceForSats(5)], ["description", write(request)]]);
    }
    expect(await readZaps(window)).toHaveLength(written.length);
  });

  it("also next to one for something that cannot be stored", async () => {
    const [author, fan, odd] = await people(3);
    const note = await act(author, 1);
    await zap(fan, note.id);
    for (const target of [["e", "\0"], ["e", "\ud83d"], ["a", `31683:${author.pubkey}:\0`]]) {
      await zap(odd, note.id, { target: [target] });
    }
    expect(await readZaps(window)).toEqual([{ payer: fan.pubkey, ref: note.id, sats: 100 }]);
    expect(await engagementOf(note.id)).toMatchObject({ zappers: 1 });
    expect(await readSpaceZaps(window)).toEqual([]);
  });

  it("never when the receipt is not one", async () => {
    const [fan] = await people(1);
    for (const description of ["", "null", "[]", "{", '"x"', '{"kind":9734}', '{"kind":9734,"tags":[[1]]}', JSON.stringify(await act(fan, 1))]) {
      await act(stranger(), 9735, [["bolt11", invoiceForSats(5)], ["description", description]]);
    }
    await act(stranger(), 9735, [["e", "f".repeat(64)]]);
    expect(await readZaps(window)).toEqual([]);
  });
});

describe("a day with very many receipts", () => {
  /** `count` receipts a second old. Their requests name `payer`, and have no
   *  valid signature. Stored in one go. */
  const receiptsNaming = (payer: SQL, count: number, id = "f".repeat(64)) =>
    db.execute(sql`
      INSERT INTO relay.events (id, pubkey, created_at, kind, tags, content, sig, e_tags)
      SELECT encode(sha256(('receipt ' || i)::bytea), 'hex'), ${"d".repeat(64)}, ${NOW - 1}, 9735,
             jsonb_build_array(
               jsonb_build_array('bolt11', ${invoiceForSats(100)}::text),
               jsonb_build_array('description', jsonb_build_object(
                 'id', encode(sha256(('request ' || i)::bytea), 'hex'), 'pubkey', ${payer}, 'created_at', ${NOW - 1}::int,
                 'kind', 9734, 'content', '', 'sig', ${"0".repeat(128)}::text,
                 'tags', jsonb_build_array(jsonb_build_array('e', ${id}::text), jsonb_build_array('amount', '100000')))::text)),
             '', '', '{}'
      FROM generate_series(1, ${count}::int) i`);

  let note: { id: string };
  let fan: Person;
  beforeEach(async () => {
    const author = await person();
    fan = await person();
    note = await act(author, 1);
    // Older than everything that follows.
    await zap(fan, note.id, { at: NOW - 7200, receivedAt: NOW - 7200 });
    vi.mocked(verifyEvent).mockClear();
  });
  const theZap = () => [{ payer: fan.pubkey, ref: note.id, sats: 100 }];

  it("those of people we do not know take nobody's place", async () => {
    await receiptsNaming(sql`encode(sha256(('nobody ' || i)::bytea), 'hex')`, 5_200);
    expect(await readZaps(window)).toEqual(theZap());
    expect(verifyEvent).toHaveBeenCalledTimes(1);
  });

  it("those in the name of one person take only that person's", async () => {
    const famous = await person();
    await receiptsNaming(sql`${famous.pubkey}::text`, 5_200);
    expect(await readZaps(window)).toEqual(theZap());
    expect(vi.mocked(verifyEvent).mock.calls.length).toBeLessThanOrEqual(201);
  });

  it("everybody's newest is looked at before anybody's hundredth", async () => {
    const names = await people(30);
    const list = sql`(ARRAY[${sql.join(names.map((p) => sql`${p.pubkey}`), sql`, `)}]::text[])`;
    await receiptsNaming(sql`${list}[1 + i % ${names.length}::int]`, 6_000);
    expect(await readZaps(window)).toEqual(theZap());
    expect(vi.mocked(verifyEvent).mock.calls.length).toBeLessThanOrEqual(5_000);
  });

  it("they are read a page at a time, and only what is needed of each", async () => {
    const names = await people(3);
    const list = sql`(ARRAY[${sql.join(names.map((p) => sql`${p.pubkey}`), sql`, `)}]::text[])`;
    await receiptsNaming(sql`${list}[1 + i % ${names.length}::int]`, 450);
    const execute = vi.spyOn(db, "execute");
    expect(await readZaps(window)).toEqual(theZap());
    const answers = (await Promise.all(execute.mock.results.map((r) => r.value))) as unknown as Record<string, unknown>[][];
    execute.mockRestore();
    const pages = answers.filter((rows) => rows.length > 0 && "request" in rows[0]);
    expect(pages.flat()).toHaveLength(451);
    expect(Math.max(...pages.map((rows) => rows.length))).toBeLessThanOrEqual(200);
    expect(Object.keys(pages[0][0]).sort()).toEqual(["id", "invoice", "request"]);
  });

  it("one that is far too long is passed over", async () => {
    const long = finalizeEvent(
      { kind: 9734, created_at: NOW - 60, tags: [["e", note.id], ["amount", "100000"]], content: "x".repeat(20_000) },
      fan.sk,
    );
    await zap(fan, note.id, { request: long });
    const noise = Array.from({ length: 1500 }, (_, i) => ["p", createHash("sha256").update(String(i)).digest("hex")]);
    await act(stranger(), 9735, [
      ["bolt11", invoiceForSats(100)],
      ["description", JSON.stringify(zapRequest(fan, note.id, { at: NOW - 61 }))],
      ...noise,
    ]);
    expect(await readZaps(window)).toEqual(theZap());
  });
});

describe("what will not be in a list", () => {
  /** A listed track, then five newer ones that are not for everybody's list. */
  const listedAndNot = async (artist: Person, unlisted: string[][]) => {
    const track = (n: number, tags: string[][] = []) => act(artist, 31683, [["d", `track ${n}`], ...tags], "", NOW - 100 * n);
    for (let n = 1; n <= TRENDING.author.maxPosts; n++) await track(n, unlisted);
    return track(9);
  };
  const reasons: [string, string[][]][] = [
    ["off its author's shelf", [["catalog", "none"]]],
    ["moved away", [["moved", `31683:${"a".repeat(64)}:track`]]],
    ["expired", [["expiration", String(NOW - 5)]]],
  ];

  it.each(reasons)("takes no place among the newest: %s", async (_, tags) => {
    const listed = await listedAndNot(await person(), tags);
    expect((await readNewest(KINDS, window)).map((p) => p.eventId)).toEqual([listed.id]);
  });

  it.each(reasons)("is not among what people engaged with: %s", async (_, tags) => {
    const [artist, fan] = await people(2);
    const listed = await listedAndNot(artist, tags);
    const tracks = (await db.execute(sql`SELECT id FROM relay.events WHERE kind = 31683`)) as unknown as { id: string }[];
    for (const { id } of tracks) await react(fan, id);
    expect((await readEngagement(KINDS, window)).map((p) => p.eventId)).toEqual([listed.id]);
  });

  it("does not take a hashtag for a mark", async () => {
    const artist = await person();
    const track = await act(artist, 31683, [["d", "song"], ["t", "moved"], ["t", "none"], ["t", "catalog"], ["moved", ""]]);
    expect((await readNewest(KINDS, window)).map((p) => p.eventId)).toEqual([track.id]);
  });
});

describe("the newest posts", () => {
  it("are a few by each author, without replies, spaces or private ones", async () => {
    const [busy, quiet] = await people(2);
    const byBusy = await Promise.all(Array.from({ length: 12 }, (_, i) => act(busy, 1, [], `note ${i}`, NOW - i)));
    const byQuiet = await act(quiet, 1, [], "one", NOW - DAY / 2);
    await act(quiet, 1, [["e", byBusy[0].id, "", "root"]], "a reply");
    await act(quiet, 1, [["h", "space"]]);
    await act(quiet, 31683, [["d", "demo"], ["visibility", "private"]]);
    await act(quiet, 1, [], "yesterday", NOW - 2 * DAY);
    await act(quiet, 1, [], "tomorrow", NOW + DAY);
    const found = await readNewest(KINDS, window);
    expect(found.map((p) => p.eventId).sort()).toEqual(
      [...byBusy.slice(0, TRENDING.author.maxPosts), byQuiet].map((e) => e.id).sort(),
    );
    expect(found.every((p) => p.established)).toBe(true);
  });

  it("are not by somebody suspended", async () => {
    const [author, suspended] = await people(2);
    const note = await act(author, 1);
    await act(suspended, 1);
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${suspended.pubkey}, 'test')`);
    suspensionService.invalidate();
    expect((await readNewest(KINDS, window)).map((p) => p.eventId)).toEqual([note.id]);
  });

  it("put established authors before a crowd of new ones", async () => {
    const known = await person();
    const old = await act(known, 1, [], "", NOW - DAY / 2);
    const crowd = 2 * TRENDING.listSize + 5;
    await db.execute(sql`
      INSERT INTO relay.events (id, pubkey, created_at, kind, tags, content, sig, e_tags)
      SELECT lpad(i::text, 64, '0'), lpad(i::text, 64, 'a'), ${NOW} - i, 1, '[]'::jsonb, '', '', '{}'
      FROM generate_series(1, ${crowd}) i`);
    const found = await readNewest(KINDS, window);
    expect(found).toHaveLength(2 * TRENDING.listSize);
    expect(found.filter((p) => p.established).map((p) => p.eventId)).toEqual([old.id]);
  });
});
