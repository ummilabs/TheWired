/**
 * The share preview model: what a share URL shows, resolved once and rendered
 * by every surface (the page, the embed card, oEmbed, the preview image and
 * the public JSON API).
 *
 * Everything an anonymous reader sees goes through the public gate
 * (services/publicEvents.ts): the shared event, a repost's original, the reply
 * parent, the quoted note and an album's tracks. A shared event that fails is
 * the `unavailable` page; a pulled-in one that fails is an `unavailable` card
 * inside the page. Neither says why.
 */
import { and, count, eq, sql } from "drizzle-orm";
import { db } from "../../db/connection.js";
import { spaces } from "../../db/schema/spaces.js";
import { spaceChannels } from "../../db/schema/channels.js";
import { channelOverrides } from "../../db/schema/permissions.js";
import { invites } from "../../db/schema/invites.js";
import type { Nip05State } from "../../db/schema/nip05.js";
import { config } from "../../config.js";
import { fetchPublicCatalogByPubkey, isListedPublicMusic } from "../musicVisibility.js";
import { nip05CheckService } from "../nip05CheckService.js";
import {
  ADDRESSABLE_KINDS,
  countPublicReplies,
  getPublicAddress,
  getPublicAddresses,
  getPublicEvent,
  getPublicProfiles,
  hasLocalAddressTrace,
  hasLocalTrace,
  hasLocalTraceOf,
  isAccountHidden,
  isRenderableKind,
  parseAddress,
  passesCodeGate,
  type PublicEvent,
  type PublicProfile,
} from "../publicEvents.js";
import { isEncryptedSpaceId } from "../../lib/encryptedSpace.js";
import { notBanned } from "../spaceStanding.js";
import { verifyEvent } from "../../lib/nostr/eventVerifier.js";
import { fetchPublicFromRelays } from "./relayFetch.js";
import { naddrFor, neventFor, npubFor, type ShareRef } from "./entity.js";
import {
  articleExcerpt,
  descriptionOf,
  durationOf,
  imetaImages,
  safeHttpUrl,
  safeHttpsUrl,
  scanRefs,
  segmentText,
  videoPoster,
  type ImageView,
  type Seg,
} from "./content.js";
import { drawable } from "./assets.js";

// ── Views ───────────────────────────────────────────────────────────────────

export interface AuthorView {
  pubkey: string;
  npub: string;
  name: string;
  /** The domain of the profile's nip05, only once it has confirmed the
   *  address: a claim could put any domain beside the name. */
  nip05Domain: string | null;
  picture: string | null;
  initial: string;
  color: string;
}

export type Card =
  | { type: "unavailable" }
  | {
      type: "note";
      kind: number;
      author: AuthorView;
      createdAt: number;
      segs: Seg[];
      image: ImageView | null;
      sensitive: boolean;
      href: string;
    }
  | { type: "article"; author: AuthorView; title: string; summary: string | null; image: ImageView | null; href: string }
  | {
      type: "music";
      musicType: MusicType;
      author: AuthorView;
      title: string;
      artist: string | null;
      image: string | null;
      href: string;
    }
  | { type: "profile"; author: AuthorView; href: string };

export type MusicType = "track" | "album" | "playlist";

export type ReplyContext = { type: "author"; author: AuthorView } | { type: "unavailable" };

interface PageBase {
  /** Path on the share host (query included for chat-message links). */
  canonicalPath: string;
  /** The `nostr:` id shown for other clients, or null. */
  nostrId: string | null;
  /** The entity /embed and /og take, or null when the page isn't embeddable. */
  entity: string | null;
}

export interface NotePage extends PageBase {
  type: "note";
  variant: "note" | "picture" | "video";
  kind: number;
  id: string;
  createdAt: number;
  author: AuthorView;
  repostedBy: AuthorView | null;
  replyTo: ReplyContext | null;
  title: string | null;
  segs: Seg[];
  plain: string;
  images: ImageView[];
  poster: ImageView | null;
  duration: number | null;
  quote: Card | null;
  replyCount: number;
  /** Text for the generated preview image, when this note gets one. */
  ogText: string | null;
}

export interface SensitivePage extends PageBase {
  type: "sensitive";
  kind: number;
  id: string;
  createdAt: number;
  author: AuthorView;
  repostedBy: AuthorView | null;
}

export interface ArticlePage extends PageBase {
  type: "article";
  id: string;
  createdAt: number;
  publishedAt: number;
  author: AuthorView;
  repostedBy: AuthorView | null;
  title: string;
  summary: string | null;
  image: ImageView | null;
  paragraphs: Seg[][];
  moreWords: number;
  readMinutes: number;
}

export interface TrackRow {
  n: number;
  title: string;
  duration: string | null;
  href: string;
}

export interface MusicPage extends PageBase {
  type: "music";
  musicType: MusicType;
  id: string;
  createdAt: number;
  author: AuthorView;
  repostedBy: AuthorView | null;
  title: string;
  artist: string | null;
  image: string | null;
  meta: string;
  tracks: TrackRow[];
}

export interface CatalogEntry {
  type: "track" | "album";
  title: string;
  path: string;
}

export interface ProfilePage extends PageBase {
  type: "profile";
  author: AuthorView;
  about: Seg[];
  aboutPlain: string;
  banner: string | null;
  catalog: CatalogEntry[] | null;
}

export interface SpacePage extends PageBase {
  type: "space";
  mode: "space" | "channel" | "message" | "invite";
  spaceId: string;
  name: string;
  picture: string | null;
  about: string | null;
  memberCount: number;
  channelCount: number;
  channel: string | null;
}

export interface UnavailablePage {
  type: "unavailable";
}

export type Page = NotePage | SensitivePage | ArticlePage | MusicPage | ProfilePage | SpacePage | UnavailablePage;

export const UNAVAILABLE: UnavailablePage = Object.freeze({ type: "unavailable" }) as UnavailablePage;

// ── Targets ─────────────────────────────────────────────────────────────────

export type ShareTarget =
  | { type: "entity"; ref: ShareRef; path: string }
  | { type: "music"; musicType: MusicType; pubkey: string; slug: string }
  | { type: "profile"; pubkey: string; section: "music" | null }
  | { type: "space"; spaceId: string; channelId: string | null; messageId: string | null; path: string }
  | { type: "invite"; code: string; spaceId: string | null; path: string };

// ── Helpers ─────────────────────────────────────────────────────────────────

const HEX64 = /^[0-9a-f]{64}$/;
const MUSIC_TYPE_BY_KIND: Record<number, MusicType> = { 31683: "track", 33123: "album", 30119: "playlist" };
const AVATAR_COLORS = ["#8c6f5a", "#5f6f7a", "#6f7a5f", "#7a5f6f", "#6a6f8c", "#8c7a5a", "#5a7a74", "#7a6a5f"];
const VIDEO_KINDS = new Set([21, 22, 34235, 34236]);
const NOTE_KINDS = new Set([1, 20, 21, 22, 34235, 34236]);

function tagValue(tags: string[][], name: string): string | undefined {
  const v = tags.find((t) => t[0] === name)?.[1];
  return typeof v === "string" ? v : undefined;
}

function cap(text: string | undefined | null, max: number): string | null {
  if (!text) return null;
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

export function isSensitive(tags: string[][]): boolean {
  return tags.some((t) => t[0] === "content-warning");
}

/** The relay we name in entities we write (only a wss:// one). */
function ourRelay(): string | undefined {
  return /^wss:\/\//.test(config.publicRelayUrl) ? config.publicRelayUrl : undefined;
}

/** An addressable event goes by its address, unless that is too long to write:
 *  then, like any other event, by its id. */
function entityOf(ev: PublicEvent): string {
  const naddr =
    ev.kind >= 30000 && ev.kind < 40000
      ? naddrFor(ev.kind, ev.pubkey, tagValue(ev.tags, "d") ?? "", ourRelay())
      : null;
  return naddr ?? neventFor(ev.id, ev.pubkey, ev.kind, ourRelay());
}

/** The longest slug the music page's route takes: Fastify's limit for one
 *  path parameter. */
const MAX_SLUG_CHARS = 100;

/** The /music page of a release, or null when its slug can't be one segment
 *  of a path: empty, too long, a dot segment, or with a slash in it, which the
 *  edge refuses (services/proxy/Caddyfile). Such a release is linked by its
 *  entity. */
export function musicPath(type: MusicType, pubkey: string, slug: string): string | null {
  if (!slug || slug.length > MAX_SLUG_CHARS || /^\.{1,2}$|[/\\\p{Cs}]/u.test(slug)) return null;
  return `/music/${type}/${pubkey}/${encodeURIComponent(slug)}`;
}

function musicPathOf(ev: PublicEvent): string | null {
  const type = MUSIC_TYPE_BY_KIND[ev.kind];
  return type ? musicPath(type, ev.pubkey, tagValue(ev.tags, "d") ?? "") : null;
}

/** The page of an event, as the pages link to it. */
function hrefOf(ev: PublicEvent): string {
  if (ev.kind === 0) return `/profile/${ev.pubkey}`;
  return musicPathOf(ev) ?? `/${entityOf(ev)}`;
}

function nip05Domain(nip05: string | null | undefined): string | null {
  if (!nip05 || nip05.length > 200) return null;
  const at = nip05.lastIndexOf("@");
  const domain = (at >= 0 ? nip05.slice(at + 1) : nip05).trim().toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) ? domain : null;
}

/** What a key is called that nobody here has a name for. */
export function shortNpub(npub: string): string {
  return `${npub.slice(0, 9)}…${npub.slice(-4)}`;
}

/** An account by its public profile, or by its key alone. */
function authorView(pubkey: string, profile?: PublicProfile, nip05State?: Nip05State): AuthorView {
  const npub = npubFor(pubkey);
  const name = cap(profile?.displayName || profile?.name, 64);
  return {
    pubkey,
    npub,
    name: name ?? shortNpub(npub),
    nip05Domain: nip05State === "confirmed" ? nip05Domain(profile?.nip05) : null,
    picture: safeHttpsUrl(profile?.picture),
    initial: name ? [...name][0].toLowerCase() : npub.slice(5, 6),
    color: AVATAR_COLORS[parseInt(pubkey.slice(0, 2), 16) % AVATAR_COLORS.length],
  };
}

/** Views for the accounts on a page, the ones it must name first. */
async function authorViews(pubkeys: Array<string | null | undefined>): Promise<Map<string, AuthorView>> {
  const wanted = [...new Set(pubkeys.filter((p): p is string => !!p && HEX64.test(p)))];
  const found = await getPublicProfiles(wanted);
  const profiles = new Map(found.map((p) => [p.pubkey, p]));
  const known = await nip05CheckService.statesFor(found);
  return new Map(wanted.map((pk) => [pk, authorView(pk, profiles.get(pk), known.get(pk)?.state)]));
}

function authorOf(views: Map<string, AuthorView>, pubkey: string): AuthorView {
  return views.get(pubkey) ?? authorView(pubkey);
}

function namesOf(views: Map<string, AuthorView>): Map<string, string> {
  return new Map([...views].map(([pk, v]) => [pk, v.name]));
}

function formatDuration(seconds: number | null): string | null {
  if (!seconds) return null;
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
    : `${m}:${String(sec).padStart(2, "0")}`;
}

function dedupeImages(list: ImageView[], max: number): ImageView[] {
  const seen = new Set<string>();
  const out: ImageView[] = [];
  for (const img of list) {
    if (seen.has(img.url)) continue;
    seen.add(img.url);
    out.push(img);
    if (out.length >= max) break;
  }
  return out;
}

// ── Resolution (gate + fetch-on-miss) ───────────────────────────────────────

type EventTarget = { id: string; relays?: string[]; author?: string; kind?: number };
type AddressTarget = { kind: number; pubkey: string; d: string; relays?: string[] };

/**
 * A public event by id: the database copy (full gate), else, when this server
 * holds no trace of it, a copy from the allowlisted relays. A copy whose
 * author deleted it here is refused once the author is known. Ids are hashes,
 * so the quick answer for a privately held id tells nothing to someone who
 * doesn't already have the id.
 *
 * An addressable event has one page, its current version's. The relay stores
 * no other version, so a row found here is that one. A copy from elsewhere may
 * be an older one, public then and private or deleted since, so it only says
 * which address to resolve. Or it is newer than the one stored here, when its
 * author went on in another app: then the relays say which one is current, and
 * if they can't, neither is shown.
 */
async function resolveEvent(t: EventTarget, embedded: PublicEvent | null = null): Promise<PublicEvent | null> {
  const ev = await getPublicEvent(t.id);
  if (ev) return ev;
  // A kind hint that can never render: nothing to look up.
  if (t.kind !== undefined && !isRenderableKind(t.kind)) return null;
  if (await hasLocalTrace(t.id)) return null;
  let found: PublicEvent | null = null;
  if (embedded && embedded.id === t.id) {
    if (passesCodeGate(embedded)) found = { ...embedded, created_at: Number(embedded.created_at) };
  } else if (config.shareFetchOnMiss) {
    found = await fetchPublicFromRelays({ type: "event", id: t.id, relays: t.relays, author: t.author });
  }
  if (!found) return null;
  if (!ADDRESSABLE_KINDS.has(found.kind)) return (await hasLocalTraceOf(found)) ? null : found;
  const address = { kind: found.kind, pubkey: found.pubkey, d: tagValue(found.tags, "d") ?? "", relays: t.relays };
  const current = await resolveAddress(address);
  if (!current || current.created_at >= found.created_at) return current;
  const newest = await fetchPublicFromRelays({ type: "address", ...address, inHand: found });
  return newest && !(await hasLocalTraceOf(newest)) ? newest : null;
}

/**
 * The newest public version of an address: the database copy (full gate),
 * else a copy from the allowlisted relays when this server holds no trace of
 * the address. The relays are asked even when it does hold one (the answer is
 * then thrown away): addresses are guessable (`31683:<artist>:demo`), so a
 * private or deleted address must take as long to refuse as a missing one.
 */
async function resolveAddress(t: AddressTarget): Promise<PublicEvent | null> {
  const ev = await getPublicAddress(t.kind, t.pubkey, t.d);
  if (ev) return ev;
  if (!ADDRESSABLE_KINDS.has(t.kind) || !config.shareFetchOnMiss) return null;
  const [found, trace] = await Promise.all([
    fetchPublicFromRelays({ type: "address", ...t }),
    hasLocalAddressTrace(t.kind, t.pubkey, t.d),
  ]);
  if (trace || !found) return null;
  // The version found elsewhere: deleted here by id, or removed by an operator?
  return (await hasLocalTraceOf(found)) ? null : found;
}

async function resolveRef(ref: ShareRef): Promise<PublicEvent | null> {
  if (ref.type === "event") return resolveEvent(ref);
  if (ref.type === "address") return resolveAddress(ref);
  return null;
}

/**
 * A repost's original. The database copy (full gate) wins; the JSON in the
 * repost's content is used only when this server has no trace of the event
 * at all, and only if its signature verifies and it passes the gate.
 */
async function repostOriginal(repost: PublicEvent): Promise<PublicEvent | null> {
  const eTag = repost.tags.find((t) => t[0] === "e" && HEX64.test(t[1] ?? ""));
  const aTag = repost.tags.find((t) => t[0] === "a" && parseAddress(t[1] ?? ""));
  let embedded: PublicEvent | null = null;
  if (repost.content.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(repost.content) as PublicEvent;
      if (parsed && typeof parsed === "object" && verifyEvent(parsed)) embedded = parsed;
    } catch {
      embedded = null;
    }
  }
  if (eTag) {
    const author = repost.tags.find((t) => t[0] === "p" && HEX64.test(t[1] ?? ""))?.[1];
    return resolveEvent({ id: eTag[1], relays: eTag[2] ? [eTag[2]] : [], author }, embedded);
  }
  if (aTag && repost.kind === 16) {
    const addr = parseAddress(aTag[1])!;
    return resolveAddress({ ...addr, relays: aTag[2] ? [aTag[2]] : [] });
  }
  return null;
}

/** NIP-10: the event a kind-1 note replies to. */
export function replyParent(tags: string[][]): { id: string; relays: string[] } | null {
  const es = tags.filter((t) => t[0] === "e" && HEX64.test(t[1] ?? ""));
  if (es.length === 0) return null;
  const pick = es.find((t) => t[3] === "reply") ?? es.find((t) => t[3] === "root");
  if (pick) return { id: pick[1], relays: pick[2] ? [pick[2]] : [] };
  if (es.every((t) => !t[3])) {
    const last = es[es.length - 1];
    return { id: last[1], relays: last[2] ? [last[2]] : [] };
  }
  return null;
}

/** The quoted event: the first `q` tag, else the first event ref in the text. */
function quoteOf(ev: PublicEvent, events: ReturnType<typeof scanRefs>["events"]): { ref: ShareRef; bech32: string | null } | null {
  for (const t of ev.tags) {
    if (t[0] !== "q" || !t[1]) continue;
    const relays = t[2] && /^wss?:\/\//.test(t[2]) ? [t[2]] : [];
    if (HEX64.test(t[1])) {
      const bech32 = events.find((e) => e.ref.type === "event" && e.ref.id === t[1])?.bech32 ?? null;
      return { ref: { type: "event", id: t[1], relays }, bech32 };
    }
    const addr = parseAddress(t[1]);
    if (addr) {
      const bech32 =
        events.find(
          (e) => e.ref.type === "address" && e.ref.kind === addr.kind && e.ref.pubkey === addr.pubkey && e.ref.d === addr.d,
        )?.bech32 ?? null;
      return { ref: { type: "address", ...addr, relays }, bech32 };
    }
  }
  const first = events[0];
  return first ? { ref: first.ref, bech32: first.bech32 } : null;
}

// ── Cards ───────────────────────────────────────────────────────────────────

function cardFor(ev: PublicEvent, views: Map<string, AuthorView>): Card {
  const author = authorOf(views, ev.pubkey);
  const href = hrefOf(ev);
  if (ev.kind === 0) return { type: "profile", author, href };
  const sensitive = isSensitive(ev.tags);
  const musicType = MUSIC_TYPE_BY_KIND[ev.kind];
  if (musicType && !sensitive) {
    return {
      type: "music",
      musicType,
      author,
      title: cap(tagValue(ev.tags, "title"), 120) ?? "untitled",
      artist: cap(tagValue(ev.tags, "artist"), 120),
      image: safeHttpUrl(tagValue(ev.tags, "image") ?? tagValue(ev.tags, "thumb")),
      href,
    };
  }
  if (ev.kind === 30023 && !sensitive) {
    const image = safeHttpsUrl(tagValue(ev.tags, "image"));
    return {
      type: "article",
      author,
      title: cap(tagValue(ev.tags, "title"), 160) ?? "untitled",
      summary: cap(tagValue(ev.tags, "summary"), 200),
      image: image ? { url: image, width: null, height: null, alt: null } : null,
      href,
    };
  }
  if (sensitive || !NOTE_KINDS.has(ev.kind)) {
    return { type: "note", kind: ev.kind, author, createdAt: ev.created_at, segs: [], image: null, sensitive, href };
  }
  const text = VIDEO_KINDS.has(ev.kind) || ev.kind === 20
    ? [tagValue(ev.tags, "title"), ev.content].filter(Boolean).join("\n")
    : ev.content;
  const seg = segmentText(text, { names: namesOf(views), maxChars: 280 });
  const image =
    (VIDEO_KINDS.has(ev.kind) ? videoPoster(ev.tags) : null) ??
    imetaImages(ev.tags)[0] ??
    (seg.images[0] ? { url: seg.images[0], width: null, height: null, alt: null } : null);
  return { type: "note", kind: ev.kind, author, createdAt: ev.created_at, segs: seg.segs, image, sensitive: false, href };
}

// ── Pages ───────────────────────────────────────────────────────────────────

/** The page for a share target. */
export async function buildPage(target: ShareTarget): Promise<Page> {
  switch (target.type) {
    case "entity":
      return entityPage(target.ref, target.path);
    case "music": {
      const kind = { track: 31683, album: 33123, playlist: 30119 }[target.musicType];
      const ev = await resolveAddress({ kind, pubkey: target.pubkey, d: target.slug });
      return ev ? eventPage(ev, hrefOf(ev), null) : UNAVAILABLE;
    }
    case "profile":
      return profilePage(target.pubkey, target.section, `/profile/${target.pubkey}${target.section === "music" ? "?section=music" : ""}`);
    case "space":
      return spacePage(target);
    case "invite":
      return invitePage(target);
  }
}

async function entityPage(ref: ShareRef, path: string): Promise<Page> {
  if (ref.type === "profile") return profilePage(ref.pubkey, null, path);
  const ev = await resolveRef(ref);
  if (!ev) return UNAVAILABLE;
  return eventPage(ev, path, null);
}

/** The page for a public event. `repost` is set when it came via a repost. */
async function eventPage(ev: PublicEvent, path: string, repost: PublicEvent | null): Promise<Page> {
  if (ev.kind === 0) return repost ? UNAVAILABLE : profilePage(ev.pubkey, null, path);
  if (ev.kind === 6 || ev.kind === 16) {
    if (repost) return UNAVAILABLE; // no reposts of reposts
    const original = await repostOriginal(ev);
    if (!original || original.kind === 0 || original.kind === 6 || original.kind === 16) return UNAVAILABLE;
    return eventPage(original, path, ev);
  }
  const sensitive = isSensitive(ev.tags) || (repost !== null && isSensitive(repost.tags));
  if (sensitive) {
    const views = await authorViews([ev.pubkey, repost?.pubkey]);
    return {
      type: "sensitive",
      kind: ev.kind,
      id: ev.id,
      createdAt: ev.created_at,
      author: authorOf(views, ev.pubkey),
      repostedBy: repost ? authorOf(views, repost.pubkey) : null,
      canonicalPath: path,
      nostrId: entityOf(ev),
      entity: entityOf(ev),
    };
  }
  if (MUSIC_TYPE_BY_KIND[ev.kind]) return musicPage(ev, repost);
  if (ev.kind === 30023) return articlePage(ev, path, repost);
  if (NOTE_KINDS.has(ev.kind)) return notePage(ev, path, repost);
  return UNAVAILABLE;
}

async function notePage(ev: PublicEvent, path: string, repost: PublicEvent | null): Promise<NotePage> {
  const refs = scanRefs(ev.content);
  const quote = quoteOf(ev, refs.events);
  const parent = ev.kind === 1 ? replyParent(ev.tags) : null;
  const [quoteEv, parentEv, replyCount] = await Promise.all([
    quote ? resolveRef(quote.ref) : Promise.resolve(null),
    parent ? resolveEvent(parent) : Promise.resolve(null),
    countPublicReplies(ev.id),
  ]);
  const quoteRefs = quoteEv && NOTE_KINDS.has(quoteEv.kind) ? scanRefs(quoteEv.content).profiles : [];
  const views = await authorViews([
    ev.pubkey,
    repost?.pubkey,
    parentEv?.pubkey,
    quoteEv?.pubkey,
    ...refs.profiles,
    ...quoteRefs,
  ]);
  const names = namesOf(views);

  const isVideo = VIDEO_KINDS.has(ev.kind);
  const title = ev.kind === 20 || isVideo ? cap(tagValue(ev.tags, "title"), 160) : null;
  const seg = segmentText(ev.content, { names, skipRef: quote?.bech32 ?? null, maxChars: 1500 });
  const images = isVideo
    ? []
    : dedupeImages(
        [...imetaImages(ev.tags), ...seg.images.map((url) => ({ url, width: null, height: null, alt: null }))],
        4,
      );
  const poster = isVideo ? videoPoster(ev.tags) : null;
  const variant = ev.kind === 20 ? "picture" : isVideo ? "video" : "note";

  // The text for the generated preview image (text-only notes): emoji taken
  // out, null when the fonts can't draw it (the card then shows the author).
  const ogPlain = seg.segs
    .filter((s) => s.t !== "ref")
    .map((s) => (s.t === "text" ? s.v : s.t === "mention" ? `@${s.name}` : s.t === "tag" ? s.v : s.t === "link" ? s.label : "\n"))
    .join("")
    .replace(/\n{2,}/g, "\n")
    .trim();
  const ogText = variant === "note" && images.length === 0 ? drawable(ogPlain) : null;

  return {
    type: "note",
    variant,
    kind: ev.kind,
    id: ev.id,
    createdAt: ev.created_at,
    author: authorOf(views, ev.pubkey),
    repostedBy: repost ? authorOf(views, repost.pubkey) : null,
    replyTo: parent ? (parentEv ? { type: "author", author: authorOf(views, parentEv.pubkey) } : { type: "unavailable" }) : null,
    title,
    segs: seg.segs,
    plain: seg.plain,
    images,
    poster,
    duration: isVideo ? durationOf(ev.tags) : null,
    quote: quote ? (quoteEv ? cardFor(quoteEv, views) : { type: "unavailable" }) : null,
    replyCount,
    ogText,
    canonicalPath: path,
    nostrId: entityOf(ev),
    entity: entityOf(ev),
  };
}

async function articlePage(ev: PublicEvent, path: string, repost: PublicEvent | null): Promise<ArticlePage> {
  const refs = scanRefs(ev.content);
  const views = await authorViews([ev.pubkey, repost?.pubkey, ...refs.profiles]);
  const names = namesOf(views);
  const excerpt = articleExcerpt(ev.content);
  const image = safeHttpsUrl(tagValue(ev.tags, "image"));
  const published = Number(tagValue(ev.tags, "published_at"));
  return {
    type: "article",
    id: ev.id,
    createdAt: ev.created_at,
    publishedAt: Number.isInteger(published) && published > 0 ? published : ev.created_at,
    author: authorOf(views, ev.pubkey),
    repostedBy: repost ? authorOf(views, repost.pubkey) : null,
    title: cap(tagValue(ev.tags, "title"), 200) ?? "untitled",
    summary: cap(tagValue(ev.tags, "summary"), 300),
    image: image ? { url: image, width: null, height: null, alt: null } : null,
    paragraphs: excerpt.paragraphs.map((p) => segmentText(p, { names, keepImages: true, maxChars: 900 }).segs),
    moreWords: excerpt.moreWords,
    readMinutes: Math.max(1, Math.round(excerpt.totalWords / 200)),
    canonicalPath: path,
    nostrId: entityOf(ev),
    entity: entityOf(ev),
  };
}

async function musicPage(ev: PublicEvent, repost: PublicEvent | null): Promise<MusicPage> {
  const musicType = MUSIC_TYPE_BY_KIND[ev.kind];
  const tracks: TrackRow[] = [];
  let total = 0;
  if (musicType !== "track") {
    const refs = ev.tags
      .filter((t) => t[0] === "a")
      .map((t) => parseAddress(t[1] ?? ""))
      .filter((r): r is NonNullable<typeof r> => r !== null && r.kind === 31683);
    const rows = await getPublicAddresses(refs);
    rows.forEach((row, i) => {
      const seconds = durationOf(row.tags);
      total += seconds ?? 0;
      tracks.push({
        n: i + 1,
        title: cap(tagValue(row.tags, "title"), 120) ?? "untitled",
        duration: formatDuration(seconds),
        href: hrefOf(row),
      });
    });
  }
  const views = await authorViews([ev.pubkey, repost?.pubkey]);
  const year = new Date(ev.created_at * 1000).getUTCFullYear();
  const meta =
    musicType === "track"
      ? [musicType, formatDuration(durationOf(ev.tags)), cap(tagValue(ev.tags, "genre"), 40)?.toLowerCase(), String(year)]
      : [
          musicType,
          `${tracks.length} ${tracks.length === 1 ? "track" : "tracks"}`,
          total > 0 ? `${Math.max(1, Math.round(total / 60))} min` : null,
          musicType === "album" ? String(year) : null,
        ];
  return {
    type: "music",
    musicType,
    id: ev.id,
    createdAt: ev.created_at,
    author: authorOf(views, ev.pubkey),
    repostedBy: repost ? authorOf(views, repost.pubkey) : null,
    title: cap(tagValue(ev.tags, "title"), 160) ?? "untitled",
    artist: cap(tagValue(ev.tags, "artist"), 120),
    image: safeHttpUrl(tagValue(ev.tags, "image") ?? tagValue(ev.tags, "thumb")),
    meta: meta.filter(Boolean).join(" · "),
    tracks,
    canonicalPath: hrefOf(ev),
    nostrId: entityOf(ev),
    entity: entityOf(ev),
  };
}

async function profilePage(pubkey: string, section: "music" | null, path: string): Promise<Page> {
  if (!HEX64.test(pubkey) || (await isAccountHidden(pubkey))) return UNAVAILABLE;
  const [views, [profile]] = await Promise.all([authorViews([pubkey]), getPublicProfiles([pubkey])]);
  const author = authorOf(views, pubkey);
  const about = segmentText(profile?.about ?? "", { names: new Map(), keepImages: true, maxChars: 400 });
  let catalog: CatalogEntry[] | null = null;
  if (section === "music") {
    // The catalog query finds the listed releases; the public gate then reads
    // the newest version of each, so a deleted, removed, expired or since-
    // private release, or one since taken off the catalog, is left out.
    const listed = await fetchPublicCatalogByPubkey(pubkey);
    const releases = await getPublicAddresses(
      listed.map((r) => ({ kind: r.kind, pubkey, d: tagValue(r.tags, "d") ?? "" })),
    );
    catalog = releases
      .filter((r) => isListedPublicMusic(r.tags))
      .map((r) => {
        const type: "track" | "album" = r.kind === 33123 ? "album" : "track";
        return { type, title: cap(tagValue(r.tags, "title"), 120) ?? "untitled", path: hrefOf(r) };
      });
  }
  return {
    type: "profile",
    author,
    about: about.segs,
    aboutPlain: about.plain,
    banner: safeHttpsUrl(profile?.banner),
    catalog,
    canonicalPath: path,
    nostrId: author.npub,
    entity: author.npub,
  };
}

async function listedSpace(spaceId: string) {
  if (!spaceId || isEncryptedSpaceId(spaceId)) return null;
  const [space] = await db
    .select({ id: spaces.id, name: spaces.name, about: spaces.about, picture: spaces.picture, memberCount: spaces.memberCount })
    .from(spaces)
    .where(and(eq(spaces.id, spaceId), eq(spaces.listed, true)))
    .limit(1);
  return space ?? null;
}

/**
 * The channel count and the linked channel's label, counting only channels
 * open to every member: not admin-only, and no role denied VIEW_CHANNEL on
 * them. A restricted channel's name is for the people who can see it.
 */
async function channelFacts(spaceId: string, channelId: string | null) {
  const open = and(
    eq(spaceChannels.spaceId, spaceId),
    eq(spaceChannels.adminOnly, false),
    sql`NOT EXISTS (SELECT 1 FROM ${channelOverrides}
                    WHERE ${channelOverrides.channelId} = ${spaceChannels.id}
                      AND ${channelOverrides.permission} = 'VIEW_CHANNEL'
                      AND ${channelOverrides.effect} = 'deny')`,
  );
  const [[total], [channel]] = await Promise.all([
    db.select({ n: count() }).from(spaceChannels).where(open),
    channelId
      ? db
          .select({ label: spaceChannels.label })
          .from(spaceChannels)
          .where(and(open, eq(spaceChannels.id, channelId)))
          .limit(1)
      : Promise.resolve([undefined]),
  ]);
  return { channelCount: Number(total?.n ?? 0), channel: channel?.label ? cap(channel.label, 60) : null };
}

async function spacePage(t: Extract<ShareTarget, { type: "space" }>): Promise<Page> {
  const space = await listedSpace(t.spaceId);
  if (!space) return UNAVAILABLE;
  const facts = await channelFacts(space.id, t.channelId);
  const mode = t.channelId && t.messageId ? "message" : t.channelId ? "channel" : "space";
  return {
    type: "space",
    mode,
    spaceId: space.id,
    name: cap(space.name, 100) ?? "space",
    picture: safeHttpsUrl(space.picture),
    about: cap(space.about, 300),
    memberCount: space.memberCount ?? 0,
    channelCount: facts.channelCount,
    channel: facts.channel,
    canonicalPath: t.path,
    nostrId: null,
    entity: null,
  };
}

async function invitePage(t: Extract<ShareTarget, { type: "invite" }>): Promise<Page> {
  if (!t.code || t.code.length > 128) return UNAVAILABLE;
  const [row] = await db
    .select({ invite: invites, name: spaces.name, about: spaces.about, picture: spaces.picture, memberCount: spaces.memberCount })
    .from(invites)
    .innerJoin(spaces, eq(invites.spaceId, spaces.id))
    // The invite of someone who is banned from the space is no invite: the
    // same as in routes/invites.ts, which is where it would be used.
    .where(and(eq(invites.code, t.code), notBanned(invites.spaceId, invites.createdBy)))
    .limit(1);
  if (!row) return UNAVAILABLE;
  const inv = row.invite;
  const usable =
    !inv.revoked &&
    !(inv.expiresAt && inv.expiresAt < Date.now()) &&
    !(inv.maxUses && inv.useCount >= inv.maxUses) &&
    (!t.spaceId || t.spaceId === inv.spaceId) &&
    !isEncryptedSpaceId(inv.spaceId);
  if (!usable) return UNAVAILABLE;
  const facts = await channelFacts(inv.spaceId, null);
  return {
    type: "space",
    mode: "invite",
    spaceId: inv.spaceId,
    name: cap(row.name, 100) ?? "space",
    picture: safeHttpsUrl(row.picture),
    about: cap(row.about, 300),
    memberCount: row.memberCount ?? 0,
    channelCount: facts.channelCount,
    channel: null,
    canonicalPath: t.path,
    nostrId: null,
    entity: null,
  };
}

// ── Plain summaries (og:description, oEmbed title, JSON) ────────────────────

export function describe(page: Exclude<Page, UnavailablePage>): string {
  switch (page.type) {
    case "note":
      return descriptionOf(page.plain) || (page.title ?? (page.variant === "picture" ? "a picture" : page.variant === "video" ? "a video" : "a post"));
    case "sensitive":
      return "sensitive post";
    case "article":
      return page.summary ?? descriptionOf(page.paragraphs[0]?.map((s) => (s.t === "text" ? s.v : s.t === "mention" ? `@${s.name}` : s.t === "tag" ? s.v : s.t === "link" ? s.label : " ")).join("") ?? "");
    case "music":
      return page.meta;
    case "profile":
      return descriptionOf(page.aboutPlain) || `${page.author.name}`;
    case "space":
      if (page.mode === "message") return "This message is for members. Join the space to read it.";
      return page.about ? descriptionOf(page.about) : `${page.memberCount} ${page.memberCount === 1 ? "member" : "members"}`;
  }
}
