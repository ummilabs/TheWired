import { store } from "@/store";
import { APP_RELAY } from "./constants";
import { releaseScopeTags, resolvePublishTargets } from "./gatedTargets";

/**
 * The relays a question about one release may go to: asking names the release,
 * the same as publishing does. Undefined means any relay will do (it is
 * public). A release this device doesn't hold may be a protected one, so only
 * the app relay is asked, which keeps protected ones behind their check.
 */
export function relaysForRelease(address: string): string[] | undefined {
  const { music, spaces } = store.getState();
  if (!(address in music.tracks || address in music.albums)) return [APP_RELAY];
  return resolvePublishTargets(releaseScopeTags(address, music), undefined, spaces.list);
}

/** `items` split by where their releases may be named, so that no relay hears
 *  of a release that belongs on another one. */
export function groupByRelays<T extends { addressableId: string }>(
  items: readonly T[],
): { relays: string[] | undefined; items: T[] }[] {
  const groups = new Map<string, { relays: string[] | undefined; items: T[] }>();
  for (const item of items) {
    const relays = relaysForRelease(item.addressableId);
    const key = String(relays);
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { relays, items: [item] });
  }
  return [...groups.values()];
}
