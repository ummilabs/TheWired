import { getApiBaseUrl } from "./client";
import { buildAuthHeaders, type AuthSignerOptions } from "./nip98";

/** How long a deletion waits for its turn before it gives up. */
const DELETE_WAIT_LIMIT_SEC = 120;

/**
 * Delete a release of mine from our server, with its files, except those named
 * by hash in `keep`. One that is already gone counts as deleted. Resolves to
 * whether other relays may still hold a public version of it.
 */
export async function deleteMusic(
  type: "track" | "album",
  pubkey: string,
  slug: string,
  auth?: AuthSignerOptions,
  keep: string[] = [],
): Promise<boolean> {
  const query = keep.length > 0 ? `?keep=${keep.join(",")}` : "";
  const url = `${getApiBaseUrl()}/music/${type}/${pubkey}/${encodeURIComponent(slug)}${query}`;
  for (let waited = 0; ; ) {
    const headers = await buildAuthHeaders(url, "DELETE", auth);
    const res = await fetch(url, { method: "DELETE", headers });
    if (res.status === 404) return false;
    if (res.ok) return (await res.json()).data.wasPublic === true;
    // The gateway takes 30 writes a minute from one account, and a project can
    // have more tracks than that. Each try signs anew: a token lives a minute.
    const wait = Number(res.headers.get("Retry-After")) || 5;
    waited += wait;
    if (res.status !== 429 || waited > DELETE_WAIT_LIMIT_SEC) throw new Error(`Delete failed: ${res.status}`);
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
}
