// Project notices: reading, validating and matching (docs/PROJECT_NOTICES.md).
//
// Pure functions shared by the app and the sending tool, so "would this app
// show this notice" has one answer. Nothing here fetches, stores or renders.
// Every reader is fail-closed and never throws: a document or a notice it
// cannot fully check is refused with a reason, not guessed at.

import {
  PROJECT_NOTICE_ACTION_LABELS,
  PROJECT_NOTICE_ALT,
  PROJECT_NOTICE_ARCHS,
  PROJECT_NOTICE_D_TAG,
  PROJECT_NOTICE_ID_RE,
  PROJECT_NOTICE_KIND,
  PROJECT_NOTICE_LINKS,
  PROJECT_NOTICE_MAX_CONTENT_LENGTH,
  PROJECT_NOTICE_MAX_FUTURE_SECS,
  PROJECT_NOTICE_MAX_LIFETIME_SECS,
  PROJECT_NOTICE_MAX_NOTICES,
  PROJECT_NOTICE_MAX_REVOKED,
  PROJECT_NOTICE_MAX_SHOWN,
  PROJECT_NOTICE_MAX_TAGS,
  PROJECT_NOTICE_PLATFORMS,
  PROJECT_NOTICE_SEVERITIES,
  PROJECT_NOTICE_TEXT_MAX,
  PROJECT_NOTICE_VERSION,
  type ProjectNotice,
  type ProjectNoticeAudience,
  type ProjectNoticeDocument,
  type ProjectNoticeKeys,
  type ProjectNoticeLinks,
  type ProjectNoticeSeverity,
  type ProjectNoticeTarget,
} from "@ishtarservices/shared-types/notices";
import { verifyEventSync, type VerifiableEvent } from "../crypto/verifyEvent";

// ── Versions ─────────────────────────────────────────────────────────────────

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  /** Pre-release identifiers; empty for a release. */
  pre: readonly (string | number)[];
}

// SemVer 2.0.0, exactly: three numeric parts without leading zeros, an
// optional pre-release, optional build metadata (ignored). No "v" prefix, no
// two-part versions: a bound that is not a version is a mistake to refuse,
// not something to interpret.
const SEMVER_RE =
  /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-((?:0|[1-9]\d{0,8}|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d{0,8}|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function parseVersion(text: unknown): ParsedVersion | null {
  if (typeof text !== "string" || text.length > 64) return null;
  const m = SEMVER_RE.exec(text);
  if (!m) return null;
  const pre = m[4] ? m[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part)) : [];
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre };
}

/**
 * SemVer precedence: negative when `a` comes before `b`. A pre-release comes
 * before its release (`0.8.3-beta.1` < `0.8.3`), numeric identifiers compare
 * as numbers and come before alphanumeric ones, and of two pre-releases that
 * agree as far as the shorter goes, the shorter comes first.
 */
export function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.pre.length === 0 || b.pre.length === 0) {
    if (a.pre.length === b.pre.length) return 0;
    return a.pre.length === 0 ? 1 : -1;
  }
  const shared = Math.min(a.pre.length, b.pre.length);
  for (let i = 0; i < shared; i += 1) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x < y ? -1 : 1;
    if (typeof x === "number") return -1;
    if (typeof y === "number") return 1;
    return x < y ? -1 : 1;
  }
  if (a.pre.length === b.pre.length) return 0;
  return a.pre.length < b.pre.length ? -1 : 1;
}

// ── Links ────────────────────────────────────────────────────────────────────

export type NoticeLink =
  | { kind: "site"; url: string }
  | { kind: "releases"; url: string }
  | { kind: "space"; url: string; spaceId: string; channelId: string | null };

const SPACE_PATH_RE = /^\/space\/([A-Za-z0-9_-]{1,128})(?:\/channel\/([A-Za-z0-9_-]{1,128}))?$/;

// `https://` + a lowercase host + a path of unreserved characters and `/`.
// Nothing else gets through: no credentials (`@`), port (`:`), query (`?`),
// fragment (`#`), percent-escape, backslash or whitespace.
const PLAIN_HTTPS_RE = /^https:\/\/([a-z0-9.-]+)(\/[A-Za-z0-9._~\-/]*)$/;

/**
 * Where an action leads, or null when it leads anywhere the allowlist does
 * not name. The text is held to a form so plain that it needs no URL parser
 * (and this package has none): a browser opens exactly the host and path
 * read here, because there is nothing in them for it to rewrite.
 */
export function classifyNoticeLink(
  url: unknown,
  links: ProjectNoticeLinks = PROJECT_NOTICE_LINKS,
): NoticeLink | null {
  if (typeof url !== "string" || url.length > 300) return null;
  const m = PLAIN_HTTPS_RE.exec(url);
  if (!m) return null;
  const host = m[1];
  const path = m[2];
  // Dot segments are the one thing a browser would still resolve.
  if (path.split("/").some((segment) => segment === "." || segment === "..")) return null;

  if (host === links.releases.host) {
    const base = links.releases.path;
    if (path === base || path.startsWith(`${base}/`)) return { kind: "releases", url };
  }
  if (host === links.spaces.host) {
    const m = SPACE_PATH_RE.exec(path);
    if (m && links.spaces.ids.includes(m[1])) {
      return { kind: "space", url, spaceId: m[1], channelId: m[2] ?? null };
    }
  }
  if (host === links.site.host && links.site.paths.includes(path)) return { kind: "site", url };
  return null;
}

// ── One notice ───────────────────────────────────────────────────────────────

export type NoticeCheck = { ok: true; notice: ProjectNotice } | { ok: false; reason: string };

export interface NoticeCheckOptions {
  /** `created_at` of the document the notice is in: lifetimes are counted from it. */
  createdAt: number;
  links?: ProjectNoticeLinks;
  /**
   * The sending tool's mode: also refuses what an app merely tolerates (a
   * field, platform, architecture or label it does not know), so a typo is
   * caught before it is signed.
   */
  strict?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKey(value: Record<string, unknown>, known: readonly string[]): string | null {
  for (const key of Object.keys(value)) if (!known.includes(key)) return key;
  return null;
}

/**
 * Code points a single line of plain text may not hold: controls, line and
 * paragraph separators, direction overrides and isolates, zero-width and
 * other invisible format characters. Compared as numbers, so this file holds
 * none of them.
 */
function forbiddenCodePoint(cp: number): boolean {
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return true;
  if (cp === 0xad || cp === 0x61c || cp === 0x180e || cp === 0xfeff) return true;
  if (cp >= 0x200b && cp <= 0x200f) return true;
  if (cp >= 0x2028 && cp <= 0x202e) return true;
  if (cp >= 0x2060 && cp <= 0x206f) return true;
  if (cp >= 0xfff9 && cp <= 0xfffb) return true;
  if (cp >= 0xe0000 && cp <= 0xe007f) return true;
  // A lone surrogate: not text.
  return cp >= 0xd800 && cp <= 0xdfff;
}

function textProblem(text: unknown): string | null {
  if (typeof text !== "string") return "text is missing";
  if (text.length === 0) return "text is empty";
  if (text.length > PROJECT_NOTICE_TEXT_MAX * 2) return "text is too long";
  if (text !== text.trim()) return "text starts or ends with a space";
  let count = 0;
  for (const ch of text) {
    count += 1;
    if (forbiddenCodePoint(ch.codePointAt(0) ?? 0)) return "text holds a control or invisible character";
  }
  if (count > PROJECT_NOTICE_TEXT_MAX) return "text is too long";
  return null;
}

function nameList(value: unknown, what: string): { names: string[] } | { reason: string } {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    return { reason: `${what} must list one to eight names (leave it out for everyone)` };
  }
  const names: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !/^[a-z0-9-]{1,24}$/.test(entry)) return { reason: `${what} holds a bad name` };
    if (!names.includes(entry)) names.push(entry);
  }
  return { names };
}

function checkTarget(raw: unknown, strict: boolean): { target: ProjectNoticeTarget } | { reason: string } {
  if (!isRecord(raw)) return { reason: "target is not an object" };
  // Not `strict` only: an app that cannot evaluate a targeting field must not
  // decide it is in the audience.
  const extra = unknownKey(raw, ["platforms", "arch", "versions"]);
  if (extra) return { reason: `target has a field this version does not know: ${extra}` };

  const target: ProjectNoticeTarget = {};
  if (raw.platforms !== undefined) {
    const list = nameList(raw.platforms, "target.platforms");
    if ("reason" in list) return list;
    if (strict) {
      const bad = list.names.find((n) => !(PROJECT_NOTICE_PLATFORMS as readonly string[]).includes(n));
      if (bad) return { reason: `unknown platform: ${bad}` };
    }
    target.platforms = list.names;
  }
  if (raw.arch !== undefined) {
    const list = nameList(raw.arch, "target.arch");
    if ("reason" in list) return list;
    if (strict) {
      const bad = list.names.find((n) => !(PROJECT_NOTICE_ARCHS as readonly string[]).includes(n));
      if (bad) return { reason: `unknown architecture: ${bad}` };
    }
    target.arch = list.names;
  }
  if (raw.versions !== undefined) {
    const range = raw.versions;
    if (!isRecord(range)) return { reason: "target.versions is not an object" };
    const extraBound = unknownKey(range, ["from", "below"]);
    if (extraBound) return { reason: `target.versions has a field this version does not know: ${extraBound}` };
    const from = range.from === undefined ? null : parseVersion(range.from);
    const below = range.below === undefined ? null : parseVersion(range.below);
    if (range.from !== undefined && !from) return { reason: "target.versions.from is not a version" };
    if (range.below !== undefined && !below) return { reason: "target.versions.below is not a version" };
    if (!from && !below) return { reason: "target.versions names no bound (leave it out for every version)" };
    if (from && below && compareVersions(from, below) >= 0) {
      return { reason: "target.versions is empty: from is not below `below`" };
    }
    target.versions = {};
    if (from) target.versions.from = range.from as string;
    if (below) target.versions.below = range.below as string;
  }
  return { target };
}

/**
 * Check one entry of a document and return it with only the fields this
 * version knows. An app drops an entry that fails; the tool refuses to sign.
 */
export function checkNotice(raw: unknown, options: NoticeCheckOptions): NoticeCheck {
  try {
    return checkNoticeInner(raw, options);
  } catch {
    return { ok: false, reason: "could not be read" };
  }
}

function checkNoticeInner(raw: unknown, { createdAt, links, strict = false }: NoticeCheckOptions): NoticeCheck {
  const fail = (reason: string): NoticeCheck => ({ ok: false, reason });
  if (!isRecord(raw)) return fail("not an object");
  if (strict) {
    const extra = unknownKey(raw, ["id", "severity", "text", "expires_at", "action", "target"]);
    if (extra) return fail(`unknown field: ${extra}`);
  }

  const { id, severity, text, expires_at: expiresAt } = raw;
  if (typeof id !== "string" || !PROJECT_NOTICE_ID_RE.test(id)) {
    return fail("id must be 1 to 40 of a-z, 0-9 and '-', not starting with '-'");
  }
  if (typeof severity !== "string" || !(PROJECT_NOTICE_SEVERITIES as readonly string[]).includes(severity)) {
    return fail("unknown severity");
  }
  const problem = textProblem(text);
  if (problem) return fail(problem);
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) return fail("expires_at is missing");
  if (expiresAt <= createdAt) return fail("expires_at is not after the document's date");
  if (expiresAt > createdAt + PROJECT_NOTICE_MAX_LIFETIME_SECS) {
    return fail("expires_at is more than 90 days after the document's date");
  }

  const notice: ProjectNotice = {
    id,
    severity: severity as ProjectNoticeSeverity,
    text: text as string,
    expires_at: expiresAt,
  };

  if (raw.action !== undefined) {
    const action = raw.action;
    if (!isRecord(action)) return fail("action is not an object");
    if (strict) {
      const extra = unknownKey(action, ["url", "label"]);
      if (extra) return fail(`unknown action field: ${extra}`);
    }
    // A notice whose link is not allowed is refused whole: without its link
    // it would say something else than what was signed.
    if (!classifyNoticeLink(action.url, links)) return fail("action.url is not on the allowlist");
    let label = "read";
    if (action.label !== undefined) {
      const known = typeof action.label === "string" && (PROJECT_NOTICE_ACTION_LABELS as readonly string[]).includes(action.label);
      if (known) label = action.label as string;
      else if (strict) return fail("unknown action label");
    }
    notice.action = { url: action.url as string, label };
  }

  if (raw.target !== undefined) {
    const checked = checkTarget(raw.target, strict);
    if ("reason" in checked) return fail(checked.reason);
    if (Object.keys(checked.target).length > 0) notice.target = checked.target;
  }
  return { ok: true, notice };
}

/**
 * Is this notice for this app, now? Every field of the target that is present
 * must match. An app that does not know its platform, architecture or version
 * is outside any audience that names one.
 */
export function noticeApplies(notice: ProjectNotice, audience: ProjectNoticeAudience, now: number): boolean {
  // Expired from the stated second on (NIP-40 leaves the boundary open; this is ours).
  if (notice.expires_at <= now) return false;
  const target = notice.target;
  if (!target) return true;
  if (target.platforms && !target.platforms.includes(audience.platform)) return false;
  if (target.arch && (audience.arch === null || !target.arch.includes(audience.arch))) return false;
  if (target.versions) {
    const own = parseVersion(audience.version);
    if (!own) return false;
    const from = target.versions.from === undefined ? null : parseVersion(target.versions.from);
    const below = target.versions.below === undefined ? null : parseVersion(target.versions.below);
    if (target.versions.from !== undefined && !from) return false;
    if (target.versions.below !== undefined && !below) return false;
    if (from && compareVersions(own, from) < 0) return false;
    if (below && compareVersions(own, below) >= 0) return false;
  }
  return true;
}

// ── The document ─────────────────────────────────────────────────────────────

/** A document whose envelope checked out. Its entries are still unchecked. */
export interface ReadNoticeDocument {
  /** The signed event, as received: what a cache keeps and a mirror serves. */
  event: VerifiableEvent;
  author: string;
  createdAt: number;
  /** Entries of `notices`, each to be passed to `checkNotice`. */
  entries: readonly unknown[];
  /**
   * Keys this document revokes, as listed: also ones this version does not
   * pin, so that whoever builds the next document from this one can repeat
   * them for the versions that do. Empty unless the recovery key signed it.
   */
  revokes: readonly string[];
}

export type NoticeDocumentRefusal =
  | "malformed"
  | "wrong-kind"
  | "wrong-address"
  | "unknown-key"
  | "too-large"
  | "from-the-future"
  | "bad-signature"
  | "bad-content"
  | "unknown-version";

export type NoticeDocumentRead =
  | { ok: true; document: ReadNoticeDocument }
  | { ok: false; reason: NoticeDocumentRefusal };

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

function isPinned(pubkey: string, keys: ProjectNoticeKeys): boolean {
  return keys.signing.includes(pubkey) || (keys.recovery !== null && keys.recovery === pubkey);
}

function asEvent(raw: unknown): VerifiableEvent | null {
  if (!isRecord(raw)) return null;
  const { id, pubkey, sig, kind, created_at: createdAt, tags, content } = raw;
  if (typeof id !== "string" || !HEX64.test(id)) return null;
  if (typeof pubkey !== "string" || !HEX64.test(pubkey)) return null;
  if (typeof sig !== "string" || !HEX128.test(sig)) return null;
  if (typeof kind !== "number" || !Number.isSafeInteger(kind)) return null;
  if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0) return null;
  if (typeof content !== "string") return null;
  if (!Array.isArray(tags) || tags.length > PROJECT_NOTICE_MAX_TAGS) return null;
  for (const tag of tags) {
    if (!Array.isArray(tag) || tag.length > 8) return null;
    for (const cell of tag) if (typeof cell !== "string" || cell.length > 256) return null;
  }
  // Rebuilt from the checked fields: nothing else a transport added rides along.
  return { id, pubkey, sig, kind, created_at: createdAt, tags: tags as string[][], content };
}

/**
 * Check a received event as a notice document: shape, kind, address, a pinned
 * author, size, date, signature, then the JSON envelope. The cheap checks come
 * first, so an event that is not ours never reaches the signature check.
 * Whether its author has since been revoked is `chooseNoticeDocument`'s part.
 */
export function readNoticeEvent(
  raw: unknown,
  { keys, now }: { keys: ProjectNoticeKeys; now: number },
): NoticeDocumentRead {
  const refuse = (reason: NoticeDocumentRefusal): NoticeDocumentRead => ({ ok: false, reason });
  try {
    const event = asEvent(raw);
    if (!event) return refuse("malformed");
    if (event.kind !== PROJECT_NOTICE_KIND) return refuse("wrong-kind");
    const address = event.tags.find((tag) => tag[0] === "d");
    if (!address || address[1] !== PROJECT_NOTICE_D_TAG) return refuse("wrong-address");
    if (!isPinned(event.pubkey, keys)) return refuse("unknown-key");
    if (event.content.length > PROJECT_NOTICE_MAX_CONTENT_LENGTH) return refuse("too-large");
    if (event.created_at > now + PROJECT_NOTICE_MAX_FUTURE_SECS) return refuse("from-the-future");
    if (!verifyEventSync(event)) return refuse("bad-signature");

    let body: unknown;
    try {
      body = JSON.parse(event.content);
    } catch {
      return refuse("bad-content");
    }
    if (!isRecord(body)) return refuse("bad-content");
    if (body.v !== PROJECT_NOTICE_VERSION) return refuse("unknown-version");
    if (!Array.isArray(body.notices) || body.notices.length > PROJECT_NOTICE_MAX_NOTICES) return refuse("bad-content");

    let revokes: string[] = [];
    if (body.revoked !== undefined) {
      const list = body.revoked;
      if (!Array.isArray(list) || list.length > PROJECT_NOTICE_MAX_REVOKED) return refuse("bad-content");
      for (const key of list) if (typeof key !== "string" || !HEX64.test(key)) return refuse("bad-content");
      // Only the recovery key revokes, and never itself. A key that is not
      // pinned here stays on the list: it has no say in this version, but an
      // older one may still pin it.
      if (keys.recovery !== null && event.pubkey === keys.recovery) {
        revokes = (list as string[]).filter((key) => key !== keys.recovery);
      }
    }
    return {
      ok: true,
      document: { event, author: event.pubkey, createdAt: event.created_at, entries: body.notices, revokes },
    };
  } catch {
    return refuse("malformed");
  }
}

export interface NoticeChoice {
  /** The document to show, or null when none stands. */
  document: ReadNoticeDocument | null;
  /** Every key known to be revoked, pinned here or not: what came in, plus what these events add. */
  revoked: string[];
  /** Why each refused copy was refused: the held one first, then the candidates in the order given. */
  refused: NoticeDocumentRefusal[];
}

/**
 * Of every copy at hand (the one kept from last time, what the relay sent,
 * what a mirror served), the document to show: the newest that reads, by an
 * author that is not revoked.
 *
 * `held` is the copy kept from last time, and passing it in is what refuses a
 * replay. An older document, however validly signed, loses to the one already
 * seen; so does a withdrawn notice, since withdrawing is publishing the
 * document without it. Its date was held against the clock when it was
 * accepted and is not again: with the clock set back it would otherwise count
 * as "from the future", and any older copy would take its place.
 *
 * Two documents of the same second are told apart the way NIP-01 does it: the
 * lower id stands.
 */
export function chooseNoticeDocument(
  candidates: readonly unknown[],
  {
    keys,
    now,
    revoked = [],
    held,
  }: { keys: ProjectNoticeKeys; now: number; revoked?: readonly string[]; held?: unknown },
): NoticeChoice {
  const read: ReadNoticeDocument[] = [];
  const refused: NoticeDocumentRefusal[] = [];
  if (held !== undefined && held !== null) {
    const result = readNoticeEvent(held, { keys, now: Number.POSITIVE_INFINITY });
    if (result.ok) read.push(result.document);
    else refused.push(result.reason);
  }
  for (const candidate of candidates) {
    const result = readNoticeEvent(candidate, { keys, now });
    if (result.ok) read.push(result.document);
    else refused.push(result.reason);
  }

  // Revocations first, from every recovery document at hand, so a revoked
  // key's document loses whatever its date.
  const allRevoked = new Set(revoked.filter((key) => key !== keys.recovery));
  for (const document of read) for (const key of document.revokes) allRevoked.add(key);

  let best: ReadNoticeDocument | null = null;
  for (const document of read) {
    if (allRevoked.has(document.author)) continue;
    if (
      !best ||
      document.createdAt > best.createdAt ||
      (document.createdAt === best.createdAt && document.event.id < best.event.id)
    ) {
      best = document;
    }
  }
  return { document: best, revoked: [...allRevoked].sort(), refused };
}

const SEVERITY_RANK: Record<ProjectNoticeSeverity, number> = { critical: 0, warning: 1, info: 2 };

/**
 * The notices of a document that this app shows now: entries that check out,
 * are for this audience and have not expired, the most severe first (document
 * order within a severity), at most `max`.
 */
export function noticesFor(
  document: ReadNoticeDocument | null,
  audience: ProjectNoticeAudience,
  now: number,
  { links, max = PROJECT_NOTICE_MAX_SHOWN }: { links?: ProjectNoticeLinks; max?: number } = {},
): ProjectNotice[] {
  if (!document) return [];
  const shown: ProjectNotice[] = [];
  const seen = new Set<string>();
  for (const entry of document.entries) {
    const checked = checkNotice(entry, { createdAt: document.createdAt, links });
    if (!checked.ok || seen.has(checked.notice.id)) continue;
    seen.add(checked.notice.id);
    if (noticeApplies(checked.notice, audience, now)) shown.push(checked.notice);
  }
  return shown
    .map((notice, index) => ({ notice, index }))
    .sort((a, b) => SEVERITY_RANK[a.notice.severity] - SEVERITY_RANK[b.notice.severity] || a.index - b.index)
    .slice(0, Math.max(0, max))
    .map((entry) => entry.notice);
}

// ── Writing (the sending tool) ───────────────────────────────────────────────

export interface UnsignedNoticeEvent {
  kind: number;
  pubkey: string;
  created_at: number;
  tags: string[][];
  content: string;
}

export type NoticeDocumentCheck = { ok: true; document: ProjectNoticeDocument } | { ok: false; reason: string };

/**
 * Check a whole document the way the tool must before signing it: every
 * notice in strict mode, ids unique, counts within the limits. The result
 * holds only known fields, in a fixed order.
 */
export function checkNoticeDocument(
  raw: { notices: readonly unknown[]; revoked?: readonly string[] },
  { createdAt, links }: { createdAt: number; links?: ProjectNoticeLinks },
): NoticeDocumentCheck {
  if (raw.notices.length > PROJECT_NOTICE_MAX_NOTICES) {
    return { ok: false, reason: `more than ${PROJECT_NOTICE_MAX_NOTICES} notices in one document` };
  }
  const notices: ProjectNotice[] = [];
  for (const entry of raw.notices) {
    const checked = checkNotice(entry, { createdAt, links, strict: true });
    if (!checked.ok) {
      const id = isRecord(entry) && typeof entry.id === "string" ? entry.id : "?";
      return { ok: false, reason: `notice ${id}: ${checked.reason}` };
    }
    if (notices.some((n) => n.id === checked.notice.id)) {
      return { ok: false, reason: `two notices share the id ${checked.notice.id}` };
    }
    notices.push(checked.notice);
  }
  const document: ProjectNoticeDocument = { v: PROJECT_NOTICE_VERSION, notices };
  if (raw.revoked && raw.revoked.length > 0) {
    if (raw.revoked.length > PROJECT_NOTICE_MAX_REVOKED) return { ok: false, reason: "too many revoked keys" };
    for (const key of raw.revoked) if (!HEX64.test(key)) return { ok: false, reason: "a revoked key is not 64 hex characters" };
    document.revoked = [...new Set(raw.revoked)].sort();
  }
  return { ok: true, document };
}

/**
 * The event to sign for a document. `previousCreatedAt` is the date of the
 * document being replaced: the new one is dated at least a second later, or a
 * relay would keep the old one (same second) and an app would refuse the new
 * one as a replay.
 */
export function buildNoticeEvent(
  document: ProjectNoticeDocument,
  { pubkey, now, previousCreatedAt = 0 }: { pubkey: string; now: number; previousCreatedAt?: number },
): UnsignedNoticeEvent {
  const content = JSON.stringify(document);
  if (content.length > PROJECT_NOTICE_MAX_CONTENT_LENGTH) throw new Error("the document is too large");
  return {
    kind: PROJECT_NOTICE_KIND,
    pubkey,
    created_at: Math.max(now, previousCreatedAt + 1),
    // No NIP-40 expiration tag, on purpose: each notice carries its own expiry
    // inside the signed content. If relays dropped the newest document when it
    // expired, any older signed copy could be published in its place.
    tags: [
      ["d", PROJECT_NOTICE_D_TAG],
      ["alt", PROJECT_NOTICE_ALT],
    ],
    content,
  };
}
