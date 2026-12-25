/**
 * A relay is asked which versions of a release it has, and the deletion that
 * its author signs names them. So the relay's word for it isn't enough.
 */
import { expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { MusicTrack } from "@/types/music";

const h = vi.hoisted(() => ({ held: [] as unknown[] }));
vi.mock("@/lib/nostr/relayFetch", () => ({
  fetchPages: async (_filter: unknown, _urls: string[], opts: { onPage: (events: unknown[]) => void }) => {
    opts.onPage(h.held);
    return true;
  },
}));

import { writeRelays } from "@/__tests__/fixtures/relays";
import { APP_RELAY } from "@/lib/nostr/constants";
import { relayManager } from "@/lib/nostr/relayManager";
import { store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { signDeletion } from "../releaseDeletion";

const PUBLIC = "wss://public.example";
vi.spyOn(relayManager, "getAllConnections").mockReturnValue(writeRelays({ [PUBLIC]: "connected" }));

const key = generateSecretKey();
const ME = getPublicKey(key);
store.dispatch(login({ pubkey: ME, signerType: "nip07" }));
const signer = {
  getPublicKey: async () => ME,
  signEvent: async (unsigned: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(unsigned, key),
};
const secret = {
  addressableId: `31683:${ME}:unreleased-title`,
  eventId: "1".repeat(64),
  pubkey: ME,
  visibility: "private",
} as MusicTrack;
const older = finalizeEvent({ kind: 31683, tags: [["d", "unreleased-title"]], content: "", created_at: 1 }, key);
const note = finalizeEvent({ kind: 1, tags: [], content: "A note.", created_at: 1 }, key);

/** The events and addresses that each relay is asked to delete. */
async function requests() {
  const deletions = await signDeletion([secret], [APP_RELAY], [], { signer: signer as never });
  return deletions.map(({ event, relays }) => [
    relays,
    event.tags.filter((t) => t[0] !== "k").map((t) => t[1]),
  ]);
}

it("a deletion names a version that the author signed", async () => {
  h.held = [older];
  expect(await requests()).toEqual([[[APP_RELAY, PUBLIC], [secret.eventId, older.id, secret.addressableId]]]);
});

it.each([
  ["another event of the author's under the release's address", { ...note, kind: older.kind, tags: older.tags }],
  ["a public version that the author never signed", { ...older, sig: "0".repeat(128) }],
  ["something that isn't an event", { id: older.id }],
])("but not %s", async (_, sent) => {
  h.held = [sent];
  expect(await requests()).toEqual([[[APP_RELAY], [secret.eventId, secret.addressableId]]]);
});
