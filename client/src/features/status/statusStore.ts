import { useCallback, useSyncExternalStore } from "react";
import { LRUCache } from "lru-cache";
import { store } from "@/store";
import { fetchPage } from "@/lib/nostr/relayFetch";
import { loadSettings } from "@/features/settings/appSettingsStore";
import { contentWarningOf } from "@/lib/content/contentWarning";
import { mutedBy, selectMuteRules, writtenRelease } from "@/lib/content/muted";
import { BOOTSTRAP_RELAYS } from "@/lib/nostr/constants";
import { signAndPublish } from "@/lib/nostr/publish";
import { withoutTurnedOff } from "@/lib/nostr/relayList";
import { relayManager } from "@/lib/nostr/relayManager";
import { normalizeRelayUrl } from "@/lib/nostr/relayUrl";
import { isNewerEvent } from "@/lib/nostr/replaceable";
import { isValidEventStructure } from "@/lib/nostr/validation";
import { verifyBridge } from "@/lib/nostr/verifyWorkerBridge";
import { EVENT_KINDS, type NostrEvent } from "@/types/nostr";
import { buildStatus, readStatus, STATUS_TYPES, statusText, statusType, type Status, type StatusType } from "./status";

/**
 * The statuses of the people on screen, and the signed-in person's own one.
 *
 * Reading them is cheap on purpose: everybody whose name is on screen is asked
 * about together, one request at a time, and a request ends with its answer.
 * There is no standing subscription, one answer per person is kept for a
 * while, and nobody is asked about right after an account change.
 *
 * Not in Redux: a slice would be in the startup bundle, and only the lines
 * that show a status need it. All of it goes when the account changes.
 */

/** Long enough for the rows of one screen to share a request. */
const GATHER_MS = 50;
const MAX_PER_REQUEST = 100;
const ANSWER_MS = 4_000;
/** The requests of a login go first. */
const AFTER_LOGIN_MS = 10_000;

/** Somebody who stays on screen is asked about again after this time, */
const ASK_AGAIN_MS = 5 * 60_000;
/** and after this one if no relay answered. */
const RETRY_MS = 60_000;
/** How long a status is shown on while the relay it came from is silent, */
const HOLD_MS = 15 * 60_000;
/** and while a new one has not arrived at the relays yet. */
const ON_ITS_WAY_MS = 60_000;

export type Statuses = Partial<Record<StatusType, Status>>;
const NONE: Statuses = {};

/** The newest status a person has published, of each type. */
type Newest = Partial<Record<StatusType, NostrEvent>>;

interface Held {
  event: NostrEvent;
  status: Status | null;
  /** When a relay last had it. */
  seenAt: number;
}

interface Answer {
  held: Partial<Record<StatusType, Held>>;
  shown: Statuses;
  askAgainAt: number;
}

const answers = new LRUCache<string, Answer>({ max: 1_000 });
/** Who is on screen, with the lines that show them. */
const watched = new Map<string, Set<() => void>>();
let lookTimer: ReturnType<typeof setTimeout> | undefined;
/** The request under way. */
let asking: object | null = null;
let quietUntil = 0;

let account = store.getState().identity.pubkey;
let mutes = selectMuteRules(store.getState());

store.subscribe(() => {
  const state = store.getState();
  if (state.identity.pubkey !== account) {
    account = state.identity.pubkey;
    forgetStatuses(Date.now() + AFTER_LOGIN_MS);
  }
  const rules = selectMuteRules(state);
  if (rules !== mutes) {
    mutes = rules;
    look();
  }
});

/** What was read for one account is not shown to another. (Also a test seam.) */
export function forgetStatuses(askFrom = 0): void {
  answers.clear();
  asking = null;
  quietUntil = askFrom;
  look();
}

/** Member lists are other people's: one bad key would have a relay refuse the
 *  request for everybody in it. */
const PUBKEY = /^[0-9a-f]{64}$/;

// ── What is shown ───────────────────────────────────────────────────────

/** What the person has muted, and what its author has put behind a content
 *  warning: one line has no room for a cover. */
function isHidden(event: NostrEvent, { text, link }: Status): boolean {
  if (event.pubkey === account) return false;
  if (contentWarningOf(event) !== null && !loadSettings().alwaysShowSensitive) return true;
  if (mutedBy(event, mutes, `${text} ${link?.host ?? ""}`)) return true;
  // The track it names has an author as well.
  const track = event.tags.find((t) => t[0] === "a")?.[1];
  return !!track && !!mutedBy(writtenRelease(track), mutes);
}

/** What there is to show of somebody right now: the same object for as long
 *  as it says the same. */
function current(pubkey: string): Statuses {
  const answer = answers.get(pubkey);
  if (!answer) return NONE;
  const now: Statuses = {};
  for (const type of STATUS_TYPES) {
    const { event, status } = answer.held[type] ?? {};
    if (event && status && (status.expires ?? Infinity) * 1000 > Date.now() && !isHidden(event, status)) now[type] = status;
  }
  if (STATUS_TYPES.some((type) => now[type]?.id !== answer.shown[type]?.id)) answer.shown = now;
  return answer.shown;
}

/** The statuses of somebody who is on screen (nobody: null). */
export function useStatuses(pubkey: string | null): Statuses {
  const watch = useCallback(
    (line: () => void) => {
      if (!pubkey) return () => {};
      const lines = watched.get(pubkey) ?? new Set();
      watched.set(pubkey, lines.add(line));
      lookIn(GATHER_MS);
      return () => {
        lines.delete(line);
        if (lines.size === 0) watched.delete(pubkey);
      };
    },
    [pubkey],
  );
  return useSyncExternalStore(watch, () => (pubkey ? current(pubkey) : NONE));
}

function lookIn(ms: number): void {
  clearTimeout(lookTimer);
  lookTimer = setTimeout(look, ms);
}

/** Show what is true by now, and ask about everybody it is time for. */
function look(): void {
  const now = Date.now();
  let next = Math.max(quietUntil, now + (quietUntil > now ? 0 : RETRY_MS));
  const due: string[] = [];
  for (const [pubkey, lines] of watched) {
    for (const line of lines) line();
    // The next one to run out is taken away on time.
    for (const { expires } of Object.values(current(pubkey))) if (expires) next = Math.min(next, expires * 1000);
    if ((answers.get(pubkey)?.askAgainAt ?? 0) <= now && PUBKEY.test(pubkey) && !mutes.accounts.has(pubkey)) due.push(pubkey);
  }
  if (watched.size > 0) lookIn(next - now);
  if (due.length > 0 && !asking && now >= quietUntil && !document.hidden) void ask(due.slice(0, MAX_PER_REQUEST));
}

// ── Asking the relays ───────────────────────────────────────────────────

async function ask(people: string[]): Promise<void> {
  const request = (asking = {});
  const reply = await fetchStatuses(people);
  // The account it was asked for has been left.
  if (asking !== request) return;
  asking = null;
  for (const pubkey of people) keep(pubkey, reply);
  look();
}

interface Reply {
  newest: Map<string, Newest>;
  /** How many relays answered in time. */
  answered: number;
  /** All of them did. */
  complete: boolean;
}

/**
 * The relays that are asked: the person's own ones and the default ones, over
 * the connections there are. Never one that only somebody else's data names:
 * it would learn whose names are on this screen.
 */
function statusRelays(): string[] {
  const urls = withoutTurnedOff([...store.getState().identity.relayList.map((r) => r.url), ...BOOTSTRAP_RELAYS]);
  return [...new Set(urls.map((url) => normalizeRelayUrl(url) ?? url))];
}

async function fetchStatuses(people: string[]): Promise<Reply> {
  const relays = statusRelays();
  const { events, answered } = await fetchPage(
    {
      kinds: [EVENT_KINDS.USER_STATUS],
      authors: people,
      "#d": [...STATUS_TYPES],
      limit: people.length * STATUS_TYPES.length,
    },
    relays.filter((url) => relayManager.isConnected(url)),
    ANSWER_MS,
    () => {},
    "lookup",
  );
  const asked = new Set(people);
  const newest = new Map<string, Newest>();
  const usable = events.filter((e) => isValidEventStructure(e) && e.kind === EVENT_KINDS.USER_STATUS && asked.has(e.pubkey));
  for (const event of usable.sort((a, b) => (isNewerEvent(a, b) ? -1 : 1))) {
    const type = statusType(event);
    const known = newest.get(event.pubkey);
    // An older version, or a forged one: the next one may be real.
    if (!type || known?.[type] || !(await verifyBridge.verify(event).catch(() => false))) continue;
    newest.set(event.pubkey, { ...known, [type]: event });
  }
  return { newest, answered, complete: answered === relays.length };
}

function hold(event: NostrEvent): Held {
  return { event, status: readStatus(event), seenAt: Date.now() };
}

function keep(pubkey: string, { newest, answered, complete }: Reply): void {
  const now = Date.now();
  const before = answers.get(pubkey);
  const held: Answer["held"] = {};
  for (const type of STATUS_TYPES) {
    const found = newest.get(pubkey)?.[type];
    const had = before?.held[type];
    if (found && !(had && isNewerEvent(had.event, found))) held[type] = hold(found);
    // A relay that has an older one does not make it the current one again.
    else if (had && (found || now - had.seenAt < (complete ? ON_ITS_WAY_MS : HOLD_MS))) held[type] = had;
  }
  answers.set(pubkey, { held, shown: before?.shown ?? NONE, askAgainAt: now + (answered ? ASK_AGAIN_MS : RETRY_MS) });
}

// ── One's own ───────────────────────────────────────────────────────────

/** Show a status this app has just published without waiting for the relays. */
export function noteStatus(event: NostrEvent): void {
  const type = statusType(event);
  if (!type || event.pubkey !== account) return;
  const { held, shown, askAgainAt } = answers.get(event.pubkey) ?? { held: {}, shown: NONE, askAgainAt: 0 };
  answers.set(event.pubkey, { held: { ...held, [type]: hold(event) }, shown, askAgainAt });
  look();
}

/**
 * Publish what the signed-in person is up to; an empty text takes it away.
 *
 * The newest copy is read first, so that this one is dated after it whatever
 * another computer's clock said, and so that a new end does not drop what
 * another app has added to the same text. One relay's answer is enough: a
 * status is one line, and nothing is lost with an older one.
 */
export async function writeStatus(written: string, expires?: number): Promise<void> {
  const pubkey = store.getState().identity.pubkey;
  if (!pubkey) return;
  const reply = await fetchStatuses([pubkey]);
  if (store.getState().identity.pubkey !== pubkey) return;
  if (reply.answered === 0) throw new Error("None of your relays answered. Try again in a moment.");
  keep(pubkey, reply);
  const before = answers.get(pubkey)?.held.general?.event;

  const text = statusText(written);
  const tags: string[][] = [];
  if (text) {
    if (before && statusText(before.content) === text) {
      tags.push(...before.tags.filter(([name]) => name !== "d" && name !== "expiration"));
    }
    if (expires) tags.push(["expiration", String(expires)]);
  }
  const createdAt = Math.max(Math.floor(Date.now() / 1000), (before?.created_at ?? 0) + 1);
  noteStatus(await signAndPublish(buildStatus(pubkey, "general", { text, createdAt, tags })));
}
