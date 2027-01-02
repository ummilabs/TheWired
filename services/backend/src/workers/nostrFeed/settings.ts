/**
 * Settings only the feed worker reads (docs/NOSTR_FEED.md). Apart from
 * config.ts because they go to its container and not to the backend's;
 * `pnpm check:env` goes by this file.
 */
import { DEFAULT_SEEDS } from "../../lib/nostrFeed/params.js";
import { trimTrailing } from "../../lib/trimTrailing.js";

const list = (value: string | undefined): string[] => (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);

function relays(name: string, value: string | undefined, otherwise: string[]): string[] {
  const given = list(value).map((url) => trimTrailing(url, "/"));
  const good = given.filter((url) => /^wss?:\/\/./i.test(url));
  if (good.length < given.length) console.warn(`[nostr-feed] ${name} has entries that are no relay address`);
  return good.length > 0 ? [...new Set(good)] : otherwise;
}

/** Nonsense means the default: too few start accounts would trust nobody. */
function seeds(value: string | undefined): readonly string[] {
  const given = list(value).map((s) => s.toLowerCase());
  const good = given.filter((s) => /^[0-9a-f]{64}$/.test(s));
  if (good.length < given.length) console.warn("[nostr-feed] NOSTR_FEED_SEEDS has entries that are no hex public key");
  return good.length > 0 ? [...new Set(good)] : DEFAULT_SEEDS;
}

/** Nonsense means no money, not the default. */
function dollars(value: string | undefined): number {
  const amount = Number(value?.trim() || "0.25");
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

export function readFeedSettings() {
  return {
    /** Read for every note. */
    noteRelays: relays("NOSTR_FEED_NOTE_RELAYS", process.env.NOSTR_FEED_NOTE_RELAYS, ["wss://nos.lol"]),
    /** Read only for what people did with notes. */
    actRelays: relays("NOSTR_FEED_ACT_RELAYS", process.env.NOSTR_FEED_ACT_RELAYS, ["wss://relay.primal.net"]),
    /** Where follow lists are read, once a day. */
    graphRelays: relays("NOSTR_FEED_GRAPH_RELAYS", process.env.NOSTR_FEED_GRAPH_RELAYS, [
      "wss://purplepag.es", "wss://relay.primal.net", "wss://nos.lol",
    ]),
    /** Whose follow lists decide who counts. */
    seeds: seeds(process.env.NOSTR_FEED_SEEDS),
    modelKey: (process.env.NOSTR_FEED_MODEL_KEY ?? "").trim(),
    modelDailyUsd: dollars(process.env.NOSTR_FEED_MODEL_DAILY_USD),
    aliveFile: process.env.NOSTR_FEED_ALIVE_FILE ?? "/tmp/nostr-feed-alive",
  };
}
