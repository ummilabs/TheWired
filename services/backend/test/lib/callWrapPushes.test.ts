import { describe, it, expect } from "vitest";
import { DM_KINDS, type DMControlType } from "@ishtarservices/shared-types";
// The sender's own code: what the apps call to build each wrap. Imported
// from source so this file fails the day the two halves of the contract
// (who marks a wrap quiet, who reads the mark) stop agreeing.
import { buildRumor, createGiftWrappedDM } from "../../../../packages/core/src/crypto/giftWrap";
import { makeTestIdentity } from "../../../../packages/core/src/crypto/__tests__/testSigner";
import {
  controlRumorTags,
  defaultExpirationFor,
  mediaKeyRumorTags,
  receiptRumorTags,
  typingRumorTags,
} from "../../../../packages/core/src/nostr/dmWire";
import type { IngestContext, NostrEvent } from "../../src/workers/ingestHandlers.js";
import { planNotifications, type PlanDeps } from "../../src/lib/notifications/planNotifications.js";

// Which wraps reach a phone, from the app's wrap builder to the server's
// planner, with nothing in between replaced. During a call the two sides
// exchange a stream of wraps; of the call's own, only the ring and the
// missed call may push (DM_WIRE_CONTRACT §5, §8.1, 1.8.0).

const own: IngestContext = { relayUrl: "ws://own", isOwnRelay: true, allowedSpaceIds: null };
const NOW = Math.floor(Date.now() / 1000);
const TARGET = "a".repeat(64);

const deps: PlanDeps = {
  publicRelayUrl: "wss://relay.test",
  parentAuthorOf: () => undefined,
  notePreviewOf: () => undefined,
  displayName: () => "alice",
  spaceName: () => undefined,
  watchersOf: () => [],
  nowSec: NOW,
};

type ExpirationClass = Parameters<typeof defaultExpirationFor>[0];

const alice = makeTestIdentity();
const bob = makeTestIdentity();

/** A wrap from alice to bob, built the way the apps build it. */
async function wrapOf(spec: { kind?: number; tags: string[][]; content?: string; lifetime: ExpirationClass }): Promise<NostrEvent> {
  const content = spec.content ?? "";
  const rumor = await buildRumor(alice.pubkey, bob.pubkey, content, spec.tags, { kind: spec.kind, createdAt: NOW });
  const expiration = defaultExpirationFor(spec.lifetime, NOW);
  const { wrap } = await createGiftWrappedDM(
    { myPubkey: alice.pubkey, signer: alice.signer },
    content,
    bob.pubkey,
    undefined,
    rumor,
    expiration !== undefined ? { expiration } : undefined,
  );
  return wrap as unknown as NostrEvent;
}

const control = (type: Exclude<DMControlType, "dm_reaction">, lifetime: ExpirationClass, content = "") =>
  wrapOf({ tags: controlRumorTags(type, { targetRumorId: TARGET }), content, lifetime });

const GENERIC = { type: "dm", title: "soot", body: "new message" };

describe("a call, wrap by wrap: what the server pushes", () => {
  const pushed: Array<[string, () => Promise<NostrEvent>]> = [
    ["the ring (call_invite)", () => control("call_invite", "call", JSON.stringify({ roomSecretKey: "00".repeat(32), callType: "video" }))],
    ["a missed call (call_missed)", () => control("call_missed", "call_missed", JSON.stringify({ callType: "video" }))],
  ];

  const silent: Array<[string, () => Promise<NostrEvent>]> = [
    ["a decline (call_decline)", () => control("call_decline", "call_control", JSON.stringify({ reason: "declined" }))],
    ["a media key (kind 20016)", () => wrapOf({ kind: DM_KINDS.MEDIA_KEY, tags: mediaKeyRumorTags(), content: "{}", lifetime: "media_key" })],
    ["a delivered receipt (kind 20015)", () => wrapOf({ kind: DM_KINDS.RECEIPT, tags: receiptRumorTags("delivered", [TARGET]), lifetime: "receipt" })],
    ["a read receipt (kind 20015)", () => wrapOf({ kind: DM_KINDS.RECEIPT, tags: receiptRumorTags("read", [TARGET]), lifetime: "receipt" })],
    ["typing (kind 20014)", () => wrapOf({ kind: DM_KINDS.TYPING, tags: typingRumorTags(), lifetime: "typing" })],
    ["an edit (dm_edit)", () => control("dm_edit", "message", "fixed")],
    ["a delete (dm_delete)", () => control("dm_delete", "message")],
    ["an un-react (dm_reaction_remove)", () => control("dm_reaction_remove", "message")],
    ["a friend-request accept", () => control("friend_request_accept", "message")],
    ["a friend removal", () => control("friend_request_remove", "message")],
  ];

  it.each(pushed)("%s pushes, as the content-free text the phone redraws", async (_name, make) => {
    const wrap = await make();
    const plan = planNotifications(wrap, own, deps);
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ recipient: bob.pubkey, ...GENERIC });
    // The server never learns it is a call: nothing of the rumor is in the push.
    expect(JSON.stringify(plan[0])).not.toMatch(/call|roomSecretKey/);
  });

  it.each(silent)("%s never pushes", async (_name, make) => {
    expect(planNotifications(await make(), own, deps)).toEqual([]);
  });

  it("a message sent during the call still pushes — a call silences only its own noise", async () => {
    const text = await wrapOf({ tags: [], content: "are you there?", lifetime: "message" });
    expect(planNotifications(text, own, deps)).toMatchObject([GENERIC]);
    const request = await control("friend_request", "message", "hi, it's alice");
    expect(planNotifications(request, own, deps)).toMatchObject([GENERIC]);
  });

  it("the missed call outlives a phone that is switched off; the ring does not", async () => {
    const [missed] = planNotifications(await pushed[1][1](), own, deps);
    const [ring] = planNotifications(await pushed[0][1](), own, deps);
    // `expiresAt` is what the dispatcher hands the push service as a lifetime.
    expect((missed.data as { expiresAt: number }).expiresAt).toBe((NOW + 7 * 86_400) * 1000);
    expect((ring.data as { expiresAt: number }).expiresAt).toBe((NOW + 120) * 1000);
  });
});
