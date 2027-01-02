/** Accounts and signed events for the nostr feed tests. */
import { createHash } from "node:crypto";
import { finalizeEvent, getPublicKey, type VerifiedEvent } from "nostr-tools/pure";
import type { FeedEvent } from "../../src/lib/nostrFeed/event.js";

export const NOW = Math.floor(Date.now() / 1000);

export interface Somebody {
  key: Uint8Array;
  pubkey: string;
}

/** The same account for the same name, always. */
export function somebody(name: string): Somebody {
  const key = new Uint8Array(createHash("sha256").update(`nostr-feed ${name}`).digest());
  return { key, pubkey: getPublicKey(key) };
}

/** As it comes from a relay: plain JSON, without nostr-tools' own mark. */
export function signed(by: Somebody, kind: number, content: string, tags: string[][] = [], created_at = NOW - 60): FeedEvent {
  const e: VerifiedEvent = finalizeEvent({ kind, content, tags, created_at }, by.key);
  return JSON.parse(JSON.stringify(e)) as FeedEvent;
}

export const note = (by: Somebody, content: string, tags: string[][] = [], at?: number) => signed(by, 1, content, tags, at);
export const like = (by: Somebody, post: FeedEvent, at?: number) =>
  signed(by, 7, "+", [["e", post.id], ["p", post.pubkey]], at);

/** Without a signature, for what runs before it is checked. */
export function unsigned(content: string, tags: string[][] = [], kind = 1): FeedEvent {
  return { id: "1".repeat(64), pubkey: "2".repeat(64), sig: "3".repeat(128), created_at: NOW - 60, kind, content, tags };
}
