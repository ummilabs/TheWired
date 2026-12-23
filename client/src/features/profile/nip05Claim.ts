// Claiming the name behind an own-domain NIP-05 address, shared by the
// onboarding wizard and profile settings. Both publish a kind 0 whose `nip05`
// the person typed; an address on a served domain only verifies if the name
// is registered to their key, so the claim runs before the publish.

import { useEffect, useState } from "react";
import { getMyNip05, getNip05Domains, registerNip05 } from "@/lib/api/nip05";
import { FALLBACK_NIP05_DOMAINS, isOwnNip05Domain, splitNip05 } from "@/lib/nip05Utils";

/**
 * Register the name behind `value` when it is an address on one of the served
 * `domains`. Resolves with a message to show (and stop the save), or null to
 * go on.
 *
 * `current` is the address the profile already shows. Saving it unchanged
 * still registers it (that heals a claim that failed before), but a failure
 * never stops the save: the edit was to some other field.
 */
export async function claimNip05ForSave(
  value: string,
  domains: readonly string[],
  current?: string,
): Promise<string | null> {
  const address = splitNip05(value.trim());
  if (!address) return null;
  let served = domains;
  if (!served.includes(address.domain)) {
    if (!isOwnNip05Domain(address.domain)) return null;
    // One of our own domains, typed before the list arrived or after it failed
    // to load. Ask again: publishing it unclaimed would leave the name free
    // for someone else to take.
    served = await getNip05Domains();
  }
  const problem = served.includes(address.domain)
    ? await registerName(address.local.toLowerCase(), served)
    : `This server can't claim ${address.domain} names right now. Use ${address.local}@${served[0]}, or try again later.`;
  const unchanged = value.trim().toLowerCase() === (current ?? "").trim().toLowerCase();
  return unchanged ? null : problem;
}

/**
 * ALREADY_REGISTERED means the account holds a name. That is fine when it is
 * this one (a server from before re-claims succeeded says so for the held name
 * too). When it is another, the address being saved would be someone else's
 * name, or nobody's, and would never verify, so the save stops.
 */
async function registerName(name: string, domains: readonly string[]): Promise<string | null> {
  try {
    await registerNip05(name);
    return null;
  } catch (e: unknown) {
    const code = (e as { code?: string }).code ?? "";
    if (code === "ALREADY_REGISTERED") {
      const held = await getMyNip05()
        .then((res) => res.data?.username ?? null)
        .catch(() => null);
      if (held === name) return null;
      if (held === null) return "You already have a name here, but it couldn't be looked up. Try again.";
      const addresses = domains.map((d) => `${held}@${d}`).join(" or ");
      return `You already have the name "${held}". Your address here is ${addresses}.`;
    }
    if (code === "USERNAME_TAKEN") return "That username is already taken. Choose a different one.";
    return `NIP-05 registration failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** The domains the server serves names on: thewired.app until it answers. */
export function useNip05Domains(): readonly string[] {
  const [domains, setDomains] = useState<readonly string[]>(FALLBACK_NIP05_DOMAINS);
  useEffect(() => {
    let alive = true;
    void getNip05Domains().then((served) => {
      if (alive) setDomains(served);
    });
    return () => {
      alive = false;
    };
  }, []);
  return domains;
}
