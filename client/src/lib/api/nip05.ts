import { api, ApiRequestError } from "./client";
import { FALLBACK_NIP05_DOMAINS } from "../nip05Utils";
import type { CachedProfile } from "./profiles";

/** A claimed name. `addresses` is the name on every served domain; a server
 *  from before there were two domains sends `nip05` alone. */
export interface Nip05Identity {
  username: string;
  nip05: string;
  addresses?: string[];
}

/** Check if a username is available for NIP-05 registration */
export async function checkNip05Username(username: string) {
  return api<{ available: boolean; reason?: string }>(
    `/nip05/check/${encodeURIComponent(username.toLowerCase())}`,
  );
}

/** Register a NIP-05 username for the authenticated user. The name is claimed
 *  on every served domain at once; claiming the name already held succeeds. */
export async function registerNip05(username: string) {
  return api<Nip05Identity>("/nip05/register", {
    method: "POST",
    body: { username },
  });
}

/** Get the authenticated user's current NIP-05 identity */
export async function getMyNip05() {
  return api<Nip05Identity | null>("/nip05/me");
}

/** `{ domains: [...] }` → the hostnames, or null when the shape is not that. */
export function parseNip05Domains(data: unknown): string[] | null {
  const raw = (data as { domains?: unknown } | null)?.domains;
  if (!Array.isArray(raw)) return null;
  const domains = raw
    .filter((d): d is string => typeof d === "string" && d.length > 0)
    .map((d) => d.toLowerCase());
  return domains.length > 0 ? [...new Set(domains)] : null;
}

let domainsRequest: Promise<string[]> | null = null;

/**
 * The domains the connected server serves NIP-05 names on, in its order
 * (GET /nip05/domains). A server that answers 404 predates the list and serves
 * thewired.app alone; that answer is kept. Any other failure also falls back
 * to thewired.app, but is asked again next time.
 */
export function getNip05Domains(): Promise<string[]> {
  domainsRequest ??= api<unknown>("/nip05/domains", { auth: false })
    .then((res) => parseNip05Domains(res.data) ?? [...FALLBACK_NIP05_DOMAINS])
    .catch((e: unknown) => {
      if (!(e instanceof ApiRequestError && e.status === 404)) domainsRequest = null;
      return [...FALLBACK_NIP05_DOMAINS];
    });
  return domainsRequest;
}

/** Forget the cached domain list (tests, and a change of API server). */
export function resetNip05DomainsCache(): void {
  domainsRequest = null;
}

/**
 * Up to 50 profiles, for the state of their addresses (`nip05State`). Low
 * priority: a handle is on screen without it, and no content waits for it.
 */
export function getNip05States(pubkeys: string[], signal: AbortSignal) {
  return api<Pick<CachedProfile, "pubkey" | "nip05" | "nip05State" | "nip05Due">[]>("/profiles/batch", {
    method: "POST",
    body: { pubkeys },
    auth: false,
    priority: "low",
    signal,
  });
}

/**
 * Have the addresses of these people checked, up to 50 of them. Only for ones
 * on screen. The server does it for somebody signed in, so this one request is
 * signed; reading the answer is not, and does not wait for the signer.
 */
export function requestNip05Checks(pubkeys: string[]) {
  return api<unknown>("/profiles/batch", { method: "POST", body: { pubkeys, checkNip05: true }, priority: "low" });
}
