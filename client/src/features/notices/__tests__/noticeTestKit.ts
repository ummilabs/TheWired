/**
 * Signed notice documents for tests, made with throwaway keys generated on
 * the spot. Nothing here is, or is derived from, a real key.
 */
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { buildNoticeEvent } from "@ishtarservices/core/notices";
import {
  PROJECT_NOTICE_LINKS,
  PROJECT_NOTICE_VERSION,
  type ProjectNotice,
  type ProjectNoticeAudience,
  type ProjectNoticeKeys,
} from "@ishtarservices/shared-types/notices";
import type { NoticeConfig } from "../noticeConfig";
import { createNoticeStore, type NoticeStoreDeps } from "../noticeStore";
import type { RelayAnswer } from "../noticeFetch";

/** 2026-12-23T00:00:00Z, in seconds. */
export const T0 = 1_797_984_000;
export const HOUR = 3600;
export const DAY = 24 * HOUR;

export interface TestKey {
  secret: Uint8Array;
  pubkey: string;
}

export function newKey(): TestKey {
  const secret = generateSecretKey();
  return { secret, pubkey: getPublicKey(secret) };
}

export function notice(id: string, overrides: Partial<ProjectNotice> = {}): ProjectNotice {
  return {
    id,
    severity: "info",
    text: `Notice ${id}`,
    expires_at: T0 + 7 * DAY,
    ...overrides,
  };
}

/** A signed document dated `createdAt` (seconds). */
export function signedDocument(
  key: TestKey,
  notices: ProjectNotice[],
  createdAt: number = T0,
  revoked?: string[],
) {
  const unsigned = buildNoticeEvent(
    { v: PROJECT_NOTICE_VERSION, notices, ...(revoked ? { revoked } : {}) },
    { pubkey: key.pubkey, now: createdAt },
  );
  return finalizeEvent({ ...unsigned }, key.secret);
}

export function configFor(keys: ProjectNoticeKeys, mirrors: string[] = []): NoticeConfig {
  return { keys, links: PROJECT_NOTICE_LINKS, relay: "ws://relay.test", mirrors };
}

export const MAC_ARM: ProjectNoticeAudience = { platform: "macos", arch: "arm64", version: "0.8.3" };

class MemoryStorage {
  readonly items = new Map<string, string>();
  getItem = (key: string) => this.items.get(key) ?? null;
  setItem = (key: string, value: string) => {
    this.items.set(key, value);
  };
}

export interface Harness {
  deps: NoticeStoreDeps;
  storage: MemoryStorage;
  /** What the relay answers next (and until changed). */
  relay: { answer: RelayAnswer; calls: Array<{ url: string; authors: readonly string[] }> };
  /** What each mirror serves, by URL. Missing = unreachable. */
  mirror: { files: Map<string, unknown[] | null>; calls: string[] };
  /** The clock, in milliseconds. Moves with fake timers when they are on. */
  clock: { now: number };
  open: () => ReturnType<typeof createNoticeStore>;
}

/** A store with every outside thing replaced. */
export function harness(config: NoticeConfig, audience: ProjectNoticeAudience = MAC_ARM): Harness {
  const storage = new MemoryStorage();
  const relay: Harness["relay"] = { answer: { answered: true, events: [] }, calls: [] };
  const mirror: Harness["mirror"] = { files: new Map(), calls: [] };
  const clock = { now: T0 * 1000 };
  const deps: NoticeStoreDeps = {
    config,
    audience: async () => audience,
    askRelay: async (url, authors) => {
      relay.calls.push({ url, authors });
      return relay.answer;
    },
    askMirror: async (url) => {
      mirror.calls.push(url);
      return mirror.files.get(url) ?? null;
    },
    storage,
    now: () => clock.now,
    random: () => 0.5,
  };
  return { deps, storage, relay, mirror, clock, open: () => createNoticeStore(deps) };
}
