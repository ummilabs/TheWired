/**
 * Space-config-changed signal.
 *
 * Platform spaces are backend-authoritative: channels, roles, members and
 * moderation live in Postgres and clients read them over REST. Nothing used
 * to tell a client that another client (or another device) changed something,
 * so a rename on desktop stayed invisible on mobile until a manual refresh.
 *
 * After every admin mutation the backend now publishes one small event to the
 * platform relay, signed with the ingest identity (INGEST_SECRET_KEY):
 *
 *   kind 20900 (ephemeral range — never meant to be fetched as history)
 *   tags [["d", spaceId], ["what", "channels"], ["what", "roles"], ...,
 *         ["ms", "250"]]
 *   content ""
 *
 * It carries NO data — only "this space's <what> changed". Clients treat it
 * as a refetch hint and go back to REST, which stays the authority: for
 * "deleted" too, they ask before they take a space down. The relay accepts
 * this kind from the keys in its RELAY_INGEST_PUBKEYS only, within a minute,
 * and passes each on once, to the members of the space only. `ms` (the
 * milliseconds of the date) makes two nudges of one second two events.
 *
 * The `d` tag (not `h`) is deliberate: the relay's membership gate rejects
 * any `h`-tagged publish from a non-member, and the ingest identity is a
 * member of nothing. Clients filter `{kinds:[20900], "#d": joinedIds}`.
 *
 * Bursts coalesce: a role edit that fires "roles" three times inside the
 * window goes out once with the union of `what`s. Publishing is best-effort
 * and never blocks or fails the REST call.
 */
import { finalizeEvent } from "nostr-tools";
import { config } from "../config.js";
import { ingestSecretKeyBytes } from "../workers/relayConnectionManager.js";
import { publishToRelay, type RelayEventRow } from "./platformModeration.js";

export const SPACE_CONFIG_CHANGED_KIND = 20900;

/** What changed, in the vocabulary both clients refetch by. */
export type SpaceChange =
  | "meta" // name / about / picture
  | "channels"
  | "roles" // role rows, permissions, channel overrides
  | "members" // roster or a member's roles
  | "moderation" // bans / mutes
  | "feed" // curated feed-source pubkeys
  | "emoji" // the space's own emoji
  | "deleted";

export const SPACE_CHANGE_KINDS: readonly SpaceChange[] = [
  "meta",
  "channels",
  "roles",
  "members",
  "moderation",
  "feed",
  "emoji",
  "deleted",
];

/** Coalescing window per space. */
export const SPACE_SIGNAL_DEBOUNCE_MS = 250;

export type SpaceSignalEvent = RelayEventRow;

/** Pure: the unsigned shape (exported for tests and the clients' parsers). */
export function buildSpaceSignalTemplate(
  spaceId: string,
  changes: readonly SpaceChange[],
  now = Date.now(),
): { kind: number; created_at: number; tags: string[][]; content: string } {
  const what = SPACE_CHANGE_KINDS.filter((c) => changes.includes(c));
  return {
    kind: SPACE_CONFIG_CHANGED_KIND,
    created_at: Math.floor(now / 1000),
    tags: [
      ["d", spaceId],
      ...what.map((c) => ["what", c]),
      ["ms", String(now % 1000)],
      ["alt", "The Wired: space settings changed"],
    ],
    content: "",
  };
}

/** Sends one signed nudge. `ok: false` when the relay did not take it. */
type Publisher = (event: SpaceSignalEvent) => Promise<{ ok: boolean; message: string } | void>;

let publisher: Publisher = (event) => publishToRelay(event, config.relayUrl);
let warnedNoKey = false;
/** The last nudge did not get through, and the log says so. */
let failing = false;

/** Test seam: capture instead of dialing the relay. Returns a restore fn. */
export function setSpaceSignalPublisherForTests(next: Publisher | null): () => void {
  const previous = publisher;
  publisher = next ?? ((event) => publishToRelay(event, config.relayUrl));
  return () => {
    publisher = previous;
  };
}

const pending = new Map<string, { changes: Set<SpaceChange>; timer: ReturnType<typeof setTimeout> }>();

/** Flush one space's pending changes now (tests call this; production waits
 *  out the window). Resolves after the publish attempt settles. */
export async function flushSpaceSignal(spaceId: string): Promise<void> {
  const entry = pending.get(spaceId);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(spaceId);
  await publish(spaceId, [...entry.changes]);
}

async function publish(spaceId: string, changes: SpaceChange[]): Promise<void> {
  const sk = ingestSecretKeyBytes();
  if (!sk) {
    if (!warnedNoKey) {
      warnedNoKey = true;
      console.warn("[spaceSignal] INGEST_SECRET_KEY not set — space-config-changed nudges are off; clients fall back to refetch-on-focus");
    }
    return;
  }
  let refusal: string | null = null;
  try {
    const result = await publisher(finalizeEvent(buildSpaceSignalTemplate(spaceId, changes), sk) as SpaceSignalEvent);
    if (result && !result.ok) refusal = result.message;
  } catch (err) {
    refusal = err instanceof Error ? err.message : String(err);
  }
  // One line while it lasts, not one per change. "restricted:" means that the
  // relay does not have this backend's key in RELAY_INGEST_PUBKEYS.
  if (refusal !== null && !failing) {
    console.warn("[spaceSignal] space-config-changed nudges do not get through to the relay:", refusal);
  }
  failing = refusal !== null;
}

/**
 * Queue a nudge. Fire-and-forget by design: the REST handler that calls this
 * has already committed its write and must answer regardless of the relay.
 */
export function notifySpaceChanged(spaceId: string, change: SpaceChange | SpaceChange[]): void {
  const changes = Array.isArray(change) ? change : [change];
  const existing = pending.get(spaceId);
  if (existing) {
    for (const c of changes) existing.changes.add(c);
    return;
  }
  const timer = setTimeout(() => {
    void flushSpaceSignal(spaceId);
  }, SPACE_SIGNAL_DEBOUNCE_MS);
  // Never keep the process alive for a nudge.
  (timer as { unref?: () => void }).unref?.();
  pending.set(spaceId, { changes: new Set(changes), timer });
}

/** Test-only: drop everything queued. */
export function resetSpaceSignalForTests(): void {
  for (const entry of pending.values()) clearTimeout(entry.timer);
  pending.clear();
  warnedNoKey = false;
  failing = false;
}
