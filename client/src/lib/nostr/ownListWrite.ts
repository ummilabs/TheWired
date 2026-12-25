import { store } from "@/store";
import { getUserState } from "@/lib/db/userStateStore";
import type { NostrEvent } from "@/types/nostr";
import { APP_RELAY, BOOTSTRAP_RELAYS } from "./constants";
import { newestOwnList, ownListKey, takeOwnList } from "./ownLists";
import { signWithAccount } from "./publish";
import { INDEXER_URL_SET, relayManager } from "./relayManager";
import { normalizeRelayUrl } from "./relayUrl";

/**
 * Changing one of the person's own lists (kind 10000 mutes, 10001 pins).
 *
 * Other clients write these lists too, and a replaceable write erases
 * whatever it leaves out. So a change is made on the newest copy there is,
 * read from the relays right before it, and never on a list rebuilt from what
 * this app shows:
 *
 *   read the newest signed copy from every relay the list lives on (the copy
 *   kept from an earlier session and the ones seen at login count too) →
 *   change its tags → publish it, dated after the copy it replaces, to the
 *   relays that answered.
 *
 * - Right after the start, the relays known here are the ones kept on this
 *   computer, and the person may have left them since. A change waits until
 *   the login has looked for the current ones, and starts over if they turn
 *   out to be others while it is under way.
 * - The read waits for every relay it needs, not for the first fast, empty
 *   answer.
 * - A relay that did not answer is not written to: its copy is unknown.
 * - Without an answer nothing is published.
 * - A list that was not found is unknown, not empty, while a relay that may
 *   hold it is silent.
 * - Changes to a list run one at a time, so a quick second one builds on the
 *   first.
 */

/** The login looks for the relay list for 10 s at most. */
const RELAY_LIST_TIMEOUT_MS = 12_000;
const READ_TIMEOUT_MS = 6_000;
/** How often the read looks whether a relay it waits for has failed. */
const LIVENESS_POLL_MS = 250;
/** Times a change starts over because the list, or the relays it lives on,
 *  changed meanwhile. */
const MAX_RESTARTS = 2;

const RELAYS_CHANGED = "Your relay list has just changed. Try again.";

/** Nothing was published. The message is written for the person. */
export class ListNotSaved extends Error {
  override name = "ListNotSaved";
}

/** No list was found, and this change would start one. A silent relay may hold
 *  the list, and the new one would take its place for good. */
export function refuseIfUnknown(silent: string[]): void {
  if (silent.length === 0) return;
  // Short: the notice shows two lines.
  const them = silent.length > 1 ? "them" : "it";
  throw new ListNotSaved(`No answer from ${silent.join(", ")}. Try again later, or turn ${them} off in Settings.`);
}

export interface ListContent {
  tags: string[][];
  content: string;
}

export interface ListChange {
  pubkey: string;
  kind: number;
  /** One of the person's own relays has to answer, if they have any that is
   *  not turned off here: the app relay alone does not know what another
   *  client saved. */
  needsOwnRelay?: boolean;
  /** The list as it should read, or null when there is nothing to change.
   *  `base` is the newest copy, null when none was found; `silent` names the
   *  relays that did not answer and may hold one. */
  change(base: NostrEvent | null, silent: string[]): ListContent | null | Promise<ListContent | null>;
  /** Show a copy in the app: the newest one, whether it was changed or not. */
  adopt(list: NostrEvent): void;
}

const norm = (u: string) => normalizeRelayUrl(u) ?? u;

/** Where the list lives.
 *  - `own`: the person's NIP-65 write relays.
 *  - `required`: those and the app relay; for a person without a relay list,
 *    the app's default relays. The read waits for each of them, unless its
 *    connection failed.
 *  - `asked`: also any other connected write relay (a space host, say), whose
 *    answer counts but is not waited for.
 *  Relays the person turned off are never dialed. Indexer-only relays are left
 *  out: they do not serve these kinds, so waiting for them would stall every
 *  change. */
function listRelays(): { asked: string[]; required: string[]; own: string[] } {
  const state = store.getState();
  const disabled = new Set(state.relays.disabledRelays.map(norm));
  const usable = (u: string) => !disabled.has(u) && !INDEXER_URL_SET.has(u);
  const listed = state.identity.relayList
    .filter((r) => r.mode === "write" || r.mode === "read+write")
    .map((r) => norm(r.url));
  const home = listed.length > 0 ? listed : BOOTSTRAP_RELAYS.map(norm);
  const required = [...new Set([norm(APP_RELAY), ...home])].filter(usable);
  const others = relayManager.getWriteRelays().map((c) => norm(c.url)).filter(usable);
  const asked = [...new Set([...required, ...others])];
  return { asked, required: required.length > 0 ? required : asked, own: listed.filter(usable) };
}

/** Waits until the login has looked for the person's relay list. */
function relayListKnown(): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (done: () => void) => {
      clearTimeout(timer);
      stop();
      done();
    };
    const look = () => {
      if (store.getState().identity.relayListCreatedAt !== 0) settle(resolve);
    };
    const timer = setTimeout(
      () => settle(() => reject(new ListNotSaved("Your relay list is still loading. Try again in a moment."))),
      RELAY_LIST_TIMEOUT_MS,
    );
    const stop = store.subscribe(look);
    look();
  });
}

/** Read the list from the relays into ownLists. Answers with the relays that
 *  sent EOSE: from the others, "no list" means "unknown", not "empty". */
function readList(pubkey: string, kind: number, relays: { asked: string[]; required: string[] }): Promise<Set<string>> {
  return new Promise((resolve) => {
    const answered = new Set<string>();
    let done = false;
    let subId: string | null = null;
    const timer = setTimeout(() => finish(), READ_TIMEOUT_MS);
    const poll = setInterval(() => check(), LIVENESS_POLL_MS);
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      if (subId) relayManager.closeSubscription(subId);
      resolve(new Set(answered)); // a late answer no longer counts
    }
    // A required relay is settled once it answered, or once its socket is in
    // error or closed: a dead relay will not answer in time.
    function check() {
      const conns = relayManager.getAllConnections();
      const settled = (u: string) => {
        if (answered.has(u)) return true;
        const status = conns.get(u)?.getStatus();
        return status === "error" || status === "disconnected";
      };
      if (answered.size > 0 && relays.required.every(settled)) finish();
    }
    subId = relayManager.subscribe({
      filters: [{ kinds: [kind], authors: [pubkey], limit: 1 }],
      relayUrls: relays.asked,
      priority: "page", // the person is waiting; on a full relay it must not queue
      onEvent: (event: NostrEvent) => {
        if (event.kind === kind) takeOwnList(event, pubkey);
      },
      onEOSE: (_subId: string, relayUrl: string) => {
        // Distinct relays: a reconnect re-sends the REQ, and its second EOSE
        // must not count as another relay answering.
        answered.add(norm(relayUrl));
        check();
      },
    });
    // A relay that answered synchronously finished before the id existed.
    if (done) relayManager.closeSubscription(subId);
  });
}

async function runChange(c: ListChange, restarts = 0): Promise<void> {
  const { pubkey, kind } = c;
  const stillOwn = () => store.getState().identity.pubkey === pubkey;
  const sameAccount = () => {
    if (!stillOwn()) throw new ListNotSaved("Another account is signed in now.");
  };
  const startOver = (reason: string) => {
    if (restarts >= MAX_RESTARTS) throw new ListNotSaved(reason);
    return runChange(c, restarts + 1);
  };
  sameAccount();
  try {
    await relayListKnown();
    sameAccount();
    // Relays can lag behind, or be unreachable: the last copy this computer
    // saw is never older than what the person knows of.
    const kept = await getUserState<NostrEvent>(ownListKey(kind)).catch(() => undefined);
    if (kept?.kind === kind) takeOwnList(kept, pubkey);

    const relays = listRelays();
    const relaysChanged = () => listRelays().required.join() !== relays.required.join();
    const answered = await readList(pubkey, kind, relays);
    sameAccount();
    if (relaysChanged()) return await startOver(RELAYS_CHANGED);
    const heard = (u: string) => answered.has(u);
    if (!relays.required.some(heard)) {
      throw new ListNotSaved("No relay answered. Try again in a moment.");
    }
    if (c.needsOwnRelay && relays.own.length > 0 && !relays.own.some(heard)) {
      throw new ListNotSaved(
        "None of your own relays answered. Try again in a moment, or check Settings → Relays.",
      );
    }

    const base = newestOwnList(pubkey, kind);
    const silent = relays.required.filter((u) => !heard(u)).map((u) => u.replace(/^wss?:\/\//, ""));
    const next = await c.change(base, silent);
    // That can take minutes too (an encrypted half to open), and the signer
    // asked next belongs to whoever is signed in by now.
    sameAccount();
    if (!next) return;

    const signed = await signWithAccount({
      pubkey,
      // Newer than the copy it replaces, or relays keep that one. The base is
      // at most a few minutes ahead (isTrustedList), so this is bounded.
      created_at: Math.max(Math.floor(Date.now() / 1000), (base?.created_at ?? 0) + 1),
      kind,
      tags: next.tags,
      content: next.content,
    }).catch(() => {
      throw new ListNotSaved("Your signer did not sign the change.");
    });
    sameAccount();
    if (signed.pubkey !== pubkey) throw new ListNotSaved("Your signer answered for another account.");
    // A signature can take minutes (a remote signer that asks). If another
    // client saved the list meanwhile, start over on that copy.
    if (relaysChanged()) return await startOver(RELAYS_CHANGED);
    if (newestOwnList(pubkey, kind) !== base) {
      return await startOver("The list keeps changing on another device. Try again.");
    }

    // Only the relays that answered: one that did not may hold a copy this
    // change never saw.
    const results = await relayManager.publishWithConfirmation(signed, [...answered]);
    if (!results.some((r) => r.success)) {
      throw new ListNotSaved("No relay accepted the change. Try again in a moment.");
    }
    takeOwnList(signed, pubkey);
  } finally {
    const list = newestOwnList(pubkey, kind);
    if (list && stillOwn()) c.adopt(list);
  }
}

const queues = new Map<number, Promise<unknown>>();

/** Change a list. Resolves once a relay took it, or when it already read that
 *  way; rejects when nothing was published. */
export function changeOwnList(c: ListChange): Promise<void> {
  const run = (queues.get(c.kind) ?? Promise.resolve()).then(() => runChange(c));
  queues.set(c.kind, run.catch(() => {}));
  return run;
}

export function sameTags(a: readonly (readonly string[])[], b: readonly (readonly string[])[]): boolean {
  return (
    a.length === b.length &&
    a.every((tag, i) => tag.length === b[i].length && tag.every((v, j) => v === b[i][j]))
  );
}
