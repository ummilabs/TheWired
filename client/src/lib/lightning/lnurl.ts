/**
 * LNURL-pay helpers for NIP-57 zaps.
 *
 * Transport: on desktop (Tauri) we use the native HTTP plugin, which bypasses browser
 * CORS — LNURL endpoints live on arbitrary lightning-address domains. On web we use the
 * browser `fetch` (a gateway proxy fallback is a future addition; see PACKAGES_DESIGN.md).
 */
import { encodeBytes } from "nostr-tools/nip19";
import type { NostrEvent } from "../../types/nostr";
import { createLogger } from "../debug/logger";
import { assertSafeFetchUrl } from "../security/ssrfGuard";

const lnurlLog = createLogger("lnurl");

/** How many redirect hops to follow (re-validating each) before giving up. */
const MAX_REDIRECTS = 4;

/** For a whole request, redirects and body included. */
const TIMEOUT_MS = 15_000;

/** Answers are a few hundred bytes; metadata with a picture in it can reach 150 kB. */
const MAX_BYTES = 512 * 1024;

/** Longest comment where the provider takes zaps and names no limit. The comment is part
 *  of the signed request, and that has to fit in a URL. */
const ZAP_COMMENT_MAX = 500;

const INVALID = "Invalid LNURL-pay response.";

const isTauri =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/**
 * Fetch an LNURL endpoint whose URL was built from UNTRUSTED profile data
 * (lud16 / lud06 / a server-supplied `callback`). Every URL — and every redirect
 * hop — is host-validated by the SSRF guard before a request leaves the machine,
 * so a malicious address can't point the client at loopback / LAN / cloud-metadata
 * hosts. See lib/security/ssrfGuard.ts.
 */
async function lnurlFetch(rawUrl: string, signal: AbortSignal): Promise<Response> {
  let url = assertSafeFetchUrl(rawUrl);
  if (!isTauri) {
    // Web build (not yet shipped): the browser's CORS + mixed-content policy is
    // the backstop for redirect hops — fetch() won't let us re-validate them.
    return fetch(url, { signal });
  }
  // Desktop: the reqwest-backed plugin bypasses CORS + mixed-content, so we must
  // follow redirects ourselves and re-validate each Location before chasing it.
  const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await tauriFetch(url, { maxRedirections: 0, signal });
    if (res.status < 300 || res.status >= 400) return res;
    const location = res.headers.get("location");
    if (!location) return res;
    url = assertSafeFetchUrl(new URL(location, url).toString());
  }
  throw new Error("Too many redirects from the Lightning provider.");
}

/**
 * GET a JSON answer. Anybody can run a provider, and zap receipts make the app ask one
 * without a click, so an answer may take neither forever nor all the memory.
 */
async function lnurlGet(rawUrl: string, refused: string): Promise<Record<string, unknown>> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const res = await lnurlFetch(rawUrl, signal);
    if (!res.ok) {
      // The host and no more: the URL of an invoice request carries the signed zap.
      lnurlLog.warn("request refused", { host: new URL(rawUrl).host, status: res.status });
      throw new Error(refused);
    }
    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (let size = 0; reader; ) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        reader.cancel().catch(() => {});
        throw new Error(INVALID);
      }
      text += decoder.decode(value, { stream: true });
    }
    return parseObject(text);
  } catch (e) {
    throw signal.aborted ? new Error("The Lightning provider did not answer in time.") : e;
  }
}

function parseObject(text: string): Record<string, unknown> {
  try {
    const data = JSON.parse(text);
    if (data && typeof data === "object") return data;
  } catch {
    /* said below */
  }
  throw new Error(INVALID);
}

export interface ZapEndpoint {
  callback: string;
  /** Bounds are in millisats. */
  minSendable: number;
  maxSendable: number;
  nostrPubkey?: string;
  /** True only when the endpoint advertises Nostr zaps with a valid nostrPubkey. */
  allowsNostr: boolean;
  /** Longest comment the provider says it takes (LUD-12); 0 when it says nothing. */
  commentAllowed: number;
  /** bech32-encoded LNURL for the zap request `lnurl` tag + callback param. */
  lnurlBech32: string;
}

/** How long a comment sent to this endpoint may be, in characters; 0: none at all. */
export function commentLimit(
  endpoint: Pick<ZapEndpoint, "allowsNostr" | "commentAllowed">,
): number {
  // A zap's comment is in the signed request. A provider that takes zaps takes it,
  // whether or not it also has LUD-12 comments.
  return endpoint.commentAllowed || (endpoint.allowsNostr ? ZAP_COMMENT_MAX : 0);
}

export function commentTooLong(limit: number): string {
  return limit
    ? `Their wallet takes comments of up to ${limit} characters.`
    : "Their wallet doesn't take comments.";
}

/** bech32-encode an LNURL-pay URL (uppercase, per the LNURL convention). */
export function encodeLnurl(url: string): string {
  return encodeBytes("lnurl", new TextEncoder().encode(url)).toUpperCase();
}

const BECH32_CHARS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

/**
 * Decode a bech32 `lnurl1...` string back to its URL. nostr-tools decodes only its own
 * prefixes, and a second bech32 library would weigh more than all of this file.
 */
export function decodeLnurl(lnurl: string): string {
  const code = lnurl.toLowerCase();
  const bytes: number[] = [];
  let held = 0;
  let bits = 0;
  // Five bits a character, up to the six characters of the checksum.
  for (const char of code.slice("lnurl1".length, -6)) {
    held = ((held << 5) | BECH32_CHARS.indexOf(char)) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((held >> bits) & 0xff);
    }
  }
  const data = Uint8Array.from(bytes);
  // Only an intact code comes out the same again: prefix, alphabet, padding, checksum.
  if (encodeBytes("lnurl", data) !== code) {
    throw new Error("This user's Lightning address can't be read.");
  }
  return new TextDecoder().decode(data);
}

/** Convert a lud16 (`name@domain`) to its LNURL-pay GET URL. */
export function lud16ToUrl(lud16: string): string | null {
  const at = lud16.indexOf("@");
  if (at <= 0) return null;
  const name = lud16.slice(0, at).trim();
  const domain = lud16.slice(at + 1).trim();
  if (!name || !domain) return null;
  const scheme = domain.endsWith(".onion") ? "http" : "https";
  return `${scheme}://${domain}/.well-known/lnurlp/${name}`;
}

/**
 * Resolve a recipient's LNURL-pay endpoint. Accepts a lud16 (`name@domain`),
 * a bech32 `lnurl1...`, or a raw https URL (lud06 / a `zap` tag value).
 */
export async function resolveZapEndpoint(opts: {
  lud16?: string;
  lnurl?: string;
}): Promise<ZapEndpoint> {
  let url: string | null = null;
  let lnurlBech32 = "";

  if (opts.lud16) {
    url = lud16ToUrl(opts.lud16);
    if (url) lnurlBech32 = encodeLnurl(url);
  } else if (opts.lnurl) {
    const raw = opts.lnurl.trim();
    if (raw.toLowerCase().startsWith("lnurl")) {
      url = decodeLnurl(raw);
      lnurlBech32 = raw.toUpperCase();
    } else if (raw.startsWith("http")) {
      url = raw;
      lnurlBech32 = encodeLnurl(raw);
    }
  }

  if (!url) throw new Error("This user has no Lightning address.");

  const data = await lnurlGet(url, "Couldn't reach the recipient's Lightning provider.");
  if (data.tag !== "payRequest" || typeof data.callback !== "string") {
    throw new Error(INVALID);
  }

  const nostrPubkey =
    typeof data.nostrPubkey === "string" &&
    /^[0-9a-f]{64}$/i.test(data.nostrPubkey)
      ? data.nostrPubkey.toLowerCase()
      : undefined;

  return {
    callback: data.callback,
    minSendable: Number(data.minSendable) || 0,
    maxSendable: Number(data.maxSendable) || 0,
    nostrPubkey,
    allowsNostr: data.allowsNostr === true && !!nostrPubkey,
    commentAllowed: Math.max(0, Number(data.commentAllowed) || 0),
    lnurlBech32,
  };
}

function appendParam(url: string, key: string, value: string): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}${key}=${value}`;
}

async function fetchInvoice(url: string): Promise<string> {
  const data = await lnurlGet(url, "Lightning provider rejected the request.");
  if (data.status === "ERROR" || typeof data.pr !== "string" || !data.pr) {
    // Their words, for the person who zaps. Not too many of them.
    const reason = typeof data.reason === "string" ? data.reason.slice(0, 200) : "";
    throw new Error(reason || "No invoice returned by the Lightning provider.");
  }
  return data.pr;
}

/** Request a BOLT11 invoice from the LNURL callback for a signed zap request. */
export async function requestZapInvoice(opts: {
  callback: string;
  amountMsat: number;
  zapRequest: NostrEvent;
  lnurlBech32: string;
}): Promise<string> {
  let url = appendParam(opts.callback, "amount", String(opts.amountMsat));
  url = appendParam(url, "nostr", encodeURIComponent(JSON.stringify(opts.zapRequest)));
  if (opts.lnurlBech32) url = appendParam(url, "lnurl", opts.lnurlBech32);
  return fetchInvoice(url);
}

/** Request a plain (non-zap) LNURL invoice — for recipients without Nostr support. */
export async function requestPlainInvoice(
  callback: string,
  amountMsat: number,
  comment?: string,
): Promise<string> {
  const url = appendParam(callback, "amount", String(amountMsat));
  return fetchInvoice(
    comment ? appendParam(url, "comment", encodeURIComponent(comment)) : url,
  );
}
