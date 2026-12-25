/**
 * The edge's rules for the share hosts (services/proxy/Caddyfile) against this
 * server's router. The proxy decides from a path decoded and cleaned, and
 * passes on what was typed, so both have to agree on where it leads: whatever
 * gets through is a share page here, and every link the pages write does get
 * through. The patterns are read from the file; Caddy itself isn't run.
 */
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { createServer } from "../../src/server.js";
import { musicPath } from "../../src/services/share/model.js";

const CADDYFILE = readFileSync(resolve(process.cwd(), "../proxy/Caddyfile"), "utf8");

/** A top-level block of the file, by its first line. */
function block(head: string): string {
  const start = CADDYFILE.indexOf(`\n${head} {\n`);
  const end = CADDYFILE.indexOf("\n}\n", start);
  if (start < 0 || end < 0) throw new Error(`no "${head}" block in the Caddyfile`);
  return CADDYFILE.slice(start, end);
}

const ROUTES = block("(share_routes)");

/** One of its patterns. Go's `(?i)` in front is JavaScript's `i` flag. */
function pattern(before: string): RegExp {
  const at = ROUTES.indexOf(`${before} `);
  if (at < 0) throw new Error(`no "${before}" in the share routes`);
  const source = /^\S+/.exec(ROUTES.slice(at + before.length + 1))![0];
  return source.startsWith("(?i)") ? new RegExp(source.slice(4), "i") : new RegExp(source);
}

const REFUSED = pattern("@typed_path vars_regexp {http.request.uri}");
const SHARE = pattern("path_regexp share");
const ENTITY = pattern("path_regexp entity");
const EXTRA = pattern("path_regexp share_extra");
const FIXED = ["/.well-known/apple-app-site-association", "/.well-known/assetlinks.json", "/.well-known/nostr.json"];

/** What the proxy sends to the backend for `url`, or null when it doesn't. */
function passedOn(url: string): string | null {
  if (REFUSED.test(url)) return null;
  const at = url.indexOf("?");
  const query = at < 0 ? "" : url.slice(at);
  // As Caddy matches: decoded, dot segments resolved, double slashes merged.
  const path = posix.normalize(decodeURIComponent(at < 0 ? url : url.slice(0, at)));
  if (FIXED.includes(path) || SHARE.test(path) || EXTRA.test(path)) return url;
  const entity = ENTITY.exec(path);
  return entity ? `/e/${entity[1]}${query}` : null;
}

const PAGES = [
  "/music/:type/:pubkey/:slug", "/profile/:pubkey", "/space/*", "/invite/*", "/note/*", "/article/*", "/dm/*",
  "/e/*", "/og/*", "/embed/*", "/oembed", "/_share/v1/*", ...FIXED,
];

const PK = "ab".repeat(32);
const SHA = "cd".repeat(32);
const NOTE = `note1${"q".repeat(58)}`;

let server: FastifyInstance;
beforeAll(async () => {
  server = await createServer();
  // Ahead of every handler: say which route was picked.
  server.addHook("onRequest", async (request, reply) => reply.send({ route: request.routeOptions.url ?? null }));
});
afterAll(() => server.close());

const routeOf = async (url: string): Promise<string | null> =>
  ((await server.inject({ method: "GET", url })).json() as { route: string | null }).route;

describe("the share hosts at the edge", () => {
  it("both answer an ambiguous path before anything else", () => {
    expect(/^\thandle .*$/m.exec(ROUTES)![0]).toBe("\thandle @typed_path {");
    for (const host of ["thewired.app", "soot.win"]) {
      const site = block(host);
      const first = site.indexOf("import share_routes");
      expect(first, host).toBeGreaterThan(0);
      expect(site.indexOf("\thandle"), host).toBeGreaterThan(first);
    }
  });

  it("pass on every kind of page link, and the backend has a page for each", async () => {
    for (const [url, route] of [
      [`/${NOTE}`, "/e/*"],
      [`/${NOTE}?utm=a%2Fb`, "/e/*"],
      [`/note/${NOTE}`, "/note/*"],
      [`/article/naddr1${"q".repeat(40)}`, "/article/*"],
      [`/dm/npub1${"q".repeat(58)}`, "/dm/*"],
      ["/invite/abc123/e2e1-00ff", "/invite/*"],
      [`/profile/${PK}?section=music`, "/profile/:pubkey"],
      ["/space/abc_DEF-1/channel/general?m=00", "/space/*"],
      [`/music/album/${PK}/basement-tapes`, "/music/:type/:pubkey/:slug"],
      [`/og/${NOTE}.png`, "/og/*"],
      [`/og/page.png?path=${encodeURIComponent(`/music/track/${PK}/a%2Fb`)}`, "/og/*"],
      [`/embed/${NOTE}`, "/embed/*"],
      [`/oembed?url=${encodeURIComponent(`https://soot.win/note/${NOTE}`)}&format=json`, "/oembed"],
      ["/_share/v1/img/grain.png", "/_share/v1/*"],
      ["/.well-known/nostr.json?name=kai", "/.well-known/nostr.json"],
    ]) {
      const sent = passedOn(url);
      expect(sent, url).not.toBeNull();
      expect(await routeOf(sent!), url).toBe(route);
    }
  });

  it("pass on a release's page whatever its slug holds, or the release has no such page", async () => {
    const slugs = ["my-song", "a.b..c", "..hidden", "...", "x.", "caf\u00e9 one", "a:b&c", "100%", "a%2Fb", "what?", "#1", "\u66f2".repeat(100), "a".repeat(100)];
    for (const slug of slugs) {
      const url = musicPath("track", PK, slug);
      expect(url, slug).not.toBeNull();
      expect(passedOn(url!), slug).toBe(url);
      expect(await routeOf(url!), slug).toBe("/music/:type/:pubkey/:slug");
    }
    for (const slug of ["", ".", "..", "a/b", "a\\b", "a".repeat(101), "a\ud800b"]) {
      expect(musicPath("track", PK, slug), JSON.stringify(slug)).toBeNull();
    }
  });

  it("refuse a path whose segments aren't where they seem, in every spelling", () => {
    for (const url of [
      // An encoded slash or backslash.
      "/note%2Fx", "/%2Fnote/x", "/note%2fx?a=1", `/${SHA}%2F..%2Fnote%2Fx`, `/music%2Ftrack/${PK}/song`, `/music/track/${PK}/a%2Fb`,
      `/music/access/${PK}/x%2F..%2F..%2F..%2F..%2Fnote%2Fx`, "/.well-known%2Fnostr.json", "/note/a%5Cb", "/note/a%5cb",
      // A dot segment.
      "/music/browse/../../note/x", "/music/browse/%2e%2e/%2E%2E/note/x", "/spaces/.%2e/note/x", "/./note/x", "/note/%2e/x",
      "/note/x/..", "/note/x/.", "/note/x/..?a=1", "/_share/v1/../v1/img/grain.png",
    ]) {
      expect(passedOn(url), url).toBeNull();
      expect(REFUSED.test(url), url).toBe(true);
    }
  });

  it("never lead to anything but a page", async () => {
    // Every other route's first segments, then a page's path, joined in ways
    // that decode and clean to the page's path alone.
    const others = [`/${SHA}`, "/spaces/abc", "/music/browse", `/music/access/${PK}/x`, `/music/variants/${SHA}`, `/hls/${SHA}/v/x.m3u8`, "/profiles/x", "/admin/reports", "/upload"];
    const pages = ["note/x", `profile/${PK}`, `music/track/${PK}/s`, "space/abc", "invite/x", NOTE, `og/${NOTE}.png`, ".well-known/nostr.json"];
    const strayed: string[] = [];
    for (const other of others) {
      const up = other.split("/").length - 1;
      for (const page of pages) {
        for (const slash of ["/", "%2F", "%2f", "//", "/./", "%5C"]) {
          for (const dots of ["..", "%2e%2e", "%2E."]) {
            const there = page.split("/").join(slash);
            for (const url of [`${other}${`${slash}${dots}`.repeat(up)}${slash}${there}`, `/${there}${slash}${dots}${other}`, `/${there}`, `/${there}${slash}x`]) {
              const sent = passedOn(url);
              const route = sent === null ? null : await routeOf(sent);
              // No route is a plain 404 (a doubled slash fits none).
              if (route !== null && !PAGES.includes(route)) strayed.push(`${url} -> ${route}`);
            }
          }
        }
      }
    }
    expect(strayed).toEqual([]);
  });
});
