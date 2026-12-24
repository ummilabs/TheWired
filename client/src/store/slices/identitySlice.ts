import { createSlice, type PayloadAction } from "@reduxjs/toolkit";
import type { Kind0Profile } from "../../types/profile";
import type { RelayListEntry } from "../../types/relay";
import { sameMute } from "../../lib/nostr/muteList";

export type SignerType = "nip07" | "tauri_keystore" | "nip46" | null;

export interface AccountEntry {
  pubkey: string;
  signerType: SignerType;
  addedAt: number;
}

export interface MuteEntry {
  type: "pubkey" | "tag" | "word" | "event";
  value: string;
  /** From the encrypted half of the list, which only the person can read. */
  private?: true;
}

/** One mute (`on`) or unmute. */
export interface MuteOp {
  entry: MuteEntry;
  on: boolean;
}

function applyMute(list: MuteEntry[], { entry, on }: MuteOp): MuteEntry[] {
  const others = list.filter((m) => !sameMute(m, entry));
  if (!on) return others;
  return others.length < list.length ? list : [...list, entry];
}

interface IdentityState {
  pubkey: string | null;
  signerType: SignerType;
  profile: Kind0Profile | null;
  /** True once we've resolved the user's current kind:0 (or confirmed none exists
   *  via EOSE). The profile editors gate Save on this so a republish can't clobber
   *  the real profile on relays with a thin form submitted before it loaded. */
  profileChecked: boolean;
  relayList: RelayListEntry[];
  followList: string[];
  knownFollowers: string[];
  muteList: MuteEntry[];
  /** Mutes shown but not saved yet, oldest first. A list that arrives
   *  meanwhile gets them applied again, so it does not undo them on screen. */
  pendingMutes: MuteOp[];
  pinnedNoteIds: string[];
  profileCreatedAt: number;
  followListCreatedAt: number;
  muteListCreatedAt: number;
  pinnedNotesCreatedAt: number;
  /** When `relayList` was signed. 0: which relays the person uses is not known;
   *  the list is at best the one kept on this computer. 1: they have none. */
  relayListCreatedAt: number;
  /** The relays that have answered the login's search for the relay list. While
   *  one is missing, "not found" does not mean "there is none". */
  relayListAnsweredBy: string[];
  dmRelayList: string[];
  dmRelayListCreatedAt: number;
  /** All stored accounts (for multi-account switching) */
  accounts: AccountEntry[];
  /** True while switching accounts — prevents flash of login screen */
  switchingAccount: boolean;
}

const initialState: IdentityState = {
  pubkey: null,
  signerType: null,
  profile: null,
  profileChecked: false,
  relayList: [],
  followList: [],
  knownFollowers: [],
  muteList: [],
  pendingMutes: [],
  pinnedNoteIds: [],
  profileCreatedAt: 0,
  followListCreatedAt: 0,
  muteListCreatedAt: 0,
  pinnedNotesCreatedAt: 0,
  relayListCreatedAt: 0,
  relayListAnsweredBy: [],
  dmRelayList: [],
  dmRelayListCreatedAt: 0,
  accounts: [],
  switchingAccount: false,
};

export const identitySlice = createSlice({
  name: "identity",
  initialState,
  reducers: {
    login(
      state,
      action: PayloadAction<{ pubkey: string; signerType: SignerType }>,
    ) {
      state.pubkey = action.payload.pubkey;
      state.signerType = action.payload.signerType;
    },
    logout(state) {
      Object.assign(state, initialState);
    },
    setProfile(
      state,
      action: PayloadAction<{ profile: Kind0Profile; createdAt: number }>,
    ) {
      // We've now seen a real kind:0 — safe to edit/republish even if a stale
      // (older created_at) duplicate is what arrived.
      state.profileChecked = true;
      if (action.payload.createdAt <= state.profileCreatedAt) return;
      state.profile = action.payload.profile;
      state.profileCreatedAt = action.payload.createdAt;
    },
    /** Mark that we've finished looking for the user's kind:0 (e.g. EOSE with no
     *  profile found — a brand-new user). Lets the editors enable Save. */
    markProfileChecked(state) {
      state.profileChecked = true;
    },
    setRelayList(
      state,
      action: PayloadAction<{ entries: RelayListEntry[]; createdAt: number }>,
    ) {
      if (action.payload.createdAt < state.relayListCreatedAt) return;
      state.relayList = action.payload.entries;
      state.relayListCreatedAt = action.payload.createdAt;
    },
    relayListAnswered(state, { payload: url }: PayloadAction<string>) {
      if (!state.relayListAnsweredBy.includes(url)) state.relayListAnsweredBy.push(url);
    },
    setDMRelayList(
      state,
      action: PayloadAction<{ relays: string[]; createdAt: number }>,
    ) {
      if (action.payload.createdAt < state.dmRelayListCreatedAt) return;
      state.dmRelayList = action.payload.relays;
      state.dmRelayListCreatedAt = action.payload.createdAt;
    },
    setFollowList(
      state,
      action: PayloadAction<{ follows: string[]; createdAt: number }>,
    ) {
      if (action.payload.createdAt < state.followListCreatedAt) return;
      state.followList = action.payload.follows;
      state.followListCreatedAt = action.payload.createdAt;
    },
    setMuteList(
      state,
      action: PayloadAction<{ mutes: MuteEntry[]; createdAt: number }>,
    ) {
      if (action.payload.createdAt < state.muteListCreatedAt) return;
      state.muteList = state.pendingMutes.reduce(applyMute, action.payload.mutes);
      state.muteListCreatedAt = action.payload.createdAt;
    },
    /** Show a mute or unmute while it is being saved (features/mutes/setMuted). */
    startMuteOp(state, action: PayloadAction<MuteOp>) {
      state.pendingMutes.push(action.payload);
      state.muteList = applyMute(state.muteList, action.payload);
    },
    /** It was saved, or not: then it is undone. */
    endMuteOp(state, action: PayloadAction<MuteOp & { saved: boolean }>) {
      const { entry, on, saved } = action.payload;
      const i = state.pendingMutes.findIndex((op) => op.on === on && sameMute(op.entry, entry));
      if (i < 0) return;
      state.pendingMutes.splice(i, 1);
      if (!saved) {
        state.muteList = state.pendingMutes.reduce(applyMute, applyMute(state.muteList, { entry, on: !on }));
      }
    },
    setPinnedNotes(
      state,
      action: PayloadAction<{ noteIds: string[]; createdAt: number }>,
    ) {
      if (action.payload.createdAt < state.pinnedNotesCreatedAt) return;
      state.pinnedNoteIds = action.payload.noteIds;
      state.pinnedNotesCreatedAt = action.payload.createdAt;
    },
    /** Optimistic pin/unpin (and its rollback): changes the ids only. The
     *  list's created_at stays that of the last real copy, so a real list
     *  arriving afterwards is never ignored as "older". */
    applyPinnedNoteOp(
      state,
      /** `at`: where a pin goes back (a rolled-back unpin keeps its place);
       *  default is the end — the newest pin. */
      action: PayloadAction<{ id: string; pin: boolean; at?: number }>,
    ) {
      const { id, pin, at } = action.payload;
      const has = state.pinnedNoteIds.includes(id);
      if (pin && !has) {
        if (at !== undefined && at >= 0 && at < state.pinnedNoteIds.length) {
          state.pinnedNoteIds.splice(at, 0, id);
        } else {
          state.pinnedNoteIds.push(id);
        }
      } else if (!pin && has) {
        state.pinnedNoteIds = state.pinnedNoteIds.filter((x) => x !== id);
      }
    },
    setKnownFollowers(state, action: PayloadAction<string[]>) {
      state.knownFollowers = action.payload;
    },
    addKnownFollower(state, action: PayloadAction<string>) {
      if (!state.knownFollowers.includes(action.payload)) {
        state.knownFollowers.push(action.payload);
      }
    },
    setAccounts(state, action: PayloadAction<AccountEntry[]>) {
      state.accounts = action.payload;
    },
    setSwitchingAccount(state, action: PayloadAction<boolean>) {
      state.switchingAccount = action.payload;
    },
  },
});

export const {
  login,
  logout,
  setProfile,
  markProfileChecked,
  setRelayList,
  relayListAnswered,
  setDMRelayList,
  setFollowList,
  setMuteList,
  startMuteOp,
  endMuteOp,
  setPinnedNotes,
  applyPinnedNoteOp,
  setKnownFollowers,
  addKnownFollower,
  setAccounts,
  setSwitchingAccount,
} = identitySlice.actions;
