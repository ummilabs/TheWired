/**
 * The document the public `events` search index holds for an event. Every
 * writer builds it here (live ingest, a lifted suspension, the nightly sweep),
 * so the same event always gives the same document.
 *
 * An addressable event (an article, a playlist, some videos) is one thing with
 * many versions: its document is keyed by the address, so a new version
 * takes the place of the one before it. Any other event is keyed by its id.
 *
 * Changing `content` or adding a field is safe without touching the engine's
 * settings; a new searchable or filterable attribute is not, because the engine
 * then indexes everything it holds again in one job.
 */
import { createHash } from "node:crypto";

/** What `GET /search?type=` may ask for: notes, articles, and media (pictures
 *  and videos). */
export const SEARCH_TYPE_KINDS = {
  note: [1],
  article: [30023],
  media: [20, 21, 22, 34235, 34236],
} as const satisfies Record<string, readonly number[]>;

export type SearchType = keyof typeof SEARCH_TYPE_KINDS;

/** What the index holds: the types above, and playlists. Chat (kind 9) is not
 *  public content, with or without an `h` tag. */
export const SEARCHABLE_KINDS: readonly number[] = [...Object.values(SEARCH_TYPE_KINDS).flat(), 30119];

const isAddressable = (kind: number) => kind >= 30000 && kind < 40000;

/** The searchable kinds whose documents are keyed by address. */
export const SEARCHABLE_ADDRESS_KINDS: readonly number[] = SEARCHABLE_KINDS.filter(isAddressable);

export interface SearchableEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
}

export interface EventSearchDoc {
  /** The document key: the event id, or `addressDocId` of the address. */
  id: string;
  /** The event it stands for. Documents written before addresses were the key
   *  do not have it; their `id` is the event id. */
  event_id: string;
  /** `kind:pubkey:d`, on addressable events only. */
  address?: string;
  kind: number;
  pubkey: string;
  /** The text that is searched. */
  content: string;
  created_at: number;
}

const tagValue = (tags: string[][], name: string) => tags.find((t) => t[0] === name)?.[1];

/** `kind:pubkey:d` of an addressable event, null for any other. */
export function searchAddressOf(event: Pick<SearchableEvent, "kind" | "pubkey" | "tags">): string | null {
  if (!isAddressable(event.kind)) return null;
  return `${event.kind}:${event.pubkey}:${tagValue(event.tags, "d") ?? ""}`;
}

/** The document key of an address. Hashed, because a `d` tag is free text and
 *  the engine takes only letters, digits, `-` and `_`. */
export function addressDocId(address: string): string {
  return `a-${createHash("sha256").update(address).digest("hex")}`;
}

/** The key of the document that stands for `event`. */
export function searchDocId(event: Pick<SearchableEvent, "id" | "kind" | "pubkey" | "tags">): string {
  const address = searchAddressOf(event);
  return address === null ? event.id : addressDocId(address);
}

/** A playlist its owner took back is published again, empty and marked. */
export function isRetracted(event: Pick<SearchableEvent, "tags">): boolean {
  return tagValue(event.tags, "deleted") === "true";
}

/** Tags that hold words somebody would search for, the title first: a match
 *  early in the text ranks higher. */
const TEXT_TAGS = ["title", "summary", "description"];

function searchText(event: SearchableEvent): string {
  // A note has no title; its other tags are not text.
  if (event.kind === 1) return event.content;
  return [...TEXT_TAGS.map((name) => tagValue(event.tags, name)), event.content]
    .filter((part) => typeof part === "string" && part !== "")
    .join("\n");
}

export function buildEventSearchDoc(event: SearchableEvent): EventSearchDoc {
  const address = searchAddressOf(event);
  return {
    id: address === null ? event.id : addressDocId(address),
    event_id: event.id,
    ...(address === null ? {} : { address }),
    kind: event.kind,
    pubkey: event.pubkey,
    content: searchText(event),
    created_at: event.created_at,
  };
}
