/**
 * What The Wired asks a NIP-46 bunker for when it connects, and what it leaves
 * for the bunker to ask the user about each time.
 *
 * Kept apart from nip46Signer.ts so the publish path can tell the two kinds of
 * request apart without loading `nostr-tools/nip46`.
 */

/**
 * Kinds requested up front in `connect` (as `sign_event:<kind>`). A bunker that
 * honors requested permissions grants them once and signs them without asking
 * again. They are what the app signs in the background or on every tap: relay
 * auth (22242), HTTP API auth (27235), Blossom uploads (24242), notes, replies,
 * reactions and reposts, chat, DM seals (13), zap requests, polls, space
 * (NIP-29) and music events, app data (30078).
 *
 * Left out on purpose, so the bunker asks the user for each one (see
 * `NIP46_PER_REQUEST_KINDS`): anything that rewrites or erases the account.
 * There is no bare `sign_event`, which compliant bunkers read as "every kind".
 */
export const NIP46_PREAPPROVED_KINDS: readonly number[] = [
  1, 6, 7, 9, 13, 14, 15, 20, 21, 22, 1018, 1063, 1068, 1111, 1222, 1311, 4290, 4291,
  9000, 9001, 9002, 9005, 9007, 9009, 9021, 9022, 9734, 10001, 10003, 10030, 10063,
  22242, 24242, 27235, 30000, 30003, 30023, 30024, 30030, 30078, 30119, 30311,
  30313, 31683, 31685, 31686, 33123, 34235, 34236,
];

/**
 * Kinds that joined the request later: user statuses (30315). A bunker that was
 * connected before that does not have them and may ask the user each time, so
 * the app treats them as if it did (`nip46NeedsApproval`).
 */
export const NIP46_ADDED_KINDS: readonly number[] = [30315];

/**
 * Kinds the bunker should confirm with the user every time: profile (0),
 * follow list (3), deletions (5), mute list (10000), relay list (10002) and DM
 * relay list (10050). One of these signed behind the user's back can rewrite
 * who they are, who they follow and where they can be reached, or erase notes.
 */
export const NIP46_PER_REQUEST_KINDS: readonly number[] = [0, 3, 5, 10000, 10002, 10050];

/**
 * The `perms` argument of the NIP-46 `connect` request. NIP-44 encrypt/decrypt
 * are needed for DMs, friend requests, encrypted settings and private music.
 * NIP-04 isn't requested: nothing goes through the bunker with it (NWC wallets
 * use their own key).
 */
export const NIP46_PERMS = [
  ...[...NIP46_PREAPPROVED_KINDS, ...NIP46_ADDED_KINDS].map((k) => `sign_event:${k}`),
  "nip44_encrypt",
  "nip44_decrypt",
].join(",");

const PREAPPROVED = new Set(NIP46_PREAPPROVED_KINDS);

/** Whether a bunker may stop and ask the user before signing this kind. */
export function nip46NeedsApproval(kind: number): boolean {
  return !PREAPPROVED.has(kind);
}

/** Budget for a NIP-46 request the bunker answers on its own. */
export const NIP46_REQUEST_TIMEOUT_MS = 90_000;

/**
 * Budget for a request that waits on the user at the bunker: an approval on a
 * phone or in another app, or an auth_url page to open and confirm.
 */
export const NIP46_APPROVAL_TIMEOUT_MS = 180_000;

const KIND_LABELS: Record<number, string> = {
  0: "a profile update",
  3: "a change to who you follow",
  5: "a deletion",
  1984: "a report",
  10000: "a change to your mute list",
  10002: "a change to your relay list",
  10050: "a change to your DM relays",
  30315: "a change to your status",
};

/** What a request for this kind does, for the "approve in your signer" hint. */
export function nip46ApprovalLabel(kind: number): string {
  return KIND_LABELS[kind] ?? `a kind ${kind} event`;
}
