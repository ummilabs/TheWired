import { getDB } from "@/lib/db/database";
import { isEncryptedSpaceId } from "@/features/spaces/e2ee/spaceIdFormat";
import { store } from "@/store";
import {
  draftAt,
  draftKey,
  draftKeys,
  isEmptyDraft,
  isForgotten,
  onDraftChange,
  placeOfSaved,
  putDraft,
  putDraftInFront,
  unsentAt,
  type MessageDraft,
} from "./messageDrafts";

/**
 * Unsent messages across restarts: each draft is one row of `user_state`, under
 * its account's prefix, so logging out clears it with everything else of that
 * account. Loaded after the first paint (`app/afterStart.ts`).
 *
 * The draft for an encrypted space is never written. Its text would be the
 * only plain copy on a disk that otherwise holds none.
 */
const SAVE_AFTER_MS = 500;

const waiting = new Set<string>();
const loaded = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;
let started = false;
/** To the other tabs of the browser. */
let tabs: BroadcastChannel | undefined;
let seenSpaces: unknown;

/** Any part of `<account>:draft:chat:<space>:<channel>` that names an encrypted
 *  space will do. Without an account, no logout would ever clear the row. */
const staysInMemory = (key: string) => key.startsWith("null:") || key.split(":").some(isEncryptedSpaceId);

/** While a space's channels are not known, it shows a chat with one of these
 *  ids. Real channels do not have them, but for `chat` in a relay-only space. */
const STAND_IN = /^(.+):(?:default-)?chat$/;

/** What was typed in a stand-in goes to the space's first chat, once that is
 *  known and the stand-in is no longer open: no list leads back to it. */
function leaveStandIn(key: string): void {
  const space = key.match(STAND_IN)?.[1];
  if (!space || isEmptyDraft(draftAt(key))) return;
  const { identity, spaces } = store.getState();
  const chats = draftKey(identity.pubkey, "chat:");
  if (!key.startsWith(chats) || key === chats + spaces.activeChannelId) return;
  const channels = (spaces.channels[space.slice(chats.length)] ?? []).filter((c) => c.type === "chat");
  const first = channels.find((c) => c.isDefault) ?? channels[0];
  if (!first || channels.some((c) => key === `${space}:${c.id}`)) return;
  // In this order both are written at once, and quitting now loses nothing.
  putDraftInFront(`${space}:${first.id}`, draftAt(key));
  putDraft(key, draftAt(""));
}

function changed(key: string): void {
  leaveStandIn(key);
  if (staysInMemory(key)) return;
  waiting.add(key);
  // Sent or deleted: at once, or quitting right after would bring it back.
  if (isEmptyDraft(unsentAt(key))) flushDrafts();
  // Not restarted while typing goes on: at most this much is ever unsaved.
  else timer ??= setTimeout(flushDrafts, SAVE_AFTER_MS);
}

/** Write what is waiting now; do nothing otherwise. */
export function flushDrafts(): void {
  clearTimeout(timer);
  timer = undefined;
  if (waiting.size === 0) return;
  // Read here and not after the database answered: a logout that comes next
  // has to find these rows written, so that it can clear them.
  const rows = [...waiting].map((key) => ({ key, draft: unsentAt(key) }));
  waiting.clear();
  void write(rows).catch(() => {
    // No room, or no database: still in memory, and tried again with the next change.
    for (const { key } of rows) waiting.add(key);
  });
}

/** What can be used of a row. It may be damaged, or from another version. */
function draftIn(data: unknown): MessageDraft {
  const { text, mentions, emojis, gif } = (data ?? {}) as Partial<MessageDraft>;
  return {
    text: typeof text === "string" ? text : "",
    mentions: mentions instanceof Map ? mentions : new Map(),
    emojis: emojis instanceof Map ? emojis : new Map(),
    gif: typeof gif?.url === "string" ? gif : null,
  };
}

async function write(rows: { key: string; draft: MessageDraft }[]): Promise<void> {
  const tx = (await getDB()).transaction("user_state", "readwrite");
  const gone: typeof rows = [];
  for (const { key, draft } of rows) {
    const { text, mentions, emojis, gif } = draft;
    if (isEmptyDraft(draft)) {
      void tx.store.get(key).then((row) => row && gone.push({ key, draft: draftIn(row.data) }));
      void tx.store.delete(key);
    } else void tx.store.put({ key, data: { text, mentions, emojis, gif }, _cachedAt: Date.now() });
  }
  await tx.done;
  for (const { key, draft } of gone) tabs?.postMessage({ key, text: draft.text, gif: draft.gif?.url });
}

/** A draft that was sent or deleted in another tab, which had read it from the
 *  same disk: left here, the next Enter would send it once more. */
function dropSame({ key, text, gif }: { key: string; text: string; gif?: string }): void {
  const here = draftAt(key);
  if (here.text === text && here.gif?.url === gif) putDraft(key, draftAt(""));
}

/** Once per account while the app runs: after that, memory is ahead of the disk. */
async function loadDrafts(account: string): Promise<void> {
  if (loaded.has(account)) return;
  loaded.add(account);
  try {
    const rows = await (await getDB()).getAll("user_state", IDBKeyRange.bound(`${account}:draft:`, `${account}:draft:\uffff`));
    if (store.getState().identity.pubkey !== account) {
      // Logged out or switched away meanwhile: not to be brought back now.
      loaded.delete(account);
      return;
    }
    for (const { key, data } of rows) {
      const draft = draftIn(data);
      if (isForgotten(key) || placeOfSaved(key) !== key) changed(key);
      if (!isForgotten(key) && !isEmptyDraft(draft)) putDraftInFront(placeOfSaved(key), draft);
    }
  } catch {
    // Unreadable: drafts of this run still work, from memory.
  }
}

/** Starts once, for as long as the app runs. */
export function startDraftStorage(): void {
  if (started) return;
  started = true;
  if (window.BroadcastChannel) {
    tabs = new BroadcastChannel("wired:drafts");
    tabs.onmessage = (event) => dropSame(event.data);
  }
  draftKeys().forEach(changed);
  onDraftChange(changed);
  window.addEventListener("beforeunload", flushDrafts);
  const follow = () => {
    const { identity, spaces } = store.getState();
    if (identity.pubkey) void loadDrafts(identity.pubkey);
    if (spaces === seenSpaces) return;
    seenSpaces = spaces;
    draftKeys().forEach(leaveStandIn);
  };
  follow();
  store.subscribe(follow);
}
