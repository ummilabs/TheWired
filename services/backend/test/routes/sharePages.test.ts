/**
 * Share pages for every renderable kind, and the privacy rule behind them:
 * private, encrypted, deleted, expired, suspended and missing content all get
 * ONE generic page, byte for byte the same, and anything a page pulls in
 * (quote, reply parent, repost original) goes through the same gate.
 * Also: the two hosts and their two designs (soot.win is soot's, thewired.app
 * and any other host The Wired's), the preview image, the embed card, oEmbed,
 * the public JSON API and the pages' own assets. A request with no Host here
 * is The Wired's.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { sql } from "drizzle-orm";
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44 } from "nostr-tools";
import { buildTestServer, closeTestServer } from "../helpers/testServer.js";
import { db } from "../../src/db/connection.js";
import { nip05Checks } from "../../src/db/schema/nip05.js";
import { cachedProfiles } from "../../src/db/schema/profiles.js";
import { spaces } from "../../src/db/schema/spaces.js";
import { spaceChannels } from "../../src/db/schema/channels.js";
import { channelOverrides, spaceRoles } from "../../src/db/schema/permissions.js";
import { invites } from "../../src/db/schema/invites.js";
import { config } from "../../src/config.js";
import { SHARE_ASSET_FILES } from "../../src/services/share/assets.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import type { PublicEvent } from "../../src/services/publicEvents.js";
import { withFailingQuery } from "../helpers/failingQuery.js";
import {
  deleteProfiles,
  deleteRelayEventsByPubkey,
  ensureRelayEventsTable,
  insertRelayEvent,
} from "../helpers/relayEvents.js";

let server: FastifyInstance;

const KAI_SK = generateSecretKey();
const KAI = getPublicKey(KAI_SK);
const LUNAR_SK = generateSecretKey();
const LUNAR = getPublicKey(LUNAR_SK);
const MALLORY_SK = generateSecretKey();
const MALLORY = getPublicKey(MALLORY_SK);
const AUTHORS = [KAI, LUNAR, MALLORY];
const KAI_PROFILE = {
  name: "kai",
  display_name: "kai.wav",
  nip05: "_@ridgest.net",
  picture: "https://cdn.example.com/kai.jpg",
};

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/128.0 Mobile Safari/537.36";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)";
const FACEBOOK = "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";
const SOOT = { host: "soot.win" };
const WIRED = { host: "thewired.app" };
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
/** An account's profile, in place of the one before, as the relay stores it. */
async function putProfile(sk: Uint8Array, content: Record<string, string> | string, tags: string[][] = []): Promise<PublicEvent> {
  await deleteProfiles([getPublicKey(sk)]);
  return put(mk(0, tags, typeof content === "string" ? content : JSON.stringify(content), sk));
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

/** A reply by kai to lunar: a mention, a tag, an image, a quote of lunar, one reply. */
async function richNote(): Promise<PublicEvent> {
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
  return note;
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
  await deleteProfiles(AUTHORS);
  await putProfile(KAI_SK, KAI_PROFILE);
  await putProfile(LUNAR_SK, { name: "lunar", nip05: "lunar@halfdub.org" });
  // The ingester caches both; the domain of the first one has confirmed it.
  await db.insert(cachedProfiles).values([
    { pubkey: KAI, nip05: KAI_PROFILE.nip05, fetchedAt: Date.now() },
    { pubkey: LUNAR, nip05: "lunar@halfdub.org", fetchedAt: Date.now() },
  ]);
  await db.insert(nip05Checks).values({
    pubkey: KAI, nip05: KAI_PROFILE.nip05, domain: "ridgest.net", state: "confirmed", confirmedAt: new Date(),
  });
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
    const note = await richNote();
    const res = await get(`/e/${nevent(note)}`);
    expect(res.statusCode).toBe(200);
    const html = res.payload;
    expect(html).toContain('<span class="name">kai.wav</span>');
    expect(html).toContain('<span class="sub">ridgest.net · <time datetime="');
    expect(html).toContain("Ridge St basement tonight.");
    expect(html).toContain(`<a class="mention" href="/profile/${LUNAR}">@lunar</a>`);
    expect(html).toContain('<span class="tag">#ridgest</span>');
    expect(html).toContain('<img src="https://cdn.example.com/crowd.jpg"');
    expect(html).not.toContain("https://cdn.example.com/crowd.jpg\n");
    expect(html).toContain("Replying to <b>lunar</b>");
    // The quoted note is a card, not a "↗ post" link.
    expect(html).toContain('<a class="quote"');
    expect(html).toContain("We sang the hook in the dark.");
    expect(html).not.toContain("↗ post");
    expect(html).toContain('<p class="meta">1 reply</p>');
    expect(html).toMatch(/<time datetime="[^"]+">[A-Z][a-z]{2} \d{1,2}(?:, \d{4})? · \d{2}:\d{2} UTC<\/time>/);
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
    expect(html).toContain('<p class="quote gone">This post is unavailable</p>');
    expect(html).toContain(`<a class="ref" href="/${other}">↗ post</a>`);
    expect(html).toContain("Replying to a post that's unavailable");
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
  it("shows the original with 'Reposted by'", async () => {
    const original = await put(mk(1, [], "original words", LUNAR_SK));
    const repost = await put(mk(6, [["e", original.id], ["p", LUNAR]], JSON.stringify(original)));
    const html = (await get(`/e/${nevent(repost)}`)).payload;
    expect(html).toContain("Reposted by <b>kai.wav</b>");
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
    expect(html).toContain("Reposted by kai.wav · Article");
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
      expect(html).toContain(">Keep reading in soot</a>");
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
    expect(html).toContain("Album · 2 tracks · 5 min");
    expect(html).toContain(`href="/music/track/${KAI}/nd-one">One</a><span class="d">3:20</span>`);
    expect(html).toContain(`href="/music/track/${KAI}/nd-three">Three</a>`);
    expect(html).not.toContain("Hidden");
    expect(html).toContain(">Get soot to listen</a>");
    expect((await get(`/music/album/${KAI}/nd-album`)).payload).toBe(html);
    expect(t1.id && t3.id).toBeTruthy();
  });

  it("links a release by its entity when its slug can't be one path segment", async () => {
    const slugs = ["odd/slash", "odd\\backslash", `odd-${"long".repeat(30)}`, `odd-${"longest".repeat(50)}`];
    const tracks: PublicEvent[] = [];
    for (const [i, slug] of slugs.entries()) tracks.push(await put(mk(31683, [["d", slug], ["title", `Odd ${i}`]], "")));
    // The last slug doesn't fit an naddr either: that release goes by its id.
    const entity = (ev: PublicEvent) => (ev === tracks[3] ? nevent(ev) : naddr(ev));
    const plain = await put(mk(31683, [["d", "odd but fine?"], ["title", "Fine"]], ""));
    const album = await put(mk(33123, [["d", "odd-album"], ["title", "Odd ones"], ...[...tracks, plain].map((t) => ["a", `31683:${KAI}:${t.tags[0][1]}`])], ""));

    const html = (await get(`/e/${naddr(album)}`)).payload;
    for (const [i, track] of tracks.entries()) {
      expect(html).toContain(`href="/${entity(track)}">Odd ${i}</a>`);
      const page = (await get(`/e/${entity(track)}`)).payload;
      expect(meta(page, "og:title")).toBe(`Odd ${i}`);
      expect(page).toContain(`<link rel="canonical" href="https://thewired.app/${entity(track)}">`);
    }
    expect(html).toContain(`href="/music/track/${KAI}/odd%20but%20fine%3F">Fine</a>`);

    const listed = (await get(`/profile/${KAI}?section=music`)).payload;
    for (const track of tracks) expect(listed).toContain(`href="/${entity(track)}"`);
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
    const profile = await putProfile(KAI_SK, KAI_PROFILE);
    const html = (await get(`/e/${nevent(profile)}`)).payload;
    expect(html).toContain("<h1>kai.wav</h1>");
    expect(html).toContain('<p class="meta">ridgest.net</p>');
    expect(meta(html, "og:type")).toBe("profile");
  });

  it("npub and nprofile render the profile", async () => {
    for (const ent of [nip19.npubEncode(LUNAR), nip19.nprofileEncode({ pubkey: LUNAR, relays: ["wss://r.example"] })]) {
      const html = (await get(`/e/${ent}`)).payload;
      expect(html).toContain("<title>lunar</title>");
    }
  });

  it("names the domain of an address only once the domain has confirmed it", async () => {
    const page = `/e/${nip19.npubEncode(LUNAR)}`;
    for (const opts of [{}, SOOT]) expect((await get(page, opts)).payload).not.toContain("halfdub.org");
    await db.insert(nip05Checks).values({
      pubkey: LUNAR, nip05: "lunar@halfdub.org", domain: "halfdub.org", state: "confirmed", confirmedAt: new Date(),
    });
    for (const opts of [{}, SOOT]) expect((await get(page, opts)).payload).toContain("halfdub.org");
  });

  it("are the account's current ones, and an account without one goes by its key", async () => {
    // What was once cached stays there, whatever has become of the profile.
    await db.update(cachedProfiles).set({
      name: "kai", displayName: "kai.wav", about: "cached words", nip05: "_@ridgest.net",
      picture: KAI_PROFILE.picture, banner: "https://cdn.example.com/banner.jpg", createdAt: now(), fetchedAt: Date.now(),
    }).where(sql`pubkey = ${KAI}`);
    const mention = await put(mk(1, [], `with nostr:${nip19.npubEncode(KAI)}`, LUNAR_SK));
    const urls = [`/profile/${KAI}`, `/profile/${KAI}?section=music`, `/e/${nevent(mention)}`, `/e/${nevent(await put(mk(1, [], "by kai")))}`];

    await putProfile(KAI_SK, { name: "kai renamed", picture: "https://cdn.example.com/new.jpg" });
    for (const url of urls) expect((await get(url)).payload, url).toContain("kai renamed");

    const npub = nip19.npubEncode(KAI);
    const profile = JSON.stringify(KAI_PROFILE);
    const gone: Record<string, () => Promise<unknown>> = {
      // What a deletion, a request to vanish and an operator's removal come to.
      "no longer stored": () => deleteProfiles([KAI]),
      "left blank": () => putProfile(KAI_SK, ""),
      "expired": () => putProfile(KAI_SK, profile, [["expiration", String(now() - 10)]]),
      "for a space's members": () => putProfile(KAI_SK, profile, [["h", "a-space"]]),
      "private": () => putProfile(KAI_SK, profile, [["visibility", "private"]]),
    };
    for (const [how, make] of Object.entries(gone)) {
      await make();
      for (const url of urls) {
        const html = (await get(url)).payload;
        expect(html, `${how}: ${url}`).not.toMatch(/kai\.wav|kai renamed|cached words|ridgest\.net|cdn\.example\.com/);
        expect(html, `${how}: ${url}`).toContain(`${npub.slice(0, 9)}…${npub.slice(-4)}`);
      }
    }
  });
});

// ── The privacy rule ────────────────────────────────────────────────────────

describe("every denial is the same generic page", () => {
  const BLOCKED = [4, 13, 14, 15, 1059, 20017, 30078, 10000, 10001, 30000, 30003, 31234, 9734, 9735, 23194, 23195, 24133, 22242];

  it("for each blocked kind", async () => {
    const missing = await missingPage();
    expect(missing).toContain("<h1>Nothing to see here</h1>");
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

  it("a suspended account stays hidden whichever read fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await putProfile(MALLORY_SK, { name: "mallory", about: "mallory's words" });
    const embedded = mk(1, [], "mallory's embedded words", MALLORY_SK);
    const urls = [
      `/profile/${MALLORY}`,
      `/e/${nevent(await put(mk(1, [], `with nostr:${nip19.npubEncode(MALLORY)}`)))}`,
      `/e/${nevent(await put(mk(6, [["e", embedded.id]], JSON.stringify(embedded))))}`,
    ];
    for (const url of urls) expect((await get(url)).payload, url).toContain("mallory");
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${MALLORY}, 'op')`);
    // Each time with nothing remembered, so that the list of suspended accounts is read too.
    const read = (nth: number, url: string) => {
      suspensionService.invalidate();
      return withFailingQuery(nth, async () => (await get(url)).payload);
    };
    const missing = await missingPage();
    try {
      for (const url of urls) {
        const { result: usual, queries } = await read(0, url);
        for (let nth = 0; nth <= queries; nth += 1) {
          const html = nth === 0 ? usual : (await read(nth, url)).result;
          expect(html, `${url}, read ${nth} of ${queries}`).not.toContain("mallory");
          if (url.startsWith("/profile/")) expect(html, `${url}, read ${nth} of ${queries}`).toBe(missing);
        }
      }
    } finally {
      vi.restoreAllMocks();
      suspensionService.invalidate();
    }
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
    const urls = ["/dm/some-room", "/invite/no-such-code/abc", `/music/track/${KAI}/no-such-slug`];
    const a = await missingPage(SOOT);
    for (const url of urls) expect((await get(url, SOOT)).payload, url).toBe(a);
    expect(a).not.toContain("no-such");
    expect(a).toContain('<meta property="og:site_name" content="soot">');
    expect(a).toContain("nothing to see here.");
    expect(a).toContain('href="soot://"');
    const desktop = await missingPage({ ...SOOT, ua: MAC });
    expect(desktop).toContain("get the wired for desktop");
    expect(await missingPage({ ...SOOT, ua: MAC })).toBe(desktop);

    // thewired.app: the same rule, in its own design.
    const w = await missingPage(WIRED);
    for (const url of urls) expect((await get(url, WIRED)).payload, url).toBe(w);
    expect(w).not.toBe(a);
    expect(w).not.toContain("no-such");
    expect(w).toContain('<meta property="og:site_name" content="The Wired">');
    expect(w).toContain("<title>Nothing to see here</title>");
    expect(w).toContain('<a class="alt" href="soot://">Have access? Open in soot</a>');
    const wiredDesktop = await missingPage({ ...WIRED, ua: MAC });
    expect(wiredDesktop).toContain(">Download The Wired</a>");
    expect(wiredDesktop).not.toContain("soot://");
    expect(await missingPage({ ...WIRED, ua: MAC })).toBe(wiredDesktop);
    // A host that is neither site's gets The Wired's page.
    expect(await missingPage()).toBe(w);
    expect(await missingPage({ host: "example.org" })).toBe(w);
  });
});

describe("pulled-in content goes through the gate", () => {
  it("a quote of a kind 4 is the same unavailable card as a quote of nothing", async () => {
    const dm = await put(mk(4, [["p", KAI]], "secret dm", LUNAR_SK));
    const quotesDm = await put(mk(1, [["q", dm.id]], `look nostr:${nip19.neventEncode({ id: dm.id })}`));
    const ghost = "9".repeat(64);
    const quotesNothing = await put(mk(1, [["q", ghost]], `look nostr:${nip19.neventEncode({ id: ghost })}`));
    const card = (html: string) => html.match(/<(div|p) class="quote gone">[\s\S]*?<\/\1>/)?.[0];
    for (const host of [WIRED, SOOT]) {
      const a = (await get(`/e/${nevent(quotesDm)}`, host)).payload;
      const b = (await get(`/e/${nevent(quotesNothing)}`, host)).payload;
      expect(card(a), host.host).toBeTruthy();
      expect(card(a)).toBe(card(b));
      expect(a).not.toContain("secret dm");
      expect(a).not.toContain("lunar");
      expect(a).toContain("look");
    }
  });

  it("a reply to a private parent does not name its author", async () => {
    const parent = await put(mk(1, [["visibility", "private"]], "private parent", LUNAR_SK));
    const reply = await put(mk(1, [["e", parent.id, "", "reply"]], "public reply"));
    for (const host of [WIRED, SOOT]) {
      const html = (await get(`/e/${nevent(reply)}`, host)).payload;
      expect(html, host.host).toMatch(/[Rr]eplying to a post that's unavailable/);
      expect(html).not.toContain("private parent");
      expect(html).not.toContain(">lunar<");
    }
  });
});

describe("content warnings", () => {
  it("hide the text and images, on the page and in the tags", async () => {
    const ev = await put(
      mk(1, [["content-warning", "spoilers about the ending"], ["imeta", "url https://cdn.example.com/spoiler.jpg", "m image/jpeg"]], "the butler did it https://cdn.example.com/spoiler2.jpg"),
    );
    for (const host of [WIRED, SOOT]) {
      const html = (await get(`/e/${nevent(ev)}`, host)).payload;
      expect(html, host.host).toContain(host === WIRED ? '<p class="stub">Sensitive post</p>' : "<p>sensitive post</p>");
      expect(html).not.toContain("butler");
      expect(html).not.toContain("spoiler");
      expect(meta(html, "og:description")).toBe("sensitive post");
      // The brand card, never the post's own pictures.
      expect(meta(html, "og:image")).toBe(`https://${host.host}/og/site.png`);
      expect(html).toContain('<span class="name">kai.wav</span>');
    }
  });

  it("hide a quoted sensitive note's text too", async () => {
    const cw = await put(mk(1, [["content-warning", ""]], "hidden quoted words", LUNAR_SK));
    const ev = await put(mk(1, [["q", cw.id]], "quoting"));
    for (const host of [WIRED, SOOT]) {
      const html = (await get(`/e/${nevent(ev)}`, host)).payload;
      expect(html, host.host).toMatch(/[Ss]ensitive post/);
      expect(html).not.toContain("hidden quoted words");
    }
  });
});

// The two designs are two templates, so each is checked on its own.
describe.each([WIRED, SOOT])("HTML escaping on $host", (host) => {
  it("escapes event text, names, titles and tag values", async () => {
    await putProfile(LUNAR_SK, { display_name: `<img src=x onerror=alert(1)>` });
    const ev = await put(
      mk(20, [["title", `"><script>alert(1)</script>`], ["imeta", `url https://cdn.example.com/a.png?"onload="x`, "m image/png"]], `<b>bold</b> & "quotes" <script>alert(2)</script>`, LUNAR_SK),
    );
    for (const url of [`/e/${nevent(ev)}`, `/embed/${nevent(ev)}`]) {
      const html = (await get(url, host)).payload;
      expect(html, url).not.toContain("<script");
      expect(html).not.toContain("<img src=x");
      expect(html).not.toContain("<b>bold</b>");
      expect(html).toContain("&lt;b&gt;bold&lt;/b&gt; &amp; &quot;quotes&quot;");
      expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
      expect(html).not.toMatch(/"onload="/);
    }
  });

  it("escapes what a quote, a repost, an article, a release, a profile and a space bring in", async () => {
    const BAD = /<(?:i|u|s|em|h2|h3|h4|script)\b/;
    const quoted = await put(mk(1, [], "<i>quoted</i>", LUNAR_SK));
    const quoting = await put(mk(1, [["q", quoted.id]], `<u>outer</u> nostr:${nip19.neventEncode({ id: quoted.id })}`));
    const repost = await put(mk(6, [["e", quoted.id]], "", MALLORY_SK));
    const article = await put(
      mk(30023, [["d", "esc-art"], ["title", "<i>title</i>"], ["summary", "<u>summary</u>"]], "<em>first</em> paragraph\n\n<s>second</s> paragraph"),
    );
    const track = await put(mk(31683, [["d", "esc-track"], ["title", "<i>track</i>"], ["artist", "<u>artist</u>"], ["duration", "61"]], ""));
    const album = await put(
      mk(33123, [["d", "esc-album"], ["title", "<s>album</s>"], ["artist", "<em>band</em>"], ["a", `31683:${KAI}:esc-track`]], ""),
    );
    await putProfile(KAI_SK, { display_name: "<h2>name</h2>", about: "<h3>about</h3> me" });
    await putProfile(MALLORY_SK, { name: "<h4>mal</h4>" });
    await db.insert(spaces).values({ id: "sp-esc", name: "<h2>space</h2>", about: "<h3>about</h3>", hostRelay: "wss://r.test", listed: true, memberCount: 2, createdAt: Date.now() });
    await db.insert(spaceChannels).values({ id: "ch-esc", spaceId: "sp-esc", type: "chat", label: "<h4>chan</h4>" });

    const urls = [
      `/e/${nevent(quoting)}`,
      `/e/${nevent(repost)}`,
      `/e/${naddr(article)}`,
      `/e/${naddr(track)}`,
      `/e/${naddr(album)}`,
      `/profile/${KAI}`,
      `/profile/${KAI}?section=music`,
      "/space/sp-esc/channel/ch-esc",
      `/embed/${nevent(quoting)}`,
      `/embed/${naddr(article)}`,
      `/embed/${naddr(album)}`,
      `/embed/${nip19.npubEncode(KAI)}`,
    ];
    for (const url of urls) {
      const html = (await get(url, host)).payload;
      expect(html, url).not.toMatch(BAD);
      expect(html, url).toContain("&lt;");
    }
    // Each value is on its page, escaped.
    expect((await get(`/e/${nevent(quoting)}`, host)).payload).toContain("&lt;i&gt;quoted&lt;/i&gt;");
    expect((await get(`/e/${nevent(repost)}`, host)).payload).toContain("&lt;h4&gt;mal&lt;/h4&gt;");
    const art = (await get(`/e/${naddr(article)}`, host)).payload;
    expect(art).toContain("<h1>&lt;i&gt;title&lt;/i&gt;</h1>");
    expect(art).toContain("&lt;u&gt;summary&lt;/u&gt;");
    const alb = (await get(`/e/${naddr(album)}`, host)).payload;
    expect(alb).toContain("&lt;s&gt;album&lt;/s&gt;");
    expect(alb).toContain("&lt;em&gt;band&lt;/em&gt;");
    expect(alb).toContain("&lt;i&gt;track&lt;/i&gt;");
    const prof = (await get(`/profile/${KAI}`, host)).payload;
    expect(prof).toContain("&lt;h2&gt;name&lt;/h2&gt;");
    expect(prof).toContain("&lt;h3&gt;about&lt;/h3&gt; me");
    const space = (await get("/space/sp-esc/channel/ch-esc", host)).payload;
    expect(space).toContain("<h1>&lt;h2&gt;space&lt;/h2&gt;</h1>");
    expect(space).toContain("&lt;h3&gt;about&lt;/h3&gt;");
    expect(space).toContain("&lt;h4&gt;chan&lt;/h4&gt;");
  });

  it("drops non-https link and image URLs", async () => {
    const ev = await put(mk(1, [["imeta", "url javascript:alert(1)", "m image/png"]], "see http://plain.example.com/x.png"));
    await putProfile(KAI_SK, { ...KAI_PROFILE, picture: "javascript:alert(2)", banner: "http://plain.example.com/b.png" });
    for (const url of [`/e/${nevent(ev)}`, `/embed/${nevent(ev)}`, `/profile/${KAI}`]) {
      const html = (await get(url, host)).payload;
      expect(html, url).not.toContain("javascript:");
      expect(html).not.toContain('src="http://plain');
    }
    expect((await get(`/e/${nevent(ev)}`, host)).payload).toContain("see http://plain.example.com/x.png");
  });
});

// ── Hosts ───────────────────────────────────────────────────────────────────

describe("both hosts", () => {
  it("each host's pages carry that host's site icons", async () => {
    const note = await put(mk(1, [], "icons"));
    const ghost = nip19.neventEncode({ id: "0".repeat(64) });
    for (const path of [`/e/${nevent(note)}`, `/e/${ghost}`]) {
      const soot = (await get(path, SOOT)).payload;
      expect(soot, path).toContain('<link rel="icon" type="image/png" sizes="64x64" href="/_share/v1/img/soot-icon-64.png">');
      expect(soot, path).toContain('<link rel="apple-touch-icon" href="/_share/v1/img/soot-icon-180.png">');
      expect(soot, path).not.toContain("wired-logo.png");
      const wired = (await get(path, WIRED)).payload;
      expect(wired, path).toContain('<link rel="icon" type="image/png" sizes="64x64" href="/_share/v1/img/wired-logo.png">');
      expect(wired, path).toContain('<link rel="apple-touch-icon" href="/_share/v1/img/wired-icon-180.png">');
      expect(wired, path).not.toContain("soot-icon");
    }
  });

  it("canonical, og:url and og:site_name follow the Host, and so does the design", async () => {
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
    // The tags a crawler reads are the same but for the origin and the site's name.
    const strip = (h: string) =>
      h.replace(/https:\/\/(soot\.win|thewired\.app)/g, "ORIGIN").replace(/https%3A%2F%2F(soot\.win|thewired\.app)/g, "ORIGIN").replace(/ on (soot|The Wired)/g, " on SITE").replace(/content="(soot|The Wired)"/g, 'content="SITE"');
    const tags = (h: string) =>
      (strip(h).match(/<title>[^<]*<\/title>|<meta (?:property|name)="(?:description|og:|twitter:|article:)[^>]*>|<link rel="(?:canonical|alternate)"[^>]*>/g) ?? []).join("\n");
    expect(tags(soot)).toContain('property="og:title"');
    expect(tags(soot)).toContain('rel="canonical"');
    expect(tags(soot)).toBe(tags(wired));

    // soot.win is soot's page.
    expect(soot).toContain('<a class="wordmark" href="https://soot.win">soot</a>');
    expect(soot).toContain('url("/_share/v1/fonts/nunito-800.woff2")');
    expect(soot).toContain('<meta name="theme-color" content="#0f0e0d" media="(prefers-color-scheme: dark)">');
    expect(soot).not.toContain("wired-logo.png");
    expect(soot).not.toContain("geist.woff2");
    // thewired.app is The Wired's: its mark, its type, the app's colours.
    expect(wired).toContain('<a class="brand" href="https://thewired.app"><img src="/_share/v1/img/wired-logo.png" alt="" width="26" height="26"><span>The Wired</span></a>');
    expect(wired).toContain('url("/_share/v1/fonts/geist.woff2")');
    expect(wired).toContain('<meta name="theme-color" content="#0f1012" media="(prefers-color-scheme: dark)">');
    expect(wired).toContain('<meta name="theme-color" content="#f8f8fa" media="(prefers-color-scheme: light)">');
    for (const sootOnly of ['class="wordmark"', 'class="eye"', "grain.png", "nunito", "jetbrains"]) {
      expect(wired, sootOnly).not.toContain(sootOnly);
    }
    for (const html of [soot, wired]) expect(html).not.toContain("<script");
  });

  it("thewired.app shows one button: soot on a phone, the desktop app on a computer", async () => {
    const note = await put(mk(1, [], "one button"));
    const path = `/${nevent(note)}`;
    const buttons = (h: string) => h.match(/<a class="btn"[^>]*>[^<]*<\/a>/g) ?? [];

    const iphone = (await get(`/e${path}`, WIRED)).payload;
    expect(buttons(iphone)).toEqual(['<a class="btn" href="https://soot.win">Get soot for iPhone</a>']);
    expect(iphone).toContain(`<a class="alt" href="soot:/${path}">Already have it? Open in soot</a>`);
    expect(iphone).toContain("The rest of the thread is in the app.");
    expect(iphone).not.toContain("Download The Wired");

    const android = (await get(`/e${path}`, { ...WIRED, ua: ANDROID })).payload;
    expect(buttons(android)).toEqual(['<a class="btn" href="https://soot.win">Get soot for Android</a>']);

    const mac = (await get(`/e${path}`, { ...WIRED, ua: MAC })).payload;
    expect(buttons(mac)).toEqual(['<a class="btn" href="https://thewired.app/#download">Download The Wired</a>']);
    expect(mac).toContain('On a phone, this link opens in <a href="https://soot.win">soot</a>.');
    expect(mac).not.toContain("soot://");

    for (const html of [iphone, android, mac]) {
      expect(html).toContain('<footer class="bottom"><a href="https://thewired.app">thewired.app</a><nav><a href="https://thewired.app/privacy">Privacy</a><a href="https://thewired.app/terms">Terms</a></nav></footer>');
      expect(html).toContain(`<details class="nostr"><summary>Open in another Nostr client</summary><code>nostr:${nevent(note)}`);
    }
  });

  it("soot.win keeps soot's wording for every kind of page", async () => {
    const note = await richNote();
    const html = (await get(`/e/${nevent(note)}`, SOOT)).payload;
    expect(html).toContain('<span class="sub">ridgest.net · <time');
    expect(html).toContain("↳ replying to <b>lunar</b>");
    expect(html).toContain('<p class="foot">1 reply</p>');
    // The day under the name, the full time on hover.
    expect(html).toMatch(/<time datetime="[^"]+" title="[a-z]{3} \d{1,2}(?: \d{4})? · \d{2}:\d{2} utc">[a-z]{3} \d{1,2}(?: \d{4})?<\/time>/);
    expect(html).toContain("get soot for iphone");
    expect(html).toContain("already have it? open in soot");
    // The id for other Nostr apps is folded away.
    expect(html).toMatch(/<details class="elsewhere"><summary>elsewhere on Nostr<\/summary><a class="open-with" href="nostr:nevent1[0-9a-z]+">open in a Nostr app ↗<\/a><code>nostr:nevent1/);

    const ghostRef = nip19.noteEncode("1".repeat(64));
    const orphan = await put(mk(1, [["e", "2".repeat(64), "", "reply"]], `look nostr:${ghostRef}`));
    const orphanHtml = (await get(`/note/${orphan.id}`, SOOT)).payload;
    expect(orphanHtml).toContain("this post is unavailable");
    expect(orphanHtml).toContain("replying to a post that's unavailable");

    const original = await put(mk(1, [], "soot repost", LUNAR_SK));
    const repost = await put(mk(6, [["e", original.id]], JSON.stringify(original)));
    expect((await get(`/e/${nevent(repost)}`, SOOT)).payload).toContain("reposted by <b>kai.wav</b>");

    const article = await put(mk(30023, [["d", "soot-art"], ["title", "Soot article"]], "One.\n\nTwo.\n\nThree " + "word ".repeat(30), LUNAR_SK));
    const articleHtml = (await get(`/e/${naddr(article)}`, SOOT)).payload;
    expect(articleHtml).toContain("keep reading in soot");
    expect(articleHtml).toContain("more words in the app");

    await put(mk(31683, [["d", "soot-one"], ["title", "One"], ["duration", "200"]], ""));
    const album = await put(mk(33123, [["d", "soot-album"], ["title", "soot album"], ["a", `31683:${KAI}:soot-one`]], ""));
    const albumHtml = (await get(`/e/${naddr(album)}`, SOOT)).payload;
    expect(albumHtml).toContain("album · 1 track · 3 min");
    expect(albumHtml).toContain("get soot to listen");

    const profileHtml = (await get(`/profile/${KAI}`, SOOT)).payload;
    expect(profileHtml).toContain('<span class="name">kai.wav</span>');

    const desktop = (await get(`/e/${nevent(note)}`, { ...SOOT, ua: MAC })).payload;
    expect(desktop).toContain("get the wired for desktop");
    expect(desktop).toContain("Open this link on your phone to view it in soot.");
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

    const wired = (await get(`/space/sp-ridge/channel/ch-flyers?m=${msg.id}`, WIRED)).payload;
    expect(wired).toContain("<h1>ridge st basement</h1>");
    expect(wired).toContain('<p class="meta">Space · 214 members · 2 channels</p>');
    expect(wired).toContain('<p class="chan"><span>#</span>flyers</p>');
    expect(wired).toContain('<p class="stub">This message is for members. Join the space to read it.</p>');
    expect(wired).toContain(`<a class="btn" href="soot://space/sp-ridge/channel/ch-flyers?m=${msg.id}">Open the space in soot</a>`);
    expect(wired).not.toContain("secret setlist");
    expect(meta(wired, "og:title")).toBe("#flyers · ridge st basement");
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
    expect((await get("/space/sp-ridge/feed/notes/ch-general")).payload).toContain('<p class="chan"><span>#</span>general</p>');
    expect((await get("/space/sp-ridge/feed/notes/ch-general", SOOT)).payload).toContain('<span class="label">general</span>');
    expect((await get("/space/sp-hidden", SOOT)).payload).toBe(await missingPage(SOOT));
    expect((await get("/space/sp-hidden")).payload).toBe(await missingPage());
  });

  it("an invite shows the space it opens, even an unlisted one", async () => {
    for (const url of ["/invite/INV-OK", "/invite/INV-OK/sp-hidden"]) {
      const html = (await get(url)).payload;
      expect(html, url).toContain("<h1>secret club</h1>");
      expect(html).toContain('<p class="meta">Invite · 3 members</p>');
      expect(meta(html, "og:title")).toBe("join secret club on The Wired");
      expect(html).toContain(`<a class="alt" href="soot:/${url}">Already have it? Join in soot</a>`);
      const soot = (await get(url, SOOT)).payload;
      expect(soot, url).toContain("<h1>secret club</h1>");
      expect(soot).toContain("invite · 3 members");
      expect(soot).toContain(`href="soot:/${url}"`);
    }
  });

  it("a revoked, used-up, mismatched or encrypted-space invite is generic", async () => {
    for (const host of [WIRED, SOOT]) {
      const missing = await missingPage(host);
      for (const url of ["/invite/INV-REVOKED", "/invite/INV-USED", "/invite/INV-OK/sp-ridge", "/invite/INV-E2EE", "/invite/NOPE"]) {
        expect((await get(url, host)).payload, `${host.host}${url}`).toBe(missing);
      }
    }
  });

  // It admits nobody (routes/invites.ts), so it must not say which space it was for.
  it("the invite of someone who is banned from its space is generic while the ban stands", async () => {
    await db.execute(
      sql`INSERT INTO app.bans (id, space_id, pubkey, banned_by) VALUES ('share-ban', 'sp-hidden', ${KAI}, ${LUNAR})`,
    );
    for (const host of [WIRED, SOOT]) {
      const missing = await missingPage(host);
      for (const url of ["/invite/INV-OK", "/invite/INV-OK/sp-hidden"]) {
        expect((await get(url, host)).payload, `${host.host}${url}`).toBe(missing);
      }
    }
    await db.execute(sql`UPDATE app.bans SET expires_at = EXTRACT(EPOCH FROM now())::bigint - 1 WHERE id = 'share-ban'`);
    expect((await get("/invite/INV-OK")).payload).toContain("<h1>secret club</h1>");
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

  it("is drawn in the host's design, the generic one too", async () => {
    const note = await put(mk(1, [], "one note, two cards"));
    const ghost = nip19.neventEncode({ id: "0".repeat(64) });
    const og = async (host: string | null, entity: string) => {
      const res = await server.inject({ method: "GET", url: `/og/${entity}.png`, headers: host ? { host } : {} });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("image/png");
      expect(res.rawPayload.subarray(1, 4).toString()).toBe("PNG");
      return res.rawPayload;
    };
    const soot = await og("soot.win", nevent(note));
    const wired = await og("thewired.app", nevent(note));
    const sootGeneric = await og("soot.win", ghost);
    const wiredGeneric = await og("thewired.app", ghost);
    expect(soot.equals(wired)).toBe(false);
    expect(sootGeneric.equals(wiredGeneric)).toBe(false);
    expect(soot.equals(sootGeneric)).toBe(false);
    expect(wired.equals(wiredGeneric)).toBe(false);
    // Drawn the same way each time, and a host that is neither site's gets The Wired's.
    expect((await og("thewired.app", nevent(note))).equals(wired)).toBe(true);
    expect((await og(null, nevent(note))).equals(wired)).toBe(true);
    expect((await og(null, ghost)).equals(wiredGeneric)).toBe(true);
    // Each host's denials all get that host's generic card.
    const priv = await put(mk(1, [["visibility", "private"]], "private image words"));
    expect((await og("soot.win", nevent(priv))).equals(sootGeneric)).toBe(true);
    expect((await og("thewired.app", nevent(priv))).equals(wiredGeneric)).toBe(true);
  });
});

describe("preview cards for every kind of link", () => {
  const png = async (url: string) => (await server.inject({ method: "GET", url })).rawPayload;
  const brand = () => png("/og/site.png");
  const cardUrl = (html: string) => meta(html, "og:image")!.replace(/^https:\/\/[^/]+/, "");

  it("a note with emoji still gets its text card", async () => {
    const note = await put(mk(1, [], "Using your Nostr app, so cool 😎"));
    const html = (await get(`/e/${nevent(note)}`)).payload;
    expect(meta(html, "og:image")).toMatch(/\/og\/nevent1[0-9a-z]+\.png$/);
    const card = await png(cardUrl(html));
    expect(card.subarray(1, 4).toString()).toBe("PNG");
    expect(card.equals(await brand())).toBe(false);
  });

  it("a note in another script gets the author card, not the brand card", async () => {
    const note = await put(mk(1, [], "今夜はライブです"));
    const html = (await get(`/e/${nevent(note)}`)).payload;
    expect(meta(html, "og:image")).toMatch(/\/og\/nevent1[0-9a-z]+\.png$/);
    expect((await png(cardUrl(html))).equals(await brand())).toBe(false);
  });

  it("a profile's card comes from its page path", async () => {
    const html = (await get(`/profile/${KAI}`)).payload;
    expect(meta(html, "og:image")).toBe(`https://thewired.app/og/page.png?path=${encodeURIComponent(`/profile/${KAI}`)}`);
    expect(meta(html, "twitter:card")).toBe("summary_large_image");
    expect((await png(cardUrl(html))).equals(await brand())).toBe(false);
  });

  it("every kind of card is drawn in the host's look", async () => {
    await put(mk(31683, [["d", "look-one"], ["title", "Look one"], ["duration", "200"]], ""));
    const note = await put(mk(1, [], "one note, two looks"));
    const urls = [
      `/og/${nevent(note)}.png`,
      `/og/page.png?path=${encodeURIComponent(`/profile/${KAI}`)}`,
      `/og/page.png?path=${encodeURIComponent(`/music/track/${KAI}/look-one`)}`,
    ];
    const on = async (url: string, host: string) => (await server.inject({ method: "GET", url, headers: { host } })).rawPayload;
    const sootBrand = await on("/og/site.png", "soot.win");
    const wiredBrand = await on("/og/site.png", "thewired.app");
    expect(sootBrand.equals(wiredBrand)).toBe(false);
    for (const url of urls) {
      const soot = await on(url, "soot.win");
      const wired = await on(url, "thewired.app");
      expect(soot.equals(wired), url).toBe(false);
      expect(soot.equals(sootBrand), url).toBe(false);
      expect(wired.equals(wiredBrand), url).toBe(false);
    }
  });

  it("a release's card is found whatever its slug holds", async () => {
    const b = await brand();
    for (const slug of ["look? #1 & 50%", "look:a,b=c+d@e", "look/slash", "look%2Fescaped", "caf\u00e9 look"]) {
      const track = await put(mk(31683, [["d", slug], ["title", `Look ${slug}`]], ""));
      const html = (await get(`/e/${naddr(track)}`)).payload;
      expect((await png(cardUrl(html))).equals(b), slug).toBe(false);
      // The page's own address, given as it is typed in a browser.
      const typed = `/music/track/${KAI}/${encodeURIComponent(slug)}`;
      expect((await png(`/og/page.png?path=${encodeURIComponent(typed)}`)).equals(b), slug).toBe(false);
      const embed = await server.inject({ method: "GET", url: `/oembed?url=${encodeURIComponent(`https://soot.win${typed}`)}` });
      expect(embed.json().title, slug).toBe(`Look ${slug}`);
    }
  });

  it("a profile nobody here knows gets the brand card, not one per key", async () => {
    const b = await brand();
    for (const pk of ["1".repeat(64), "ab".repeat(32)]) {
      expect((await png(`/og/page.png?path=${encodeURIComponent(`/profile/${pk}`)}`)).equals(b)).toBe(true);
      expect((await get(`/profile/${pk}`)).payload).toContain(nip19.npubEncode(pk).slice(0, 9));
    }
  });

  it("an unknown or garbled card path gets the brand card", async () => {
    const b = await brand();
    for (const url of ["/og/page.png", "/og/page.png?path=nope", "/og/page.png?path=%2Fnope%2Fx", `/og/page.png?path=${encodeURIComponent(`/profile/${"0".repeat(63)}`)}`]) {
      expect((await png(url)).equals(b), url).toBe(true);
    }
  });

  it("the unavailable page points at the brand card", async () => {
    const html = await missingPage();
    expect(meta(html, "og:image")).toBe("https://thewired.app/og/site.png");
    expect(meta(html, "twitter:card")).toBe("summary_large_image");
  });

  describe("spaces and invites", () => {
    beforeEach(async () => {
      await db.insert(spaces).values([
        { id: "sp-card", name: "ridge st basement", about: "Shows and tapes.", hostRelay: "wss://r.test", listed: true, memberCount: 214, createdAt: Date.now() },
        { id: "sp-card-hidden", name: "secret club", hostRelay: "wss://r.test", listed: false, memberCount: 3, createdAt: Date.now() },
      ]);
      await db.insert(invites).values([
        { code: "INV-CARD", spaceId: "sp-card-hidden", createdBy: KAI },
        { code: "INV-CARD-REVOKED", spaceId: "sp-card-hidden", createdBy: KAI, revoked: true },
      ]);
    });

    it("a space and an invite each get a card", async () => {
      for (const path of ["/space/sp-card", "/invite/INV-CARD"]) {
        const html = (await get(path)).payload;
        expect(meta(html, "og:image"), path).toBe(`https://thewired.app/og/page.png?path=${encodeURIComponent(path)}`);
        expect((await png(cardUrl(html))).equals(await brand()), path).toBe(false);
      }
    });

    it("the card route keeps the gate: unlisted spaces and dead invites get the brand card", async () => {
      const b = await brand();
      for (const path of ["/space/sp-card-hidden", "/invite/INV-CARD-REVOKED", "/invite/INV-CARD/sp-card"]) {
        expect((await png(`/og/page.png?path=${encodeURIComponent(path)}`)).equals(b), path).toBe(true);
      }
    });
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

    const wired = await server.inject({ method: "GET", url: `/embed/${nevent(note)}`, headers: WIRED });
    expect(wired.statusCode).toBe(200);
    expect(wired.payload).toContain('<p class="text">embed me</p>');
    expect(wired.payload).toContain('<a class="brand" href="https://thewired.app" target="_blank" rel="noopener">');
    expect(wired.payload).toContain(`<a href="https://thewired.app/${nevent(note)}" target="_blank" rel="noopener">View on The Wired ↗</a>`);
    expect(wired.payload).not.toContain("<script");
    expect(wired.payload).not.toContain('class="wordmark"');
    expect(String(wired.headers["content-security-policy"])).toBe(csp);
    expect(res.payload).not.toContain("View on The Wired");
  });

  it("opens every link in a new tab without handing over the opener, on both hosts", async () => {
    const quoted = await put(mk(1, [], "quoted words", LUNAR_SK));
    const note = await put(
      mk(1, [["p", LUNAR], ["q", quoted.id]], `hi nostr:${nip19.npubEncode(LUNAR)} see https://example.org/x and nostr:${nip19.noteEncode(quoted.id)}`),
    );
    for (const host of [SOOT, WIRED]) {
      const html = (await server.inject({ method: "GET", url: `/embed/${nevent(note)}`, headers: host })).payload;
      const anchors = html.match(/<a [^>]*>/g) ?? [];
      expect(anchors.length, host.host).toBeGreaterThan(3);
      for (const a of anchors) {
        expect(a, host.host).toContain('target="_blank"');
        expect(a, host.host).toMatch(/ rel="[^"]*\bnoopener\b[^"]*"/);
        expect(a.match(/ rel="/g)?.length, a).toBe(1);
      }
      // An outside link keeps its own rel.
      expect(html, host.host).toContain('href="https://example.org/x" rel="nofollow ugc noopener"');
    }
  });

  it("is the same generic card for every denial", async () => {
    const priv = await put(mk(1, [["h", "s"]], "hidden embed"));
    const embed = async (entity: string, host: { host: string }) =>
      (await server.inject({ method: "GET", url: `/embed/${entity}`, headers: host })).payload;
    const ghost = nip19.neventEncode({ id: "0".repeat(64) });
    const a = await embed(nevent(priv), WIRED);
    expect(a).toBe(await embed(ghost, WIRED));
    expect(a).toContain('<p class="stub">Nothing to see here</p>');
    expect(a).not.toContain("hidden embed");
    expect(a).not.toContain("View on The Wired");
    const s = await embed(nevent(priv), SOOT);
    expect(s).toBe(await embed(ghost, SOOT));
    expect(s).toContain("nothing to see here.");
    expect(s).not.toContain("hidden embed");
    expect(s).not.toBe(a);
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
    const long = `https://soot.win/music/track/${KAI}/${"x".repeat(300)}`;
    expect((await server.inject({ method: "GET", url: `/oembed?url=${encodeURIComponent(long)}` })).statusCode).toBe(404);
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
  it("serves both designs' fonts and images same-origin with a long cache", async () => {
    for (const [path, type] of [
      ["/_share/v1/fonts/nunito-800.woff2", "font/woff2"],
      ["/_share/v1/fonts/jetbrains-mono.woff2", "font/woff2"],
      ["/_share/v1/img/grain.png", "image/png"],
      ["/_share/v1/fonts/geist.woff2", "font/woff2"],
      ["/_share/v1/fonts/wired-wordmark.woff2", "font/woff2"],
      ["/_share/v1/img/wired-logo.png", "image/png"],
    ]) {
      const res = await server.inject({ method: "GET", url: path });
      expect(res.statusCode, path).toBe(200);
      expect(res.headers["content-type"]).toBe(type);
      expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(res.rawPayload.length).toBeGreaterThan(1000);
    }
    // The preview image's TTF copies are not served.
    for (const ttf of ["nunito-800.ttf", "geist-400.ttf", "geist-600.ttf", "wired-wordmark.ttf"]) {
      expect((await server.inject({ method: "GET", url: `/_share/v1/fonts/${ttf}` })).statusCode, ttf).toBe(404);
    }
    expect((await server.inject({ method: "GET", url: "/_share/v1/../../package.json" })).statusCode).toBe(404);
    for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect((await server.inject({ method: "GET", url: `/_share/v1/${name}` })).statusCode, name).toBe(404);
    }
  });

  it("every name is one the edge passes: lowercase letters, digits, / . _ -", () => {
    for (const name of Object.keys(SHARE_ASSET_FILES)) expect(name).toMatch(/^[a-z0-9/._-]+$/);
  });

  it("the pages load them from their own origin", async () => {
    const html = await missingPage({ host: "soot.win" });
    expect(html).toContain('url("/_share/v1/fonts/nunito-800.woff2")');
    expect(html).toContain('url("/_share/v1/img/grain.png")');
    expect(html).toContain("prefers-color-scheme:light");
    expect(html).toContain("--muted:#6b6862");
    expect(html).not.toContain("<script");

    const wired = await missingPage(WIRED);
    expect(wired).toContain('url("/_share/v1/fonts/geist.woff2")');
    expect(wired).toContain('url("/_share/v1/fonts/wired-wordmark.woff2")');
    expect(wired).toContain('src="/_share/v1/img/wired-logo.png"');
    expect(wired).toContain("prefers-color-scheme:light");
    expect(wired).toContain("--bg:hsl(228 10% 6.5%)");
    expect(wired).toContain("--bg:hsl(220 16% 97.5%)");
    expect(wired).not.toContain("<script");
    // Every file a page names is one that is served.
    for (const page of [html, wired]) {
      const named = [...page.matchAll(/\/_share\/v1\/([a-z0-9/._-]+)/g)].map((m) => m[1]);
      expect(named.length).toBeGreaterThan(1);
      for (const name of named) expect(Object.keys(SHARE_ASSET_FILES), name).toContain(name);
    }
  });
});

describe("how long an answer may be cached", () => {
  const surfaces = (ev: PublicEvent) => ({
    page: `/e/${nevent(ev)}`,
    embed: `/embed/${nevent(ev)}`,
    oembed: `/oembed?url=${encodeURIComponent(`https://soot.win/${nevent(ev)}`)}`,
    json: `/public/events/${nevent(ev)}`,
    card: `/og/${nevent(ev)}.png`,
  });
  const cachedFor = async (url: string) => (await get(url)).headers["cache-control"];

  it("five minutes, one when there is nothing to show, and an hour for a card either way", async () => {
    const note = await put(mk(1, [], "how long is this kept"));
    const priv = await put(mk(1, [["visibility", "private"]], "x"));
    for (const [ev, pageTime] of [[note, 300], [priv, 60], [mk(1, [], "never stored"), 60]] as Array<[PublicEvent, number]>) {
      for (const [surface, url] of Object.entries(surfaces(ev))) {
        expect(await cachedFor(url), surface).toBe(`public, max-age=${surface === "card" ? 3600 : pageTime}`);
      }
      expect((await get(surfaces(ev).oembed)).json().cache_age).toBe(pageTime);
    }
  });

  it("not at all when the database couldn't be asked, and the answer doesn't say so", async () => {
    const note = await put(mk(1, [], "still here in a moment"));
    const urls = Object.entries(surfaces(note));
    vi.spyOn(db, "execute").mockRejectedValue(new Error("database is away"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const [surface, url] of urls) expect(await cachedFor(url), surface).toBe("no-store");
      expect((await get(surfaces(note).oembed)).json().cache_age).toBe(0);
      expect((await get(surfaces(note).page)).payload).toBe(await missingPage());
    } finally {
      vi.restoreAllMocks();
    }
    for (const [surface, url] of urls) expect(await cachedFor(url), surface).toMatch(/^public, max-age=/);
    expect((await get(surfaces(note).page)).payload).toContain("still here in a moment");
  });

  it("not at all when any one of the reads behind it failed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await db.insert(spaces).values({ id: "sp-reads", name: "reads", hostRelay: "wss://r.test", listed: true, createdAt: Date.now() });
    await db.insert(spaceChannels).values({ id: "ch-reads", spaceId: "sp-reads", type: "chat", label: "reads" });
    await db.insert(invites).values({ code: "INV-READS", spaceId: "sp-reads", createdBy: KAI });
    await put(mk(31683, [["d", "reads-one"], ["title", "One"]]));
    const elsewhere = mk(1, [], "a note this server doesn't hold", LUNAR_SK);
    const urls = [
      `/e/${nevent(await richNote())}`,
      `/e/${nevent(await put(mk(6, [["e", elsewhere.id]], JSON.stringify(elsewhere))))}`,
      `/e/${naddr(await put(mk(33123, [["d", "reads"], ["title", "Reads"], ["a", `31683:${KAI}:reads-one`]])))}`,
      `/profile/${KAI}?section=music`,
      "/space/sp-reads/channel/ch-reads",
      "/invite/INV-READS",
    ];
    try {
      for (const url of urls) {
        // Read every 30 seconds, by a service with its own rule for a failure.
        await suspensionService.suspendedSet();
        await cachedFor(url); // whatever a first look writes down
        const { result: usual, queries } = await withFailingQuery(0, () => cachedFor(url));
        expect(usual, url).toBe("public, max-age=300");
        expect(queries, url).toBeGreaterThan(1);
        for (let nth = 1; nth <= queries; nth += 1) {
          const { result } = await withFailingQuery(nth, () => cachedFor(url));
          expect(result, `${url}, read ${nth} of ${queries}`).toBe("no-store");
        }
        expect(await cachedFor(url), url).toBe(usual);
      }
    } finally {
      vi.restoreAllMocks();
    }
  });
});
