import { Resolver } from "node:dns/promises";
import { domainToASCII } from "node:url";
import { checkDialTarget, type VettedAddress } from "./relayUrlGuard.js";
import { pinnedGet, type PinnedAnswer } from "./pinnedGet.js";

/**
 * Ask a domain whether it vouches for a NIP-05 address (`name@domain`, the
 * `nip05` of a kind 0). The address is only its sender's claim, and it names
 * the host this server then talks to, so the request assumes a stranger picked
 * it: public addresses only, and the one that was checked is the one that is
 * dialled (relayUrlGuard.ts); https on port 443, no redirects, a limit on the
 * length (pinnedGet.ts), and one time limit over all of it.
 */

export interface Nip05Handle {
  local: string;
  /** Lowercase; a name in another script in its ASCII form (`xn--…`). */
  domain: string;
}

export type Nip05Outcome =
  /** The domain names this key. */
  | "match"
  /** It answered, and does not: another key, no such name, a name two people
   *  have, or nothing at that place (404, a redirect). */
  | "denied"
  /** No answer that says anything: no address, no connection, no time, a
   *  server error, turned away, or something else than a list of names (the
   *  page of a site that is being worked on). */
  | "unreachable";

/** Longer than any address that can exist. */
const MAX_LENGTH = 320;
/** NIP-05: "restricted to the characters a-z0-9-_., case-insensitive". */
const LOCAL_PART = /^[a-z0-9._-]+$/i;
/** Nothing a URL parser would drop, decode or stop at. */
const DOMAIN_LETTERS = /^[\p{L}\p{M}\p{N}.-]+$/u;
/** A public host name. The last label starts with a letter, so an IP address
 *  does not pass in any notation. */
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** Null for an address no domain can confirm: not of the form `name@domain`. */
export function parseNip05(claim: string): Nip05Handle | null {
  if (claim.length > MAX_LENGTH) return null;
  const parts = claim.trim().split("@");
  // `_@domain` is the domain itself, and often written as just the domain.
  if (parts.length === 1) parts.unshift("_");
  const [local, name] = parts;
  if (parts.length !== 2 || !LOCAL_PART.test(local) || !DOMAIN_LETTERS.test(name)) return null;
  const domain = domainToASCII(name);
  return DOMAIN.test(domain) ? { local: local.toLowerCase(), domain } : null;
}

/** What `checkNip05` reaches the network through; tests pass their own. */
export interface Nip05Network {
  resolve(host: string, signal: AbortSignal): Promise<VettedAddress[]>;
  get: typeof pinnedGet;
  timeoutMs: number;
}

const NETWORK: Nip05Network = { resolve: resolveHost, get: pinnedGet, timeoutMs: 5_000 };

/** Room for a list with every name of a domain: about ten thousand. */
export const MAX_NOSTR_JSON_BYTES = 1024 * 1024;

/** "Not you" or "not now": says nothing about the name that was asked for. */
const TURNED_AWAY = new Set([401, 403, 408, 425, 429]);

/**
 * The guard's own resolver runs on the thread pool that file reads and
 * pictures share, where a name server that never answers holds a thread. This
 * one waits on a socket and stops with the check.
 */
export async function resolveHost(
  host: string,
  signal: AbortSignal,
  resolver = new Resolver(),
): Promise<VettedAddress[]> {
  signal.addEventListener("abort", () => resolver.cancel(), { once: true });
  const v4 = await resolver.resolve4(host).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENODATA") return [];
    throw err;
  });
  if (v4.length > 0) return v4.map((address) => ({ address, family: 4 }));
  return (await resolver.resolve6(host)).map((address) => ({ address, family: 6 }));
}

export async function checkNip05(
  { local, domain }: Nip05Handle,
  pubkey: string,
  network: Partial<Nip05Network> = {},
): Promise<Nip05Outcome> {
  const { resolve, get, timeoutMs } = { ...NETWORK, ...network };
  const signal = AbortSignal.timeout(timeoutMs);
  // The guard reads relay URLs; all it needs from this one is the host.
  const target = await checkDialTarget(`wss://${domain}`, (host) => resolve(host, signal));
  if (!target.ok || !target.addresses) return "unreachable";

  let answer: PinnedAnswer;
  try {
    answer = await get(new URL(`https://${domain}/.well-known/nostr.json?name=${local}`), target.addresses, {
      accept: "application/json",
      signal,
      maxBytes: MAX_NOSTR_JSON_BYTES,
    });
  } catch {
    return "unreachable";
  }
  const { status, body } = answer;
  if (status >= 500 || TURNED_AWAY.has(status)) return "unreachable";
  if (status < 200 || status > 299) return "denied";
  const names = body === null ? null : namesIn(body);
  if (!names) return "unreachable";
  return namesKey(names, local, pubkey) ? "match" : "denied";
}

/** Null when the body is no list of names. PHP writes an empty one as `[]`. */
function namesIn(body: string): Map<string, unknown> | null {
  try {
    const names = (JSON.parse(body) as { names?: unknown } | null)?.names;
    return typeof names === "object" && names ? new Map(Object.entries(names)) : null;
  } catch {
    return null;
  }
}

/**
 * Case does not count in a name, but a list can hold `Bob` and `bob` for two
 * people. The entry in lower case is the one the address stands for, since
 * that is how it is printed. Without one, a name that two people have is
 * nobody's.
 */
function namesKey(names: Map<string, unknown>, local: string, pubkey: string): boolean {
  if (names.has(local)) return names.get(local) === pubkey;
  const same = [...names].filter(([name]) => name.toLowerCase() === local);
  return same.length > 0 && same.every(([, key]) => key === pubkey);
}
