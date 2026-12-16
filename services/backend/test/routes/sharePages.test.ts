/**
 * Share pages for every renderable kind, and the privacy rule behind them:
 * private, encrypted, deleted, expired, suspended and missing content all get
 * ONE generic page, byte for byte the same, and anything a page pulls in
 * (quote, reply parent, repost original) goes through the same gate.
 * Also: both hosts (soot.win, thewired.app), the preview image, the embed
 * card, oEmbed, the public JSON API and the pages' own assets.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { sql } from "drizzle-orm";
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44 } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { db } from "../../src/db/connection.js";
import { cachedProfiles } from "../../src/db/schema/profiles.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { spaceChannels } from "../../src/db/schema/channels.js";
import { channelOverrides, spaceRoles } from "../../src/db/schema/permissions.js";
import { invites } from "../../src/db/schema/invites.js";
import { config } from "../../src/config.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import type { PublicEvent } from "../../src/services/publicEvents.js";
import { ensureRelayEventsTable, insertRelayEvent, deleteRelayEventsByPubkey } from "../helpers/relayEvents.js";

let server: FastifyInstance;

const KAI_SK = generateSecretKey();
const KAI = getPublicKey(KAI_SK);
const LUNAR_SK = generateSecretKey();
const LUNAR = getPublicKey(LUNAR_SK);
const MALLORY_SK = generateSecretKey();
const MALLORY = getPublicKey(MALLORY_SK);
const AUTHORS = [KAI, LUNAR, MALLORY];

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
const FACEBOOK = "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";
const now = () => Math.floor(Date.now() / 1000);

let seq = 0;
function mk(kind: number, tags: string[][] = [], content = "", sk = KAI_SK): PublicEvent {
  seq += 1;
  return finalizeEvent({ kind, tags, content, created_at: now() - 3600 + seq }, sk) as unknown as PublicEvent;
}
async function put(ev: PublicEvent): Promise<PublicEvent> {
  await insertRelayEvent(ev);
  return ev;
}
const nevent = (ev: PublicEvent) => nip19.neventEncode({ id: ev.id, author: ev.pubkey, kind: ev.kind });
const naddr = (ev: PublicEvent) =>
  nip19.naddrEncode({ kind: ev.kind, pubkey: ev.pubkey, identifier: ev.tags.find((t) => t[0] === "d")![1] });

async function get(url: string, opts: { host?: string; ua?: string } = {}) {
  return server.inject({
    method: "GET",
    url,
    headers: { "user-agent": opts.ua ?? IPHONE, ...(opts.host ? { host: opts.host } : {}) },
  });
}

/** The page a share URL gets for content that isn't there at all. */
async function missingPage(opts: { host?: string; ua?: string } = {}) {
  return (await get(`/e/${nip19.neventEncode({ id: "0".repeat(64) })}`, opts)).payload;
}

function meta(html: string, prop: string): string | null {
  const m = html.match(new RegExp(`<meta (?:property|name)="${prop.replace(/[:]/g, "\\:")}" content="([^"]*)">`));
  return m ? m[1] : null;
}

beforeAll(async () => {
  server = await buildTestServer();
  await ensureRelayEventsTable();
});

beforeEach(async () => {
  await db.insert(cachedProfiles).values([
    { pubkey: KAI, name: "kai", displayName: "kai.wav", nip05: "_@ridgest.net", picture: "https://cdn.example.com/kai.jpg", fetchedAt: Date.now() },
    { pubkey: LUNAR, name: "lunar", nip05: "lunar@halfdub.org", fetchedAt: Date.now() },
  ]);
  await db.execute(sql`DELETE FROM relay.suspended_pubkeys WHERE pubkey IN (${KAI}, ${LUNAR}, ${MALLORY})`);
  suspensionService.invalidate();
});

afterAll(async () => {
  await deleteRelayEventsByPubkey(AUTHORS);
  await db.execute(sql`DELETE FROM relay.deleted_events WHERE pubkey IN (${KAI}, ${LUNAR}, ${MALLORY})`);
  await db.execute(sql`DELETE FROM relay.deleted_addresses WHERE pubkey IN (${KAI}, ${LUNAR}, ${MALLORY})`);
  await db.execute(sql`DELETE FROM relay.suspended_pubkeys WHERE pubkey IN (${KAI}, ${LUNAR}, ${MALLORY})`);
  suspensionService.invalidate();
  await closeTestServer();
});

// ── Renderable kinds ────────────────────────────────────────────────────────

describe("kind 1 note", () => {
  it("renders the author, text with @names and #tags, images, reply context, quote, time and replies", async () => {
    const parent = await put(mk(1, [], "the power cut out mid-set", LUNAR_SK));
    const quoted = await put(mk(1, [], "We sang the hook in the dark.", LUNAR_SK));
    const quoteRef = nip19.neventEncode({ id: quoted.id });
    const note = await put(
      mk(
        1,
        [
          ["e", parent.id, "", "reply"],
          ["p", LUNAR],
          ["q", quoted.id],
        ],
        `Ridge St basement tonight. nostr:${nip19.npubEncode(LUNAR)} closes. #ridgest\nhttps://cdn.example.com/crowd.jpg\nnostr:${quoteRef}`,
      ),
    );
    await put(mk(1, [["e", note.id, "", "reply"]], "see you there", LUNAR_SK));

    const res = await get(`/e/${nevent(note)}`);
    expect(res.statusCode).toBe(200);
    const html = res.payload;
    expect(html).toContain('<span class="name">kai.wav</span>');
    expect(html).toContain('<span class="sub">ridgest.net</span>');
    expect(html).toContain("Ridge St basement tonight.");
    expect(html).toContain(`<a class="mention" href="/profile/${LUNAR}">@lunar</a>`);
    expect(html).toContain('<span class="tag">#ridgest</span>');
    expect(html).toContain('<img src="https://cdn.example.com/crowd.jpg"');
    expect(html).not.toContain("https://cdn.example.com/crowd.jpg\n");
    expect(html).toContain("replying to <b>lunar</b>");
    // The quoted note is a card, not a "↗ post" link.
    expect(html).toContain('<a class="quote"');
    expect(html).toContain("We sang the hook in the dark.");
    expect(html).not.toContain("↗ post");
    expect(html).toContain("reply · 1 reply");
    expect(html).toMatch(/<time datetime="[^"]+">[a-z]{3} \d{1,2}(?: \d{4})? · \d{2}:\d{2} utc<\/time>/);
    expect(html).toContain("nostr:nevent1");
    // OpenGraph and Twitter tags.
    expect(meta(html, "og:title")).toBe("kai.wav on The Wired");
    expect(meta(html, "og:description")).toContain("Ridge St basement tonight. @lunar closes. #ridgest");
    expect(meta(html, "og:image")).toBe("https://cdn.example.com/crowd.jpg");
    expect(meta(html, "twitter:card")).toBe("summary_large_image");
    expect(html).toContain('type="application/json+oembed"');
  });

  it("a text-only note gets the generated preview image", async () => {
    const note = await put(mk(1, [], "Doors at 10, tapes at the merch table."));
    const html = (await get(`/e/${nevent(note)}`)).payload;
    expect(meta(html, "og:image")).toMatch(/^https:\/\/thewired\.app\/og\/nevent1[0-9a-z]+\.png$/);
    expect(meta(html, "og:image:width")).toBe("1200");
    expect(meta(html, "og:image:height")).toBe("630");
    expect(meta(html, "twitter:card")).toBe("summary_large_image");
  });

  it("other event refs become ↗ post links; a missing reply parent says so", async () => {
    const first = nip19.noteEncode("1".repeat(64));
    const other = nip19.noteEncode("3".repeat(64));
    const note = await put(mk(1, [["e", "2".repeat(64), "", "reply"]], `look nostr:${first} and nostr:${other}`));
    const html = (await get(`/note/${note.id}`)).payload;
    // The first ref is the quote card (unavailable), the second a link.
    expect(html).toContain("this post is unavailable");
    expect(html).toContain(`<a class="ref" href="/${other}">↗ post</a>`);
    expect(html).toContain("replying to a post that's unavailable");
  });

  it("is served for hex, note1, nevent1 on /note, /e and bare paths", async () => {
    const note = await put(mk(1, [], "many doors"));
    for (const url of [`/note/${note.id}`, `/note/${nip19.noteEncode(note.id)}`, `/note/${nevent(note)}`, `/e/${nip19.noteEncode(note.id)}`]) {
      expect((await get(url)).payload, url).toContain("many doors");
    }
  });

  it("an empty note falls back to a plain description", async () => {
    const note = await put(mk(1, [], ""));
    const html = (await get(`/e/${nevent(note)}`)).payload;
    expect(meta(html, "og:description")).toBe("a post");
  });
});

describe("reposts (kind 6 and 16)", () => {
  it("shows the original with 'reposted by'", async () => {
    const original = await put(mk(1, [], "original words", LUNAR_SK));
    const repost = await put(mk(6, [["e", original.id], ["p", LUNAR]], JSON.stringify(original)));
    const html = (await get(`/e/${nevent(repost)}`)).payload;
    expect(html).toContain("reposted by <b>kai.wav</b>");
    expect(html).toContain("original words");
    expect(html).toContain('<span class="name">lunar</span>');
    expect(meta(html, "og:title")).toBe("lunar on The Wired");
  });

  it("uses the embedded original only when its signature verifies", async () => {
    const original = mk(1, [], "only in the repost", LUNAR_SK); // never stored
    const good = await put(mk(6, [["e", original.id]], JSON.stringify(original)));
    expect((await get(`/e/${nevent(good)}`)).payload).toContain("only in the repost");

    const forged = { ...mk(1, [], "honest words", LUNAR_SK) };
    forged.content = "words lunar never signed";
    const bad = await put(mk(6, [["e", forged.id]], JSON.stringify(forged)));
    expect((await get(`/e/${nevent(bad)}`)).payload).toBe(await missingPage());
  });

  it("kind 16 reposts an article", async () => {
    const article = await put(mk(30023, [["d", "rp-art"], ["title", "Reposted article"]], "Body text here.", LUNAR_SK));
    const repost = await put(mk(16, [["e", article.id], ["k", "30023"]], ""));
    const html = (await get(`/e/${nevent(repost)}`)).payload;
    expect(html).toContain("<h1>Reposted article</h1>");
    expect(html).toContain("reposted by kai.wav");
  });

  it("an embedded original its author deleted by address here is not shown", async () => {
    const article = mk(30023, [["d", "rp-deleted-art"], ["title", "Deleted by address"]], "Gone body.", LUNAR_SK); // never stored
    await db.execute(
      sql`INSERT INTO relay.deleted_addresses (kind, pubkey, d_tag, deleted_upto, deleted_by)
          VALUES (30023, ${LUNAR}, 'rp-deleted-art', ${now()}, ${LUNAR})`,
    );
    const repost = await put(mk(16, [["e", article.id], ["k", "30023"]], JSON.stringify(article)));
    const html = (await get(`/e/${nevent(repost)}`)).payload;
    expect(html).not.toContain("Deleted by address");
    expect(html).not.toContain("Gone body");
  });
});

describe("pictures and videos", () => {
  it("kind 20 renders its imeta images with dimensions", async () => {
    const pic = await put(
      mk(20, [["title", "flyer"], ["imeta", "url https://cdn.example.com/flyer.png", "m image/png", "dim 1080x1350", "alt a flyer"]], "fri at ridge st"),
    );
    const html = (await get(`/e/${nevent(pic)}`)).payload;
    expect(html).toContain('<p class="title">flyer</p>');
    expect(html).toContain('src="https://cdn.example.com/flyer.png" alt="a flyer" width="1080" height="1350"');
    expect(meta(html, "og:image")).toBe("https://cdn.example.com/flyer.png");
    expect(meta(html, "og:image:width")).toBe("1080");
    expect(meta(html, "og:image:alt")).toBe("a flyer");
  });

  it("video kinds 21, 22, 34235 and 34236 show the poster", async () => {
    const shapes: Array<[number, string[][]]> = [
      [21, [["title", "set one"], ["imeta", "url https://cdn.example.com/v.mp4", "m video/mp4", "image https://cdn.example.com/p21.jpg", "duration 754"]]],
      [22, [["imeta", "url https://cdn.example.com/s.mp4", "image https://cdn.example.com/p22.jpg"]]],
      [34235, [["d", "vid-a"], ["title", "old style"], ["thumb", "https://cdn.example.com/p34235.jpg"]]],
      [34236, [["d", "vid-b"], ["image", "https://cdn.example.com/p34236.jpg"]]],
    ];
    for (const [kind, tags] of shapes) {
      const ev = await put(mk(kind, tags, "a video"));
      const url = kind >= 30000 ? `/e/${naddr(ev)}` : `/e/${nevent(ev)}`;
      const html = (await get(url)).payload;
      expect(html, String(kind)).toContain(`https://cdn.example.com/p${kind}.jpg`);
      expect(html, String(kind)).toContain('class="play"');
      expect(meta(html, "og:type"), String(kind)).toBe("video.other");
    }
    const withLen = (await get(`/e/${nevent(await put(mk(21, shapes[0][1], "x")))}`)).payload;
    expect(withLen).toContain('<span class="len">12:34</span>');
  });
});

describe("kind 30023 article", () => {
  const body = [
    "# Heading",
    "The first batch was forty tapes, dubbed in **real time** on a [deck](https://example.com).",
    "Nobody planned a label.",
    "Third paragraph " + "word ".repeat(40),
    "```\ncode block words\n```",
  ].join("\n\n");

  it("shows the excerpt (two paragraphs) and how many words are left", async () => {
    const art = await put(
      mk(30023, [["d", "label"], ["title", "How a basement became a label"], ["summary", "Forty cassettes."], ["image", "https://cdn.example.com/tape.jpg"], ["published_at", String(now() - 86400)]], body, LUNAR_SK),
    );
    for (const url of [`/e/${naddr(art)}`, `/article/${naddr(art)}`, `/note/${art.id}`]) {
      const html = (await get(url)).payload;
      expect(html, url).toContain("<h1>How a basement became a label</h1>");
      expect(html).toContain('<p class="lede">Forty cassettes.</p>');
      expect(html).toContain("<p>The first batch was forty tapes, dubbed in real time on a deck.</p>");
      expect(html).toContain("<p>Nobody planned a label.</p>");
      expect(html).not.toContain("Third paragraph");
      // 60 words in all (the heading counts, the code block doesn't), 17 shown.
      expect(html).toContain("43 more words in the app");
      expect(html).toContain("keep reading in soot");
      expect(meta(html, "og:type")).toBe("article");
      expect(meta(html, "og:title")).toBe("How a basement became a label");
      expect(meta(html, "og:image")).toBe("https://cdn.example.com/tape.jpg");
      expect(meta(html, "article:published_time")).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
  });

  it("an article without a cover gets the generated card", async () => {
    const art = await put(mk(30023, [["d", "plain"], ["title", "Plain article"]], "Words.", LUNAR_SK));
    expect(meta((await get(`/e/${naddr(art)}`)).payload, "og:image")).toMatch(/\/og\/naddr1[0-9a-z]+\.png$/);
  });
});

describe("music via naddr", () => {
  it("renders the music page with its canonical /music path and the album's public tracklist", async () => {
    const t1 = await put(mk(31683, [["d", "nd-one"], ["title", "One"], ["duration", "200"]], ""));
    await put(mk(31683, [["d", "nd-hidden"], ["title", "Hidden"], ["h", "a-space"]], ""));
    const t3 = await put(mk(31683, [["d", "nd-three"], ["title", "Three"], ["duration", "100"]], ""));
    const album = await put(
      mk(33123, [["d", "nd-album"], ["title", "basement tapes vol. 2"], ["artist", "static.choir"], ["image", "https://cdn.example.com/a.jpg"],
        ["a", `31683:${KAI}:nd-one`], ["a", `31683:${KAI}:nd-hidden`], ["a", `31683:${KAI}:nd-three`]], ""),
    );
    const html = (await get(`/e/${naddr(album)}`)).payload;
    expect(html).toContain(`<link rel="canonical" href="https://thewired.app/music/album/${KAI}/nd-album">`);
    expect(meta(html, "og:type")).toBe("music.album");
    expect(meta(html, "og:title")).toBe("basement tapes vol. 2 — static.choir");
    expect(html).toContain("album · 2 tracks · 5 min");
    expect(html).toContain(`href="/music/track/${KAI}/nd-one">One</a><span class="d">3:20</span>`);
    expect(html).toContain(`href="/music/track/${KAI}/nd-three">Three</a>`);
    expect(html).not.toContain("Hidden");
    expect(html).toContain("get soot to listen");
    expect((await get(`/music/album/${KAI}/nd-album`)).payload).toBe(html);
    expect(t1.id && t3.id).toBeTruthy();
  });
});

describe("profiles", () => {
  it("the music section lists only releases that pass the whole gate", async () => {
    await put(mk(31683, [["d", "cat-keep"], ["title", "Kept track"]], ""));
    await put(mk(31683, [["d", "cat-deleted"], ["title", "Deleted track"]], ""));
    await put(mk(5, [["a", `31683:${KAI}:cat-deleted`]], ""));
    const removed = await put(mk(31683, [["d", "cat-removed"], ["title", "Removed track"]], ""));
    await db.execute(sql`INSERT INTO relay.tombstones (event_id, pubkey, kind, removed_by)
      VALUES (${removed.id}, ${KAI}, 31683, ${KAI}) ON CONFLICT DO NOTHING`);
    const html = (await get(`/profile/${KAI}?section=music`)).payload;
    expect(html).toContain("Kept track");
    expect(html).not.toContain("Deleted track");
    expect(html).not.toContain("Removed track");
  });

  it("kind 0 through an nevent renders the profile", async () => {
    const profile = await put(mk(0, [], JSON.stringify({ name: "kai" })));
    const html = (await get(`/e/${nevent(profile)}`)).payload;
    expect(html).toContain('<span class="name">kai.wav</span>');
    expect(meta(html, "og:type")).toBe("profile");
  });

  it("npub and nprofile render the profile", async () => {
    for (const ent of [nip19.npubEncode(LUNAR), nip19.nprofileEncode({ pubkey: LUNAR, relays: ["wss://r.example"] })]) {
      const html = (await get(`/e/${ent}`)).payload;
      expect(html).toContain("<title>lunar</title>");
      expect(html).toContain("halfdub.org");
    }
  });
});

// ── The privacy rule ────────────────────────────────────────────────────────

describe("every denial is the same generic page", () => {
  const BLOCKED = [4, 13, 14, 15, 1059, 20017, 30078, 10000, 10001, 30000, 30003, 31234, 9734, 9735, 23194, 23195, 24133, 22242];

  it("for each blocked kind", async () => {
    const missing = await missingPage();
    expect(missing).toContain("nothing to see here.");
    expect(missing).toContain("This one is private, encrypted, deleted or never existed. We don't want to say which.");
    for (const kind of BLOCKED) {
      const tags = kind >= 30000 && kind < 40000 ? [["d", `blk-${kind}`], ["p", LUNAR]] : [["p", LUNAR]];
      const ev = await put(mk(kind, tags, "nothing secret, still not shown"));
      const url = kind >= 30000 && kind < 40000 ? `/e/${naddr(ev)}` : `/e/${nevent(ev)}`;
      const res = await get(url);
      expect(res.statusCode, String(kind)).toBe(200);
      expect(res.payload, String(kind)).toBe(missing);
      expect((await get(`/note/${ev.id}`)).payload, String(kind)).toBe(missing);
    }
  });

  it("for ciphertext in a kind 1, private, space, expired, deleted and suspended content", async () => {
    const missing = await missingPage();
    const key = nip44.v2.utils.getConversationKey(KAI_SK, LUNAR);
    const denied = [
      await put(mk(1, [], nip44.v2.encrypt("meet me at 10", key))),
      await put(mk(1, [], "abcdEFGH0123+/==?iv=ZZZZYYYYXXXXWWWW1234==")),
      await put(mk(1, [["visibility", "private"]], "private words")),
      await put(mk(1, [["h", "a-space"]], "space words")),
      await put(mk(1, [["expiration", String(now() - 10)]], "expired words")),
    ];
    const deleted = await put(mk(1, [], "deleted words"));
    await put(mk(5, [["e", deleted.id]], ""));
    denied.push(deleted);
    const byMallory = await put(mk(1, [], "suspended words", MALLORY_SK));
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${MALLORY}, 'op')`);
    suspensionService.invalidate();
    denied.push(byMallory);
    for (const ev of denied) {
      const html = (await get(`/e/${nevent(ev)}`)).payload;
      expect(html).toBe(missing);
      expect(html).not.toContain("words");
    }
    // A suspended author's profile is generic too.
    expect((await get(`/profile/${MALLORY}`)).payload).toBe(missing);
  });

  it("for a repost of a space post (stored or embedded), and of a DM", async () => {
    const missing = await missingPage();
    const spacePost = await put(mk(1, [["h", "a-space"]], "members only", LUNAR_SK));
    const stored = await put(mk(6, [["e", spacePost.id]], ""));
    const embeddedOnly = mk(1, [["h", "a-space"]], "members only, never stored", LUNAR_SK);
    const viaJson = await put(mk(6, [["e", embeddedOnly.id]], JSON.stringify(embeddedOnly)));
    const dm = mk(4, [["p", KAI]], "dm text", LUNAR_SK);
    const dmRepost = await put(mk(16, [["e", dm.id], ["k", "4"]], JSON.stringify(dm)));
    for (const ev of [stored, viaJson, dmRepost]) {
      const html = (await get(`/e/${nevent(ev)}`)).payload;
      expect(html).toBe(missing);
      expect(html).not.toContain("members only");
    }
  });

  it("is the same per host and per platform, and carries nothing from the request", async () => {
    const a = await missingPage({ host: "soot.win" });
    const b = (await get("/dm/some-room", { host: "soot.win" })).payload;
    const c = (await get("/invite/no-such-code/abc", { host: "soot.win" })).payload;
    const d = (await get(`/music/track/${KAI}/no-such-slug`, { host: "soot.win" })).payload;
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(d).toBe(a);
    expect(a).not.toContain("no-such");
    expect(a).toContain('<meta property="og:site_name" content="soot">');
    expect(a).toContain('href="soot://"');
    const desktop = await missingPage({ ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)" });
    expect(desktop).toContain("get the wired for desktop");
    expect(await missingPage({ ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)" })).toBe(desktop);
  });
});

describe("pulled-in content goes through the gate", () => {
  it("a quote of a kind 4 is the same unavailable card as a quote of nothing", async () => {
    const dm = await put(mk(4, [["p", KAI]], "secret dm", LUNAR_SK));
    const quotesDm = await put(mk(1, [["q", dm.id]], `look nostr:${nip19.neventEncode({ id: dm.id })}`));
    const ghost = "9".repeat(64);
    const quotesNothing = await put(mk(1, [["q", ghost]], `look nostr:${nip19.neventEncode({ id: ghost })}`));
    const card = (html: string) => html.match(/<div class="quote gone">[\s\S]*?<\/div>/)?.[0];
    const a = (await get(`/e/${nevent(quotesDm)}`)).payload;
    const b = (await get(`/e/${nevent(quotesNothing)}`)).payload;
    expect(card(a)).toBeTruthy();
    expect(card(a)).toBe(card(b));
    expect(a).not.toContain("secret dm");
    expect(a).not.toContain("lunar");
    expect(a).toContain("look");
  });

  it("a reply to a private parent does not name its author", async () => {
    const parent = await put(mk(1, [["visibility", "private"]], "private parent", LUNAR_SK));
    const reply = await put(mk(1, [["e", parent.id, "", "reply"]], "public reply"));
    const html = (await get(`/e/${nevent(reply)}`)).payload;
    expect(html).toContain("replying to a post that's unavailable");
    expect(html).not.toContain("private parent");
    expect(html).not.toContain(">lunar<");
  });
});

describe("content warnings", () => {
  it("hide the text and images, on the page and in the tags", async () => {
    const ev = await put(
      mk(1, [["content-warning", "spoilers about the ending"], ["imeta", "url https://cdn.example.com/spoiler.jpg", "m image/jpeg"]], "the butler did it https://cdn.example.com/spoiler2.jpg"),
    );
    const html = (await get(`/e/${nevent(ev)}`)).payload;
    expect(html).toContain("sensitive post");
    expect(html).not.toContain("butler");
    expect(html).not.toContain("spoiler");
    expect(meta(html, "og:description")).toBe("sensitive post");
    expect(meta(html, "og:image")).toBeNull();
    expect(html).toContain('<span class="name">kai.wav</span>');
  });

  it("hide a quoted sensitive note's text too", async () => {
    const cw = await put(mk(1, [["content-warning", ""]], "hidden quoted words", LUNAR_SK));
    const ev = await put(mk(1, [["q", cw.id]], "quoting"));
    const html = (await get(`/e/${nevent(ev)}`)).payload;
    expect(html).toContain("sensitive post");
    expect(html).not.toContain("hidden quoted words");
  });
});

describe("HTML escaping", () => {
  it("escapes event text, names, titles and tag values", async () => {
    await db.update(cachedProfiles).set({ displayName: `<img src=x onerror=alert(1)>` }).where(sql`pubkey = ${LUNAR}`);
    const ev = await put(
      mk(20, [["title", `"><script>alert(1)</script>`], ["imeta", `url https://cdn.example.com/a.png?"onload="x`, "m image/png"]], `<b>bold</b> & "quotes" <script>alert(2)</script>`, LUNAR_SK),
    );
    const html = (await get(`/e/${nevent(ev)}`)).payload;
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<b>bold</b>");
    expect(html).toContain("&lt;b&gt;bold&lt;/b&gt; &amp; &quot;quotes&quot;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toMatch(/"onload="/);
  });

  it("drops non-https link and image URLs", async () => {
    const ev = await put(mk(1, [["imeta", "url javascript:alert(1)", "m image/png"]], "see http://plain.example.com/x.png"));
    const html = (await get(`/e/${nevent(ev)}`)).payload;
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain('src="http://plain');
    expect(html).toContain("see http://plain.example.com/x.png");
  });
});

// ── Hosts ───────────────────────────────────────────────────────────────────

describe("both hosts", () => {
  it("canonical, og:url and og:site_name follow the Host; the design is the same", async () => {
    const note = await put(mk(1, [], "two hosts"));
    const path = `/${nevent(note)}`;
    const soot = (await get(`/e${path}`, { host: "soot.win" })).payload;
    const wired = (await get(`/e${path}`, { host: "thewired.app" })).payload;
    expect(soot).toContain(`<link rel="canonical" href="https://soot.win${path}">`);
    expect(meta(soot, "og:url")).toBe(`https://soot.win${path}`);
    expect(meta(soot, "og:site_name")).toBe("soot");
    expect(meta(soot, "og:title")).toBe("kai.wav on soot");
    expect(soot).toContain(`href="https://soot.win/oembed?url=${encodeURIComponent(`https://soot.win${path}`)}&amp;format=json"`);
    expect(wired).toContain(`<link rel="canonical" href="https://thewired.app${path}">`);
    expect(meta(wired, "og:url")).toBe(`https://thewired.app${path}`);
    expect(meta(wired, "og:site_name")).toBe("The Wired");
    const strip = (h: string) =>
      h.replace(/https:\/\/(soot\.win|thewired\.app)/g, "ORIGIN").replace(/https%3A%2F%2F(soot\.win|thewired\.app)/g, "ORIGIN").replace(/ on (soot|The Wired)/g, " on SITE").replace(/content="(soot|The Wired)"/g, 'content="SITE"');
    expect(strip(soot)).toBe(strip(wired));
  });

  it("serve the same AASA and assetlinks", async () => {
    for (const path of ["/.well-known/apple-app-site-association", "/.well-known/assetlinks.json"]) {
      const a = await server.inject({ method: "GET", url: path, headers: { host: "soot.win" } });
      const b = await server.inject({ method: "GET", url: path, headers: { host: "thewired.app" } });
      expect(a.statusCode).toBe(200);
      expect(a.headers["content-type"]).toContain("application/json");
      expect(a.payload).toBe(b.payload);
    }
  });

  it("a bot user agent gets the same tags as a phone", async () => {
    const note = await put(mk(1, [], "crawler view"));
    const bot = (await get(`/e/${nevent(note)}`, { ua: FACEBOOK, host: "soot.win" })).payload;
    const slack = (await get(`/e/${nevent(note)}`, { ua: "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)", host: "soot.win" })).payload;
    for (const html of [bot, slack]) {
      expect(meta(html, "og:title")).toBe("kai.wav on soot");
      expect(meta(html, "og:description")).toBe("crawler view");
    }
  });
});

describe("Smart App Banner", () => {
  it("is present only when IOS_APP_ID is set, with the canonical URL as argument", async () => {
    const note = await put(mk(1, [], "banner"));
    const path = `/${nevent(note)}`;
    expect((await get(`/e${path}`)).payload).not.toContain("apple-itunes-app");
    const before = config.iosAppId;
    (config as { iosAppId: string }).iosAppId = "6700000000";
    try {
      const html = (await get(`/e${path}`, { host: "soot.win" })).payload;
      expect(meta(html, "apple-itunes-app")).toBe(`app-id=6700000000, app-argument=https://soot.win${path}`);
    } finally {
      (config as { iosAppId: string }).iosAppId = before;
    }
  });
});

// ── Spaces and invites ──────────────────────────────────────────────────────

describe("spaces, channels, chat messages and invites", () => {
  beforeEach(async () => {
    await db.insert(spaces).values([
      { id: "sp-ridge", name: "ridge st basement", about: "Shows and tapes.", picture: "https://cdn.example.com/r.png", hostRelay: "wss://r.test", listed: true, memberCount: 214, createdAt: Date.now() },
      { id: "sp-hidden", name: "secret club", about: "shh", hostRelay: "wss://r.test", listed: false, memberCount: 3, createdAt: Date.now() },
      { id: "e2e1-0123456789abcdef0123456789abcdef", name: "encrypted crew", hostRelay: "wss://r.test", listed: false, createdAt: Date.now() },
    ]);
    await db.insert(spaceChannels).values([
      { id: "ch-flyers", spaceId: "sp-ridge", type: "chat", label: "flyers" },
      { id: "ch-general", spaceId: "sp-ridge", type: "chat", label: "general" },
    ]);
    await db.insert(invites).values([
      { code: "INV-OK", spaceId: "sp-hidden", createdBy: KAI },
      { code: "INV-REVOKED", spaceId: "sp-hidden", createdBy: KAI, revoked: true },
      { code: "INV-USED", spaceId: "sp-hidden", createdBy: KAI, maxUses: 1, useCount: 1 },
      { code: "INV-E2EE", spaceId: "e2e1-0123456789abcdef0123456789abcdef", createdBy: KAI },
    ]);
  });

  it("a chat message link shows the space and #channel, never the message", async () => {
    const msg = await put(mk(9, [["h", "sp-ridge"]], "the secret setlist"));
    const html = (await get(`/space/sp-ridge/channel/ch-flyers?m=${msg.id}`, { host: "soot.win" })).payload;
    expect(html).toContain("<h1>ridge st basement</h1>");
    expect(html).toContain("space · 214 members · 2 channels");
    expect(html).toContain('<span class="label">flyers</span>');
    expect(html).toContain("This message is for members. Join the space to read it.");
    expect(html).toContain(`href="soot://space/sp-ridge/channel/ch-flyers?m=${msg.id}"`);
    expect(html).not.toContain("secret setlist");
    expect(meta(html, "og:title")).toBe("#flyers · ridge st basement");
    expect(meta(html, "og:url")).toBe(`https://soot.win/space/sp-ridge/channel/ch-flyers?m=${msg.id}`);
  });

  it("an admin-only or role-restricted channel is neither named nor counted", async () => {
    await db.insert(spaceChannels).values([
      { id: "ch-mods", spaceId: "sp-ridge", type: "chat", label: "mod-room", adminOnly: true },
      { id: "ch-staff", spaceId: "sp-ridge", type: "chat", label: "staff-only" },
    ]);
    await db.insert(spaceRoles).values({ id: "role-everyone-ridge", spaceId: "sp-ridge", name: "@everyone", position: 0 });
    await db.insert(channelOverrides).values({ roleId: "role-everyone-ridge", channelId: "ch-staff", permission: "VIEW_CHANNEL", effect: "deny" });
    for (const ch of ["ch-mods", "ch-staff"]) {
      const html = (await get(`/space/sp-ridge/channel/${ch}`)).payload;
      expect(html).toContain("<h1>ridge st basement</h1>");
      expect(html).toContain("· 2 channels");
      expect(html).not.toContain("mod-room");
      expect(html).not.toContain("staff-only");
    }
  });

  it("a space or channel link shows the space; an unlisted one is generic", async () => {
    const html = (await get("/space/sp-ridge")).payload;
    expect(html).toContain("<h1>ridge st basement</h1>");
    expect(html).not.toContain("for members");
    expect((await get("/space/sp-ridge/feed/notes/ch-general")).payload).toContain('<span class="label">general</span>');
    expect((await get("/space/sp-hidden")).payload).toBe(await missingPage());
  });

  it("an invite shows the space it opens, even an unlisted one", async () => {
    for (const url of ["/invite/INV-OK", "/invite/INV-OK/sp-hidden"]) {
      const html = (await get(url)).payload;
      expect(html, url).toContain("<h1>secret club</h1>");
      expect(html).toContain("invite · 3 members");
      expect(meta(html, "og:title")).toBe("join secret club on The Wired");
      expect(html).toContain(`href="soot:/${url}"`);
    }
  });

  it("a revoked, used-up, mismatched or encrypted-space invite is generic", async () => {
    const missing = await missingPage();
    for (const url of ["/invite/INV-REVOKED", "/invite/INV-USED", "/invite/INV-OK/sp-ridge", "/invite/INV-E2EE", "/invite/NOPE"]) {
      expect((await get(url)).payload, url).toBe(missing);
    }
  });
});

// ── Preview image, embed, oEmbed, JSON ──────────────────────────────────────

describe("GET /og/<entity>.png", () => {
  it("renders a PNG for a text note and the same generic PNG for every denial", async () => {
    const note = await put(mk(1, [], "an image of these words"));
    const res = await server.inject({ method: "GET", url: `/og/${nevent(note)}.png` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["cache-control"]).toBe("public, max-age=3600");
    expect(res.rawPayload.subarray(1, 4).toString()).toBe("PNG");

    const priv = await put(mk(1, [["visibility", "private"]], "private image words"));
    const dm = await put(mk(4, [], "dm"));
    const cw = await put(mk(1, [["content-warning", "x"]], "cw words"));
    const generic = (await server.inject({ method: "GET", url: `/og/${nip19.neventEncode({ id: "0".repeat(64) })}.png` })).rawPayload;
    expect(generic.equals(res.rawPayload)).toBe(false);
    for (const ev of [priv, dm, cw]) {
      const r = await server.inject({ method: "GET", url: `/og/${nevent(ev)}.png` });
      expect(r.statusCode).toBe(200);
      expect(r.headers["cache-control"]).toBe("public, max-age=3600");
      expect(r.rawPayload.equals(generic)).toBe(true);
    }
    expect((await server.inject({ method: "GET", url: "/og/garbage" })).rawPayload.equals(generic)).toBe(true);
  });
});

describe("GET /embed/<entity>", () => {
  it("is a framable, script-free card", async () => {
    const note = await put(mk(1, [], "embed me"));
    const res = await server.inject({ method: "GET", url: `/embed/${nevent(note)}`, headers: { host: "soot.win" } });
    expect(res.statusCode).toBe(200);
    expect(res.payload).toContain("embed me");
    expect(res.payload).toContain('target="_blank"');
    expect(res.payload).not.toContain("<script");
    const csp = String(res.headers["content-security-policy"]);
    expect(csp).toContain("frame-ancestors *");
    expect(csp).toContain("script-src 'none'");
    expect(res.headers["x-frame-options"]).toBeUndefined();
  });

  it("is the same generic card for every denial", async () => {
    const priv = await put(mk(1, [["h", "s"]], "hidden embed"));
    const a = (await server.inject({ method: "GET", url: `/embed/${nevent(priv)}` })).payload;
    const b = (await server.inject({ method: "GET", url: `/embed/${nip19.neventEncode({ id: "0".repeat(64) })}` })).payload;
    expect(a).toBe(b);
    expect(a).toContain("nothing to see here.");
    expect(a).not.toContain("hidden embed");
  });
});

describe("GET /oembed", () => {
  it("returns a rich iframe for a share URL on either host", async () => {
    const note = await put(mk(1, [], "oembed words"));
    const url = `https://soot.win/${nevent(note)}`;
    const res = await server.inject({ method: "GET", url: `/oembed?url=${encodeURIComponent(url)}&maxwidth=400` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ version: "1.0", type: "rich", provider_name: "soot", provider_url: "https://soot.win", title: "kai.wav on soot", author_name: "kai.wav", width: 400 });
    expect(body.html).toContain(`<iframe src="https://soot.win/embed/nevent1`);

    const wired = await server.inject({ method: "GET", url: `/oembed?url=${encodeURIComponent(`https://thewired.app/note/${note.id}`)}` });
    expect(wired.json().provider_name).toBe("The Wired");
    expect(wired.json().html).toContain("https://thewired.app/embed/");
  });

  it("embeds a denied URL exactly like a missing one", async () => {
    const priv = await put(mk(1, [["visibility", "private"]], "x"));
    const ghost = mk(1, [], "never stored");
    const a = await server.inject({ method: "GET", url: `/oembed?url=${encodeURIComponent(`https://soot.win/note/${priv.id}`)}` });
    const b = await server.inject({ method: "GET", url: `/oembed?url=${encodeURIComponent(`https://soot.win/note/${ghost.id}`)}` });
    expect(a.statusCode).toBe(200);
    expect(a.payload.replace(priv.id, "ID")).toBe(b.payload.replace(ghost.id, "ID"));
    expect(a.json().title).toBe("soot");
  });

  it("refuses other hosts, non-embeddable paths and non-JSON formats", async () => {
    expect((await server.inject({ method: "GET", url: `/oembed?url=${encodeURIComponent("https://evil.example/nevent1x")}` })).statusCode).toBe(404);
    expect((await server.inject({ method: "GET", url: `/oembed?url=${encodeURIComponent("https://soot.win/space/sp-ridge")}` })).statusCode).toBe(404);
    expect((await server.inject({ method: "GET", url: "/oembed?url=nope" })).statusCode).toBe(404);
    expect((await server.inject({ method: "GET", url: `/oembed?url=x&format=xml` })).statusCode).toBe(501);
  });
});

describe("GET /public/events/:entity (JSON)", () => {
  it("returns the preview model for a public event", async () => {
    const note = await put(mk(1, [], "json words #tag"));
    const res = await server.inject({ method: "GET", url: `/public/events/${nevent(note)}` });
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data).toMatchObject({
      type: "note",
      id: note.id,
      kind: 1,
      title: "kai.wav on soot",
      description: "json words #tag",
      author: { pubkey: KAI, name: "kai.wav", nip05Domain: "ridgest.net" },
    });
    expect(data.url).toBe(`https://soot.win/${nevent(note)}`);
    expect(data.nostr).toMatch(/^nevent1/);
  });

  it("answers every denial with the same 404", async () => {
    const priv = await put(mk(1, [["visibility", "private"]], "x"));
    const dm = await put(mk(4, [], "x"));
    const missing = await server.inject({ method: "GET", url: `/public/events/${"0".repeat(64)}` });
    expect(missing.statusCode).toBe(404);
    for (const ev of [priv, dm]) {
      const res = await server.inject({ method: "GET", url: `/public/events/${ev.id}` });
      expect(res.statusCode).toBe(404);
      expect(res.payload).toBe(missing.payload);
    }
  });
});

describe("share assets", () => {
  it("serves the fonts and grain same-origin with a long cache", async () => {
    for (const [path, type] of [
      ["/_share/v1/fonts/nunito-800.woff2", "font/woff2"],
      ["/_share/v1/fonts/jetbrains-mono.woff2", "font/woff2"],
      ["/_share/v1/img/grain.png", "image/png"],
    ]) {
      const res = await server.inject({ method: "GET", url: path });
      expect(res.statusCode, path).toBe(200);
      expect(res.headers["content-type"]).toBe(type);
      expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(res.rawPayload.length).toBeGreaterThan(1000);
    }
    expect((await server.inject({ method: "GET", url: "/_share/v1/fonts/nunito-800.ttf" })).statusCode).toBe(404);
    expect((await server.inject({ method: "GET", url: "/_share/v1/../../package.json" })).statusCode).toBe(404);
    for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect((await server.inject({ method: "GET", url: `/_share/v1/${name}` })).statusCode, name).toBe(404);
    }
  });

  it("the pages load them from their own origin", async () => {
    const html = await missingPage({ host: "soot.win" });
    expect(html).toContain('url("/_share/v1/fonts/nunito-800.woff2")');
    expect(html).toContain('url("/_share/v1/img/grain.png")');
    expect(html).toContain("prefers-color-scheme:light");
    expect(html).toContain("--muted:#6b6862");
    expect(html).not.toContain("<script");
  });
});
