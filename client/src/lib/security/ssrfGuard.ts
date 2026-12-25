/**
 * SSRF guard for URLs / relay addresses derived from UNTRUSTED Nostr data —
 * kind:0 profile fields (lud16 / lud06 / picture …), relay hints in events,
 * LNURL `callback` strings, etc.
 *
 * Refuses every host that the backend guard refuses (`isPrivateHost` in
 * `services/backend/src/lib/relayUrlGuard.ts`), without `node:net`, so that it runs in
 * the Tauri webview / browser. `ssrfGuardParity.test.ts` runs both over one list: a
 * range or a name that is added there has to be added here.
 *
 * IMPORTANT — apply this at the *untrusted-data boundary* (the LNURL resolver,
 * the kind:10050 relay-list parser), NOT as a blanket block on the shared
 * transport: the client legitimately talks to loopback (the embedded relay on
 * :7787, local LLM engines on :11434), and those code paths must stay working.
 *
 * Residual: a literal-host check cannot stop a *hostname* that resolves to a
 * private IP (DNS rebinding); the Tauri HTTP plugin doesn't expose resolved-IP
 * pinning. This blocks the obvious cases — literal internal IPs (incl. integer /
 * hex / octal encodings, which the WHATWG URL parser normalises to dotted form),
 * `localhost`, and redirect-to-internal — matching the backend guard's stance.
 */

export class SsrfBlockedError extends Error {
  constructor(public readonly reason: string) {
    super("Blocked a request to a private or local network address.");
    this.name = "SsrfBlockedError";
  }
}

/** The IPv4 address an IPv6 literal leads to: mapped (::ffff:a.b.c.d), compatible
 *  (::a.b.c.d) and NAT64 (64:ff9b::a.b.c.d), or 6to4 (2002:…). The URL parser writes
 *  the dotted part as two groups of hex. */
const V4_AT_END = /^(?:::(?:ffff:)?|64:ff9b::)(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4})$/;
const V4_IN_6TO4 = /^2002:([0-9a-f]{0,4}):([0-9a-f]{0,4})/;

/** Names that only ever resolve on this computer or inside a private network. The one that
 *  the backend does not have: some Linux systems call themselves "localhost.localdomain". */
const PRIVATE_NAME = /\.(?:local|localhost|localdomain\d?|internal|home\.arpa|lan|intranet|corp)$/;

/** Is a literal IP host, as `URL.hostname` writes it, anything but a public address? */
export function isUnsafeIp(rawHost: string): boolean {
  // URL.hostname keeps brackets on IPv6 literals ("[::1]"); strip them.
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();

  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const [a, b, c] = host.split(".").map(Number);
    return (
      a === 0 || // 0.0.0.0/8 "this network"
      a === 10 || // private
      a === 127 || // loopback
      (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64.0.0/10
      (a === 169 && b === 254) || // link-local incl. 169.254.169.254 metadata
      (a === 172 && b >= 16 && b <= 31) || // private
      (a === 192 && b === 168) || // private
      (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF protocols, TEST-NET-1
      (a === 198 && (b === 18 || b === 19)) || // benchmarking 198.18.0.0/15
      (a === 198 && b === 51 && c === 100) || // TEST-NET-2
      (a === 203 && b === 0 && c === 113) || // TEST-NET-3
      a >= 224 // multicast / reserved / broadcast
    );
  }

  if (host.includes(":")) {
    const v4 = V4_AT_END.exec(host) ?? V4_IN_6TO4.exec(host);
    if (v4) {
      const [hi, lo] = [v4[1], v4[2]].map((group) => parseInt(group || "0", 16));
      return isUnsafeIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    // Public addresses are all in 2000::/3, except for its 2001:db8::/32 (documentation).
    // Loopback, private, link-local, site-local, multicast and discard are outside.
    return !/^[23][0-9a-f]{3}:/.test(host) || host.startsWith("2001:db8:");
  }

  return false; // not an IP literal
}

/** Is a host (any scheme) unsafe to reach with untrusted input? */
export function isUnsafeHost(rawHost: string): boolean {
  // "localhost." is the same name as "localhost". No name ends with two dots.
  const host = rawHost.toLowerCase().replace(/\.$/, "");
  if (host.endsWith(".")) return true;
  // A single label ("localhost", "router") only resolves on the computer or its network.
  if (!/[.:]/.test(host) || PRIVATE_NAME.test(host)) return true;
  return isUnsafeIp(host);
}

/**
 * Validate an http(s) URL built from untrusted data before fetching it. Requires
 * `https:` (plain `http:` allowed only for real `.onion` / Tor, which has no TLS).
 * Throws {@link SsrfBlockedError} on a malformed URL, a disallowed scheme, or an
 * internal / private host. On success returns the (trimmed) URL UNCHANGED, so the
 * caller's exact query string is preserved (LNURL appends a pre-encoded `nostr=`).
 */
export function assertSafeFetchUrl(raw: string): string {
  const trimmed = raw.trim();
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new SsrfBlockedError("malformed URL");
  }
  const host = u.hostname.toLowerCase();
  const isOnion = host.endsWith(".onion");
  if (u.protocol === "https:") {
    // ok
  } else if (u.protocol === "http:" && isOnion) {
    // ok — Tor hidden services have no TLS
  } else {
    throw new SsrfBlockedError(`scheme '${u.protocol}' not allowed`);
  }
  if (isUnsafeHost(host)) {
    throw new SsrfBlockedError(`host '${host}' is private/loopback`);
  }
  return trimmed;
}

/** Is a ws(s) relay URL from untrusted data safe to dial? (non-throwing) */
export function isSafeRelayUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return false;
  }
  if (u.protocol !== "ws:" && u.protocol !== "wss:") return false;
  return !isUnsafeHost(u.hostname.toLowerCase());
}
