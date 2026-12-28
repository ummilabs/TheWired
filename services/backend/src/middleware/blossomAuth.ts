import { validateEvent, verifyEvent, type NostrEvent } from "nostr-tools";
import type { FastifyRequest } from "fastify";
import { config } from "../config.js";

export interface BlossomAuthOk {
  ok: true;
  pubkey: string;
  xTags: string[];
  /** `h` tag values; an upload carries at most one (a scoped upload). */
  hTags: string[];
  /** Does a `server` tag name this server? Without any the token is valid on
   *  every Blossom server, so whichever one received it can replay it here. */
  namesThisServer: boolean;
}

export interface BlossomAuthErr {
  ok: false;
  status: number;
  reason: string;
}

export type BlossomAuthResult = BlossomAuthOk | BlossomAuthErr;

/** Longest an upload/delete token may be valid for (expiration − created_at).
 *  A write token is minted right before the request; a long-lived one is a
 *  standing capability if it leaks. get/list tokens are read-only and keep the
 *  plain "not yet expired" rule. Our own apps mint 5 minutes. An hour is what
 *  the common Blossom client library mints unless told otherwise, so a lower
 *  limit here refuses every upload from the apps built on it. */
export const MAX_WRITE_TOKEN_LIFETIME_SEC = 60 * 60;

/**
 * The event in a `Nostr <base64>` header, or null when it isn't one. Buffer
 * reads both base64 alphabets: BUD-11 asks for the URL-safe one, many clients
 * send the standard one. The shape is checked here, before any rule looks at a
 * field, so a malformed event is a refused token and never an exception.
 */
function readToken(header: string): NostrEvent | null {
  let event: unknown;
  try {
    event = JSON.parse(Buffer.from(header.slice("Nostr ".length), "base64").toString("utf8"));
  } catch {
    return null;
  }
  return validateEvent(event) ? (event as NostrEvent) : null;
}

/**
 * Verify a Blossom kind 24242 Authorization header per BUD-11.
 */
export function verifyBlossomAuth(
  request: FastifyRequest,
  requiredAction: "upload" | "get" | "delete" | "list",
  requiredHash?: string,
): BlossomAuthResult {
  const header = request.headers.authorization;
  if (!header || !header.startsWith("Nostr ")) {
    return { ok: false, status: 401, reason: "Authorization required" };
  }

  const event = readToken(header);
  if (!event) {
    return { ok: false, status: 401, reason: "Token is not a base64 encoded Nostr event" };
  }

  // BUD-11: kind must be 24242
  if (event.kind !== 24242) {
    return { ok: false, status: 401, reason: "Event kind must be 24242" };
  }

  const tags = event.tags;

  // created_at must not be in the future (allow 60s clock drift)
  const now = Math.floor(Date.now() / 1000);
  if (event.created_at > now + 60) {
    return { ok: false, status: 401, reason: "Event created_at is in the future" };
  }

  // Expiration tag must exist and be in the future
  const expiration = getTagValue(tags, "expiration");
  const expiresAt = expiration ? parseInt(expiration, 10) : NaN;
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return { ok: false, status: 401, reason: "Missing or expired expiration tag" };
  }

  // t tag must match required action
  const action = getTagValue(tags, "t");
  if (action !== requiredAction) {
    return { ok: false, status: 401, reason: `Expected t=${requiredAction}, got t=${action}` };
  }

  // Write tokens are short-lived (see MAX_WRITE_TOKEN_LIFETIME_SEC).
  if (
    (requiredAction === "upload" || requiredAction === "delete") &&
    expiresAt - event.created_at > MAX_WRITE_TOKEN_LIFETIME_SEC
  ) {
    return { ok: false, status: 401, reason: `Token lifetime too long (max ${MAX_WRITE_TOKEN_LIFETIME_SEC}s)` };
  }

  // Server tag validation (if present): one `server` tag per server the token
  // may be used on (BUD-11); at least one must name this server.
  const serverTags = getTagValues(tags, "server");
  const namesThisServer = serverTags.some((v) => config.blossomServerNames.includes(serverHostname(v)));
  if (serverTags.length > 0 && !namesThisServer) {
    return { ok: false, status: 403, reason: "Server not authorized by auth token" };
  }

  // Scope tag: a scoped upload names exactly one space (docs/MEDIA_STORAGE.md §3).
  const hTags = getTagValues(tags, "h");
  if (hTags.some((v) => typeof v !== "string" || v.length === 0)) {
    return { ok: false, status: 400, reason: "Invalid h tag" };
  }
  if (requiredAction === "upload" && hTags.length > 1) {
    return { ok: false, status: 400, reason: "At most one h tag per upload" };
  }

  // x tag validation. A delete MUST name the blob: without an x tag the
  // token was a wildcard over every blob the signer owns until it expired.
  const xTags = getTagValues(tags, "x");
  if (requiredAction === "delete" && xTags.length === 0) {
    return { ok: false, status: 401, reason: "Delete token must carry an x tag naming the blob" };
  }
  if (requiredHash && xTags.length > 0 && !xTags.includes(requiredHash)) {
    return { ok: false, status: 403, reason: "Hash not authorized by auth token x-tags" };
  }

  // Verify schnorr signature (most expensive, do last)
  if (!verifyEvent(event)) {
    return { ok: false, status: 401, reason: "Invalid signature" };
  }

  return { ok: true, pubkey: event.pubkey, xTags, hTags, namesThisServer };
}

/** A `server` tag value as a bare lowercase hostname: BUD-11 sends just the
 *  hostname, older clients sent an origin URL; a port is ignored either way. */
function serverHostname(value: unknown): string {
  // A host name is at most 253 characters; anything longer matches nothing,
  // and a bounded input keeps this cheap before the signature is checked.
  if (typeof value !== "string" || value.length > 512) return "";
  const v = value.trim().toLowerCase();
  try {
    if (v.includes("://")) return new URL(v).hostname;
  } catch {
    return "";
  }
  const slash = v.indexOf("/");
  return (slash === -1 ? v : v.slice(0, slash)).replace(/:\d+$/, "");
}

function getTagValue(tags: string[][], name: string): string | undefined {
  return tags.find((t) => t[0] === name)?.[1];
}

function getTagValues(tags: string[][], name: string): string[] {
  return tags.filter((t) => t[0] === name).map((t) => t[1]);
}
