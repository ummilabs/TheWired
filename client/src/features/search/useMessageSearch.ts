import { useState, useEffect, useCallback, useMemo } from "react";
import * as nip19 from "nostr-tools/nip19";
import { shallowEqual } from "react-redux";
import type { RootState } from "@/store";
import { useAppSelector } from "@/store/hooks";
import { useEventsByIds } from "@/store/eventSelectors";
import { profileCache } from "@/lib/nostr/profileCache";
import { loadSettings } from "@/features/settings/appSettingsStore";
import { asWritten } from "@/features/dm/dmUtils";
import { coveredText, withEditTags } from "@/lib/content/contentWarning";
import { mutedBy, selectMuteRules, type MuteRules } from "@/lib/content/muted";
import type { NostrEvent } from "@/types/nostr";
import type { DMFileMeta } from "@ishtarservices/shared-types";
import type { Kind0Profile } from "@/types/profile";
import { roomTitle, type DMContact, type DMMessage } from "@/store/slices/dmSlice";
import type { SpaceChannel } from "@/types/space";

// ── Types ──

export type FilterName = (typeof FILTER_NAMES)[number];

export interface ParsedFilters {
  text: string;
  /** Everybody the typed name fits: two people can share one. */
  from?: string[];
  fromRaw?: string;
  channel?: string;
  channelRaw?: string;
  has?: string;
  mentions?: string[];
  mentionsRaw?: string;
  before?: number;
  after?: number;
  /** A filter whose value has not been typed yet (`from:`). */
  incomplete?: FilterName;
  /** A filter whose value names nothing. No message matches it. */
  unknown?: { name: FilterName; value: string };
}

export interface MessageSearchResult {
  id: string;
  content: string;
  authorPubkey: string;
  timestamp: number;
  channelId?: string;
  channelLabel?: string;
  eventId?: string;
  wrapId?: string;
  partnerPubkey?: string;
}

export type SearchMode = "space" | "dm";

interface UseMessageSearchOpts {
  mode: SearchMode;
  spaceId?: string | null;
  channels?: SpaceChannel[];
  partnerPubkey?: string | null;
}

const HISTORY_KEY_BASE = "wired:search-history";
const MAX_HISTORY = 10;
const RESULTS_LIMIT = 50;

// ── Query Parsing ──

const FILTER_NAMES = ["from", "in", "has", "mentions", "before", "after"] as const;
/** A direct message is in no channel and tags nobody. */
const DM_FILTER_NAMES: readonly FilterName[] = ["from", "has", "before", "after"];

/** What `has:` can be asked for. */
const CONTENT_TYPES = ["link", "image", "video", "file", "embed"];

interface Token {
  text: string;
  /** It began with a quote, so it is text whatever is in it. */
  quoted: boolean;
}

/** Split at spaces, except within quotes: from:"some name" is one token. */
function tokenize(raw: string): Token[] {
  const tokens: Token[] = [];
  let current: Token | null = null;
  let inQuote = false;
  for (const ch of raw) {
    if (ch === '"') {
      current ??= { text: "", quoted: true };
      inQuote = !inQuote;
    } else if (/\s/.test(ch) && !inQuote) {
      if (current?.text) tokens.push(current);
      current = null;
    } else {
      current ??= { text: "", quoted: false };
      current.text += ch;
    }
  }
  if (current?.text) tokens.push(current);
  return tokens;
}

/**
 * Read a typed search. Without `channels` it is one of direct messages.
 * `me` is who `from:me` stands for.
 */
export function parseSearchQuery(
  raw: string,
  channels?: SpaceChannel[],
  me?: string | null,
): ParsedFilters {
  const filters: ParsedFilters = { text: "" };
  const textParts: string[] = [];
  const names: readonly FilterName[] = channels ? FILTER_NAMES : DM_FILTER_NAMES;
  const tokens = tokenize(raw);

  const filterOf = (token: Token | undefined) => {
    const colon = token && !token.quoted ? token.text.indexOf(":") : -1;
    if (colon < 0) return null;
    const name = names.find((n) => n === token!.text.slice(0, colon).toLowerCase());
    return name ? { name, value: token!.text.slice(colon + 1) } : null;
  };

  for (let i = 0; i < tokens.length; i++) {
    const filter = filterOf(tokens[i]);
    if (!filter) {
      textParts.push(tokens[i].text);
      continue;
    }
    const { name } = filter;
    let { value } = filter;
    // "from: alice", with a space as the hints write it.
    if (!value && tokens[i + 1] && !filterOf(tokens[i + 1])) value = tokens[++i].text;
    if (!value) {
      filters.incomplete = name;
      continue;
    }

    let known = true;
    switch (name) {
      case "from":
        filters.fromRaw = value;
        filters.from = resolvePeople(value, me);
        known = filters.from.length > 0;
        break;
      case "mentions":
        filters.mentionsRaw = value;
        filters.mentions = resolvePeople(value, me);
        known = filters.mentions.length > 0;
        break;
      case "in": {
        filters.channelRaw = value;
        const norm = value.replace(/^#/, "").toLowerCase();
        filters.channel = channels?.find(
          (c) =>
            c.id === value ||
            c.label.replace(/^#/, "").toLowerCase() === norm ||
            c.type.toLowerCase() === norm,
        )?.id;
        known = filters.channel !== undefined;
        break;
      }
      case "has":
        filters.has = value.toLowerCase();
        known = CONTENT_TYPES.includes(filters.has);
        break;
      case "before":
      case "after":
        filters[name] = parseDateInput(value);
        known = filters[name] !== undefined;
        break;
    }
    if (!known) filters.unknown = { name, value };
  }

  filters.text = textParts.join(" ").trim();
  return filters;
}

/** The typed search without one of its filters. */
export function withoutFilter(raw: string, name: string): string {
  return raw
    .replace(new RegExp(`(^|\\s)${name}:\\s*("[^"]*"?|\\S+)?`, "gi"), "$1")
    .replace(/\s+/g, " ")
    .trim();
}

// ── Resolution Helpers ──

/** From this length on, hex digits are the start of a key and not of a name. */
const KEY_PREFIX_LENGTH = 8;

function resolvePeople(input: string, me?: string | null): string[] {
  if (input.toLowerCase() === "me" && me) return [me];
  if (input.startsWith("npub1")) {
    try {
      const decoded = nip19.decode(input);
      return decoded.type === "npub" ? [decoded.data] : [];
    } catch {
      return [];
    }
  }
  if (/^[0-9a-f]{64}$/i.test(input)) return [input.toLowerCase()];
  return profileCache
    .searchCached(input, Infinity)
    .filter(({ pubkey, profile }) => nameFits(input, pubkey, profile))
    .map(({ pubkey }) => pubkey);
}

/** Whether what was typed is part of somebody's name, or begins their key. */
function nameFits(typed: string, pubkey: string, profile: Kind0Profile | null): boolean {
  const q = typed.toLowerCase();
  return (
    [profile?.name, profile?.display_name, profile?.nip05].some((n) => n?.toLowerCase().includes(q)) ||
    (q.length >= KEY_PREFIX_LENGTH && pubkey.startsWith(q))
  );
}

function parseDateInput(input: string): number | undefined {
  const lower = input.toLowerCase();
  const now = new Date();
  const midnight = (year: number, month: number, day: number) =>
    Math.floor(new Date(year, month, day).getTime() / 1000);

  if (lower === "today") return midnight(now.getFullYear(), now.getMonth(), now.getDate());
  if (lower === "yesterday") return midnight(now.getFullYear(), now.getMonth(), now.getDate() - 1);

  // `Date.parse` takes this form for midnight in London, not here.
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(input);
  if (iso) return midnight(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));

  const parsed = Date.parse(input);
  return isNaN(parsed) ? undefined : Math.floor(parsed / 1000);
}

function contentHasType(event: NostrEvent, type: string): boolean {
  const c = event.content;
  switch (type) {
    case "link":
      return /https?:\/\/\S+/.test(c);
    case "image":
      return (
        /https?:\/\/\S+\.(png|jpe?g|gif|webp|svg|avif)/i.test(c) ||
        event.tags.some((t) => t[0] === "image" || t[0] === "thumb")
      );
    case "video":
      return (
        /https?:\/\/\S+\.(mp4|webm|mov|avi|m3u8)/i.test(c) ||
        event.tags.some((t) => t[0] === "video" || t[0] === "stream")
      );
    case "file":
      return (
        event.tags.some((t) => t[0] === "url" || t[0] === "file") ||
        /https?:\/\/\S+\.(pdf|zip|tar|gz|rar|doc|xlsx?|csv)/i.test(c)
      );
    case "embed":
      return /https?:\/\/(www\.)?(youtube\.com|youtu\.be|twitter\.com|x\.com|spotify\.com|soundcloud\.com|open\.spotify\.com)/i.test(
        c,
      );
    default:
      return false;
  }
}

/** What an encrypted attachment is, for `has:` and for the line of a hit. */
function attachmentType(attachment: DMFileMeta): "image" | "video" | "file" {
  if (attachment.fileType.startsWith("image/")) return "image";
  return attachment.fileType.startsWith("video/") ? "video" : "file";
}
const ATTACHMENT_LABEL = { image: "Photo", video: "Video", file: "File" };

function dmHasType({ attachment }: DMMessage, content: string, type: string): boolean {
  // Its address ends in a hash, so only what came with it says what it is.
  if (attachment) return attachmentType(attachment) === type;
  switch (type) {
    case "link":
      return /https?:\/\/\S+/.test(content);
    case "image":
      return /https?:\/\/\S+\.(png|jpe?g|gif|webp|svg|avif)/i.test(content);
    case "video":
      return /https?:\/\/\S+\.(mp4|webm|mov|avi|m3u8)/i.test(content);
    case "file":
      return /https?:\/\/\S+\.(pdf|zip|tar|gz|rar|doc|xlsx?|csv)/i.test(content);
    case "embed":
      return /https?:\/\/(www\.)?(youtube\.com|youtu\.be|twitter\.com|x\.com|spotify\.com|soundcloud\.com)/i.test(content);
    default:
      return false;
  }
}

// ── Search Functions ──

const NO_IDS: string[] = [];
const NO_CHANNELS: string[][] = [];
const NO_EDITS: Record<string, string> = {};
const NO_DMS: Record<string, DMMessage[]> = {};
const NO_CONTACTS: DMContact[] = [];

/** Chat channels use the chatMessages index; others use spaceFeeds. */
function channelIds(events: RootState["events"], spaceId: string, channel: SpaceChannel): string[] {
  return (
    (channel.type === "chat"
      ? events.chatMessages[`${spaceId}:${channel.id}`]
      : events.spaceFeeds[`${spaceId}:${channel.type}`]) ?? NO_IDS
  );
}

function searchSpaceMessages(
  filters: ParsedFilters,
  channels: SpaceChannel[],
  /** Per channel, in the order of `channels`. */
  channelEventIds: readonly (readonly string[])[],
  events: ReadonlyMap<string, NostrEvent>,
  editedMessages: Record<string, string>,
  rules: MuteRules,
): MessageSearchResult[] {
  const results: MessageSearchResult[] = [];
  const textLower = filters.text.toLowerCase();

  for (const [i, channel] of channels.entries()) {
    if (filters.channel && channel.id !== filters.channel) continue;

    for (const eventId of channelEventIds[i] ?? []) {
      const event = events.get(eventId);
      if (!event) continue;

      if (textLower && !event.content.toLowerCase().includes(textLower))
        continue;
      if (filters.from && !filters.from.includes(event.pubkey)) continue;
      if (
        filters.mentions &&
        !event.tags.some(
          (t) => t[0] === "p" && filters.mentions!.includes(t[1]),
        )
      )
        continue;
      if (filters.has && !contentHasType(event, filters.has)) continue;
      if (filters.before && event.created_at >= filters.before) continue;
      if (filters.after && event.created_at <= filters.after) continue;

      const flagged = withEditTags(event, events.get(editedMessages[event.id])?.tags);
      if (mutedBy(flagged, rules)) continue;

      results.push({
        id: event.id,
        content: coveredText(flagged, loadSettings().alwaysShowSensitive) ?? event.content,
        authorPubkey: event.pubkey,
        timestamp: event.created_at,
        channelId: channel.id,
        channelLabel: (channel.label || channel.type).replace(/^#/, ""),
        eventId: event.id,
      });
    }
  }

  results.sort((a, b) => b.timestamp - a.timestamp);
  return results;
}

function searchDMMessages(
  filters: ParsedFilters,
  dmMessages: Record<string, DMMessage[]>,
  partnerPubkey: string | null,
  rules: MuteRules,
): MessageSearchResult[] {
  const results: MessageSearchResult[] = [];
  const textLower = filters.text.toLowerCase();

  const keys = partnerPubkey ? [partnerPubkey] : Object.keys(dmMessages);

  for (const pk of keys) {
    const messages = dmMessages[pk] ?? [];

    for (const msg of messages) {
      if (msg.isDeleted) continue;

      const content = msg.editedContent ?? msg.content;

      if (textLower && !content.toLowerCase().includes(textLower)) continue;
      if (filters.from && !filters.from.includes(msg.senderPubkey)) continue;
      if (filters.has && !dmHasType(msg, content, filters.has)) continue;
      if (filters.before && msg.createdAt >= filters.before) continue;
      if (filters.after && msg.createdAt <= filters.after) continue;
      if (mutedBy(asWritten(msg), rules)) continue;

      results.push({
        id: msg.id,
        content: content || (msg.attachment ? ATTACHMENT_LABEL[attachmentType(msg.attachment)] : ""),
        authorPubkey: msg.senderPubkey,
        timestamp: msg.createdAt,
        wrapId: msg.wrapId,
        partnerPubkey: pk,
      });
    }
  }

  results.sort((a, b) => b.timestamp - a.timestamp);
  return results;
}

/** The conversations whose person or room has the typed text in its name. */
function searchConversations(text: string, contacts: readonly DMContact[]): DMContact[] {
  return contacts.filter((c) =>
    c.isRoom
      ? roomTitle(c).toLowerCase().includes(text.toLowerCase())
      : nameFits(text, c.pubkey, profileCache.getCached(c.pubkey)),
  );
}

// ── Main Hook ──

export function useMessageSearch(opts: UseMessageSearchOpts) {
  const { mode, spaceId, channels, partnerPubkey } = opts;

  const [query, setQuery] = useState("");
  const [results, setResults] = useState<MessageSearchResult[]>([]);
  const [conversations, setConversations] = useState<DMContact[]>(NO_CONTACTS);
  const [resultCount, setResultCount] = useState(0);
  const [isSearching, setIsSearching] = useState(false);

  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const historyKey = useMemo(
    () => pubkey ? `${pubkey}:${HISTORY_KEY_BASE}` : HISTORY_KEY_BASE,
    [pubkey],
  );

  // What the search reads, and nothing else: this effect restarts its timer
  // when one of them changes, so with the whole event map here a busy relay
  // would keep an open search from ever finishing.
  const searching = query.trim() !== "";
  const searchedSpace = searching && mode === "space" ? spaceId : undefined;
  const channelEventIds = useAppSelector(
    (s) => (searchedSpace ? (channels ?? []).map((c) => channelIds(s.events, searchedSpace, c)) : NO_CHANNELS),
    shallowEqual,
  );
  const editedMessages = useAppSelector((s) => (searchedSpace ? s.events.editedMessages : NO_EDITS));
  // A message's edit is in no channel's list, and may be what carries the
  // content warning.
  const searchedIds = useMemo(
    () => channelEventIds.flat().flatMap((id) => (editedMessages[id] ? [id, editedMessages[id]] : id)),
    [channelEventIds, editedMessages],
  );
  const spaceEvents = useEventsByIds(searchedIds);
  const dmMsgs = useAppSelector((s) => (searching && mode === "dm" ? s.dm.messages : NO_DMS));
  // Names are looked for only where all conversations are searched.
  const contacts = useAppSelector((s) => (searching && mode === "dm" && !partnerPubkey ? s.dm.contacts : NO_CONTACTS));
  const rules = useAppSelector(selectMuteRules);

  /** What is typed right now; null while the box is empty. */
  const parsed = useMemo(
    () => (query.trim() ? parseSearchQuery(query, mode === "space" ? (channels ?? []) : undefined, pubkey) : null),
    [query, mode, channels, pubkey],
  );

  useEffect(() => {
    const showNothing = () => {
      setResults([]);
      setConversations(NO_CONTACTS);
      setResultCount(0);
      setIsSearching(false);
    };
    if (!parsed) {
      showNothing();
      return;
    }

    setIsSearching(true);

    const timer = setTimeout(() => {
      const filtered =
        parsed.from ||
        parsed.channel ||
        parsed.has ||
        parsed.mentions ||
        parsed.before !== undefined ||
        parsed.after !== undefined;

      if (parsed.unknown || (!parsed.text && !filtered)) {
        showNothing();
        return;
      }

      let found: MessageSearchResult[];

      if (mode === "space" && spaceId) {
        found = searchSpaceMessages(
          parsed,
          channels ?? [],
          channelEventIds,
          new Map(spaceEvents.map((e) => [e.id, e])),
          editedMessages,
          rules,
        );
      } else if (mode === "dm") {
        found = searchDMMessages(parsed, dmMsgs, partnerPubkey ?? null, rules);
      } else {
        found = [];
      }

      setConversations(parsed.text && !filtered ? searchConversations(parsed.text, contacts) : NO_CONTACTS);
      setResultCount(found.length);
      setResults(found.slice(0, RESULTS_LIMIT));
      setIsSearching(false);
    }, 200);

    return () => clearTimeout(timer);
  }, [parsed, mode, spaceId, channels, partnerPubkey, channelEventIds, spaceEvents, editedMessages, dmMsgs, contacts, rules]);

  // ── History ──

  const [history, setHistory] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(historyKey) ?? "[]");
    } catch {
      return [];
    }
  });

  const addToHistory = useCallback((q: string) => {
    const trimmed = q.trim();
    if (!trimmed) return;
    setHistory((prev) => {
      const next = [trimmed, ...prev.filter((h) => h !== trimmed)].slice(
        0,
        MAX_HISTORY,
      );
      localStorage.setItem(historyKey, JSON.stringify(next));
      return next;
    });
  }, [historyKey]);

  const removeFromHistory = useCallback((q: string) => {
    setHistory((prev) => {
      const next = prev.filter((h) => h !== q);
      localStorage.setItem(historyKey, JSON.stringify(next));
      return next;
    });
  }, [historyKey]);

  const clearHistory = useCallback(() => {
    setHistory([]);
    localStorage.removeItem(historyKey);
  }, [historyKey]);

  return {
    query,
    setQuery,
    parsed,
    results,
    conversations,
    resultCount,
    isSearching,
    history,
    addToHistory,
    removeFromHistory,
    clearHistory,
  };
}
