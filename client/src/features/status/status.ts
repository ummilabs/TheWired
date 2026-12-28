import { httpUrl } from "@ishtarservices/core";
import { labelText, namesAnotherSite, seenText } from "@/lib/content/linkLabel";
import { parsePlatformLink } from "@/lib/content/platformLinks";
import { EVENT_KINDS, type NostrEvent, type UnsignedEvent } from "@/types/nostr";

/**
 * User statuses (NIP-38, kind 30315): what one says, as it may be shown, and
 * how one is written. Pure.
 *
 * The text and the link are somebody else's. What `readStatus` lets through is
 * one short line without control or direction characters, and a link only where
 * `linkLabel.ts` allows one, always with the site it really leads to.
 */

/** The `d` tag: what somebody is up to, and what they are listening to. */
export const STATUS_TYPES = ["general", "music"] as const;
export type StatusType = (typeof STATUS_TYPES)[number];

export const MAX_STATUS_LENGTH = 100;
/** How much of a text is looked at, however long somebody made it. */
const MAX_READ = 1_000;
/** A site's name is shown whole or not at all: its end is what counts. */
const MAX_HOST = 40;
/** NIP-38 wants an end on what somebody listens to. Without one it counts as
 *  over after this time, in seconds. */
const MUSIC_LASTS = 60 * 60;

export interface Status {
  id: string;
  text: string;
  /** When it goes away by itself, in seconds. */
  expires?: number;
  link?: {
    url: string;
    host: string;
    /** The in-app route that shows the same, for the platform's own pages. */
    path?: string;
  };
}

const tagValue = (event: NostrEvent, name: string) => event.tags.find((t) => t[0] === name)?.[1];

export function statusType(event: NostrEvent): StatusType | undefined {
  const d = tagValue(event, "d");
  return STATUS_TYPES.find((type) => type === d);
}

/** Nothing in it that can be seen. */
const BLANK = /^[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]*$/u;

/** A text as one short line, or "" when there is nothing to see in it. */
export function statusText(written: string): string {
  const read = written.slice(0, MAX_READ);
  if (BLANK.test(read)) return "";
  const letters = [...labelText(read.replace(/\p{Cc}/gu, " "))];
  if (letters.length <= MAX_STATUS_LENGTH) return letters.join("");
  return `${letters.slice(0, MAX_STATUS_LENGTH - 1).join("").trimEnd()}…`;
}

/** What it says, or null when it was cleared (or says nothing). */
export function readStatus(event: NostrEvent): Status | null {
  const text = statusText(event.content);
  return text ? { id: event.id, text, expires: expiresAt(event), link: linkOf(event) } : null;
}

function expiresAt(event: NostrEvent): number | undefined {
  const at = tagValue(event, "expiration");
  if (at && /^\d{1,12}$/.test(at)) return Number(at);
  return statusType(event) === "music" ? event.created_at + MUSIC_LASTS : undefined;
}

function linkOf(event: NostrEvent): Status["link"] {
  const written = httpUrl(tagValue(event, "r"));
  if (!written) return undefined;
  const { href, hostname } = new URL(written);
  // The text may not read as the address of another site.
  if (hostname.length > MAX_HOST || namesAnotherSite(seenText(event.content.slice(0, MAX_READ)), hostname)) return undefined;
  const own = parsePlatformLink(href);
  return { url: href, host: hostname, path: own && "path" in own ? own.path : undefined };
}

export function buildStatus(
  pubkey: string,
  type: StatusType,
  { text, createdAt, tags = [] }: { text: string; createdAt: number; tags?: string[][] },
): UnsignedEvent {
  return { pubkey, kind: EVENT_KINDS.USER_STATUS, created_at: createdAt, tags: [["d", type], ...tags], content: text };
}
