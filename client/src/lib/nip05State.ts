/**
 * Whether the NIP-05 addresses on screen are really their people's.
 *
 * The server asks the domains. The app never does: every domain would learn
 * who looks at which profile, and from where. What the server says is kept
 * here, by person and address, and not on the profile. Without the server
 * every address stays unconfirmed.
 */
import { useEffect, useSyncExternalStore } from "react";
import { LRUCache } from "lru-cache";
import { getNip05States, requestNip05Checks } from "./api/nip05";
import type { Nip05State } from "./api/profiles";
import { nip05Text, type Nip05Text } from "./nip05Utils";

/** Long enough for the rows of one screen to share a request. */
const GATHER_MS = 50;
const MAX_PER_REQUEST = 50;
const TIMEOUT_MS = 5_000;

const ANSWER_LASTS_MS = 10 * 60_000;
/** An address nobody has checked yet is checked now, so there may be an answer
 *  soon. Also the wait after a request that failed. */
const ASK_AGAIN_MS = 60_000;

interface Claim {
  pubkey: string;
  nip05: string;
}

const answers = new LRUCache<string, { state: Nip05State; until: number }>({ max: 2_000 });
/** Waiting for a request, or for its answer. */
const asked = new Set<string>();
let waiting: Claim[] = [];
const listeners = new Set<() => void>();

const keyOf = ({ pubkey, nip05 }: Claim) => `${pubkey} ${nip05}`;
const stateOf = (key: string): Nip05State => answers.get(key)?.state ?? "unknown";

/** Keep what the server said about these addresses. */
export function noteNip05States(claims: (Claim & { state: Nip05State })[]): void {
  for (const claim of claims) {
    const { state } = claim;
    keep(keyOf(claim), state, state === "unknown" ? ASK_AGAIN_MS : ANSWER_LASTS_MS);
  }
  for (const listener of listeners) listener();
}

function keep(key: string, state: Nip05State, forMs: number): void {
  answers.set(key, { state, until: Date.now() + forMs });
}

function ask(claim: Claim): void {
  const key = keyOf(claim);
  const answer = answers.get(key);
  if (asked.has(key) || (answer && answer.until > Date.now())) return;
  asked.add(key);
  waiting.push(claim);
  if (waiting.length === 1) setTimeout(send, GATHER_MS);
}

function send(): void {
  const claims = waiting;
  waiting = [];
  for (let i = 0; i < claims.length; i += MAX_PER_REQUEST) void request(claims.slice(i, i + MAX_PER_REQUEST));
}

async function request(claims: Claim[]): Promise<void> {
  try {
    const { data } = await getNip05States(claims.map((c) => c.pubkey), AbortSignal.timeout(TIMEOUT_MS));
    const rowOf = new Map(data.map((row) => [row.pubkey, row]));
    const due: string[] = [];
    noteNip05States(
      claims.map((claim) => {
        const row = rowOf.get(claim.pubkey);
        // An answer about another address says nothing about this one.
        const answer = row?.nip05 === claim.nip05 ? row : undefined;
        if (answer?.nip05Due) due.push(claim.pubkey);
        return { ...claim, state: answer?.nip05State ?? "unknown" };
      }),
    );
    if (due.length > 0) requestNip05Checks(due).catch(() => {});
  } catch {
    // What was known stays known.
    for (const key of claims.map(keyOf)) keep(key, stateOf(key), ASK_AGAIN_MS);
  }
  for (const claim of claims) asked.delete(keyOf(claim));
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

type Nip05Shown = Nip05Text & { confirmed: boolean };

const shownAs = (text: Nip05Text | null, state: Nip05State): Nip05Shown | null =>
  text && state !== "mismatch" ? { ...text, confirmed: state === "confirmed" } : null;

/** The same as `useNip05Handle` by what is known now, asking nobody. */
export function knownNip05Handle(pubkey: string, nip05: string | null | undefined): Nip05Shown | null {
  return nip05 ? shownAs(nip05Text(nip05), stateOf(keyOf({ pubkey, nip05 }))) : null;
}

/**
 * The address of a profile as it may be shown, or null: there is none, it is
 * not an address, or its domain says it belongs to somebody else.
 */
export function useNip05Handle(pubkey: string, nip05: string | null | undefined): Nip05Shown | null {
  const text = nip05 ? nip05Text(nip05) : null;
  const claim = text && nip05 ? { pubkey, nip05 } : null;
  const key = claim && keyOf(claim);
  useEffect(() => {
    if (claim) ask(claim);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` is the claim
  }, [key]);
  const state = useSyncExternalStore(subscribe, () => (key ? stateOf(key) : "unknown"));
  return shownAs(text, state);
}

/** Test seam. */
export function resetNip05States(): void {
  answers.clear();
  asked.clear();
  waiting = [];
}
