// Keep the platform relay in the account's OWN kind-10050 DM relay list
// (docs/DM_WIRE_CONTRACT.md §1, sender rules). Clients that follow NIP-17 to
// the letter deliver a wrap only to the recipient's listed relays, and the
// backend's push ingester (and the phone) read wraps only from the platform
// relay — so a list written by another client without it means no push for
// anything sent to this account from such a client.
//
// Rule (the mobile app applies the same one):
//  - list already names it → nothing to do, stamp the check;
//  - list lacks it → republish the SAME list with the platform relay appended,
//    every other relay and the order untouched; re-check at most once a day;
//  - a list that lacks it and is NEWER than one that named it was saved
//    without it on purpose (here or in another client): opt out, never append
//    again — until the user puts it back, which lifts the opt-out;
//  - no list at all → publish the default one. Only once that is certain: a
//    relay that did not answer may hold the list they chose elsewhere.
//
// Loaded some seconds after a login (login/relayBootstrap), not with the app.

import { APP_RELAY, BOOTSTRAP_RELAYS } from "./constants";
import { normalizeRelayUrl } from "./relayUrl";
import { APP_RELAY_URL, parseDMRelayList } from "./dmRelayList";
import { takeDMRelayList } from "./loginFlow";
import { changeOwnList, ListNotSaved, ownRelaysKnown, whileSignedIn } from "./ownListRelays";
import { keptOwnList } from "./ownListStore";
import { getUserState, saveUserState } from "../db/userStateStore";
import { store } from "../../store";
import { EVENT_KINDS, type NostrEvent } from "../../types/nostr";

export const APP_RELAY_RECHECK_MS = 24 * 60 * 60 * 1000;
/** userStateStore key (per account) of the AppRelayListRecord. */
export const DM_RELAY_APP_RELAY_RECORD_KEY = "dm_relay_list_app_relay";

/** What a first list names. */
const DEFAULT_RELAYS = [APP_RELAY, "wss://relay.damus.io", "wss://nos.lol"];

/** When to look again while relays are silent; longer every time. */
export const LOOK_AGAIN_MS = 10 * 60 * 1000;
/** Looks at which a silent relay holds up an append. */
const PATIENT_LOOKS = 2;

/** What this device remembers about the platform relay in the own list. */
export interface AppRelayListRecord {
  /** Last time the list was judged (ms). */
  checkedAt: number;
  /** created_at (s) of a list this device published with the relay appended.
   *  Written by versions up to 0.8.3; `presentAt` has it since. */
  appendedAt?: number;
  /** created_at (s) of the newest list we saw that DID carry the relay. A later
   *  list without it is a removal, whoever published the earlier one. */
  presentAt?: number;
  /** The user removed it after it was in their list: leave their list alone. */
  optOut?: boolean;
}

export interface AppRelayPlan {
  action: "append" | "keep" | "opt_out" | "skip";
  /** What to remember. */
  record?: AppRelayListRecord;
}

function listHasAppRelay(urls: readonly string[]): boolean {
  return urls.some((url) => (normalizeRelayUrl(url) ?? url) === APP_RELAY_URL);
}

/** Pure decision for one look at the account's current list. */
export function planAppRelayAppend(input: {
  list: readonly string[];
  /** created_at (s) of the list event. */
  listCreatedAt: number;
  record: AppRelayListRecord | undefined;
  nowMs: number;
}): AppRelayPlan {
  const { list, listCreatedAt, record, nowMs } = input;
  if (listHasAppRelay(list)) {
    return {
      action: "keep",
      record: {
        checkedAt: nowMs,
        appendedAt: record?.appendedAt,
        presentAt: Math.max(listCreatedAt, record?.presentAt ?? 0),
        optOut: false,
      },
    };
  }
  if (record?.optOut) return { action: "skip" };
  const hadIt = Math.max(record?.appendedAt ?? -1, record?.presentAt ?? -1);
  if (hadIt >= 0 && listCreatedAt > hadIt) {
    // Newer than a list that carried the relay (ours or anyone's) and without
    // it: a deliberate removal.
    return { action: "opt_out", record: { ...record, checkedAt: nowMs, optOut: true } };
  }
  if (record && nowMs - record.checkedAt < APP_RELAY_RECHECK_MS) return { action: "skip" };
  return { action: "append" };
}

/**
 * Apply the rule to `pubkey`'s list, once per login.
 *
 * Nobody has clicked for this, so it is more careful than a change the person
 * makes. It never asks a remote (NIP-46) signer, which would show them a
 * prompt they cannot place. And while a relay is silent, which may have a newer
 * list, it waits for a better moment: right after a start many are slow.
 */
export async function keepOwnDMRelayList(pubkey: string, look = 0): Promise<void> {
  const kind = EVENT_KINDS.DM_RELAYS;
  // Once per session, also when nothing is to do here: this computer notes
  // which relay list is the newest (ownListRelays).
  if (look === 0) void ownRelaysKnown({ pubkey, kind: EVENT_KINDS.RELAY_LIST }).catch(() => {});
  try {
    const record = await whileSignedIn(pubkey, getUserState<AppRelayListRecord>(DM_RELAY_APP_RELAY_RECORD_KEY));
    const judge = (list: NostrEvent) =>
      planAppRelayAppend({
        list: parseDMRelayList(list),
        listCreatedAt: list.created_at,
        record,
        nowMs: Date.now(),
      });

    let list = await whileSignedIn(pubkey, keptOwnList(pubkey, kind));
    // `dmRelayList`: versions up to 0.8.3 kept a list without its date.
    const { signerType, dmRelayList } = store.getState().identity;
    if (signerType !== "nip46" && (!list || judge(list).action === "append")) {
      const change = changeOwnList({
        pubkey,
        kind,
        isAutomatic: true,
        // Where other people's apps look it up.
        alsoOn: BOOTSTRAP_RELAYS,
        change: (base, { missing }) => {
          if (!base) {
            return dmRelayList.length > 0 ? null : { tags: DEFAULT_RELAYS.map((url) => ["relay", url]), content: "" };
          }
          if (look < PATIENT_LOOKS && missing.some((relay) => !relay.unreachable)) {
            throw new ListNotSaved("A relay is silent.", true);
          }
          if (judge(base).action !== "append") return null;
          return { tags: [...base.tags, ["relay", APP_RELAY_URL]], content: base.content };
        },
        adopt: (newest) => void takeDMRelayList(pubkey, newest),
      });
      list = await whileSignedIn(pubkey, change);
    }
    const plan = list && judge(list);
    if (plan?.record) await saveUserState(DM_RELAY_APP_RELAY_RECORD_KEY, plan.record);
  } catch (err) {
    // Any other failure can wait for the next login. An account that was left
    // meanwhile ends here too.
    if (!(err instanceof ListNotSaved && err.later)) return;
    setTimeout(() => void keepOwnDMRelayList(pubkey, look + 1), LOOK_AGAIN_MS * (look + 1));
  }
}
