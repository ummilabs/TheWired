import { describe, it, expect } from "vitest";
import {
  roomKeyFromParticipants,
  buildGroupRumor,
  createGroupMessageWraps,
  newRoomId,
  participantsOf,
  isGroupDM,
  roomIdOf,
  subjectOf,
} from "../nip17Room";
import { schnorr } from "@noble/curves/secp256k1";
import { isQuietWrap, unwrapGiftWrap } from "../giftWrap";
import { controlRumorTags, receiptRumorTags } from "../../nostr/dmWire";
import { DM_KINDS } from "@ishtarservices/shared-types";
import { makeTestIdentity } from "./testSigner";

describe("roomKeyFromParticipants", () => {
  it("is order-independent and de-duplicated", () => {
    expect(roomKeyFromParticipants(["c", "a", "b", "a"])).toBe("a,b,c");
    expect(roomKeyFromParticipants(["a", "b", "c"])).toBe(
      roomKeyFromParticipants(["c", "b", "a"]),
    );
  });
});

describe("newRoomId", () => {
  it("is 64 hex characters that are nobody's key", () => {
    const ids = Array.from({ length: 40 }, newRoomId);
    expect(new Set(ids).size).toBe(40);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{64}$/);
      expect(() => schnorr.utils.lift_x(BigInt(`0x${id}`))).toThrow();
    }
  });
});

describe("buildGroupRumor", () => {
  it("p-tags every participant except the sender, with subject + room id", async () => {
    const rumor = await buildGroupRumor("self", ["self", "a", "b", "c"], "hi all", {
      subject: "Project X",
      roomId: "room-42",
    });
    expect(rumor.kind).toBe(14);
    expect(rumor.pubkey).toBe("self");
    expect(rumor.content).toBe("hi all");

    const pTags = rumor.tags.filter((t) => t[0] === "p").map((t) => t[1]).sort();
    expect(pTags).toEqual(["a", "b", "c"]);
    expect(rumor.tags).toContainEqual(["g", "room-42"]);
    expect(rumor.tags).toContainEqual(["subject", "Project X"]);
    expect(rumor.id).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects a rumor with no other participants", async () => {
    await expect(buildGroupRumor("self", ["self"], "x")).rejects.toThrow();
  });
});

describe("createGroupMessageWraps", () => {
  it("wraps once per recipient plus a self-wrap, all sharing one rumor id", async () => {
    const alice = makeTestIdentity();
    const bob = makeTestIdentity();
    const carol = makeTestIdentity();

    const result = await createGroupMessageWraps(
      { myPubkey: alice.pubkey, signer: alice.signer },
      "hi room",
      [alice.pubkey, bob.pubkey, carol.pubkey],
      { subject: "Trio" },
    );

    expect(result.wraps).toHaveLength(3);
    expect(result.wraps.map((w) => w.to).sort()).toEqual(
      [alice.pubkey, bob.pubkey, carol.pubkey].sort(),
    );
    expect(result.roomId).toBe(
      roomKeyFromParticipants([alice.pubkey, bob.pubkey, carol.pubkey]),
    );

    // Each participant can unwrap their own wrap to the SAME rumor.
    const bobWrap = result.wraps.find((w) => w.to === bob.pubkey)!;
    const dm = await unwrapGiftWrap(bob.signer, bobWrap.wrap);
    expect(dm.sender).toBe(alice.pubkey);
    expect(dm.content).toBe("hi room");
    expect(dm.rumorId).toBe(result.rumorId);
    expect(subjectOf(dm)).toBe("Trio");
    expect(isGroupDM(dm)).toBe(true);
    // The sender keeps its own copy under the time everyone else reads.
    expect(result.createdAt).toBe(dm.createdAt);
  });

  it("takes the rumor's time from the caller, like a 1:1 rumor", async () => {
    const [alice, bob, carol] = [makeTestIdentity(), makeTestIdentity(), makeTestIdentity()];
    const result = await createGroupMessageWraps(
      { myPubkey: alice.pubkey, signer: alice.signer },
      "fixed",
      [alice.pubkey, bob.pubkey, carol.pubkey],
      { createdAt: 1_700_000_000 },
    );
    const dm = await unwrapGiftWrap(bob.signer, result.wraps.find((w) => w.to === bob.pubkey)!.wrap);
    expect(dm.createdAt).toBe(1_700_000_000);
    expect(result.createdAt).toBe(1_700_000_000);
  });
});

describe("a room with a name nobody can hold a key for", () => {
  /** 64 hex characters, but no point on the curve has this x (BIP-340's test vectors). */
  const NO_KEY = "eefdea4cdb677750a420fee807eacf21eb9898ae79b9768766e4faa04a2d4a34";

  it("reaches everybody else, and still names it", async () => {
    const [alice, bob, carol] = [makeTestIdentity(), makeTestIdentity(), makeTestIdentity()];
    const { wraps } = await createGroupMessageWraps(
      { myPubkey: alice.pubkey, signer: alice.signer },
      "hi",
      [bob.pubkey, NO_KEY, "not even hex", carol.pubkey],
    );
    expect(wraps.map((w) => w.to)).toEqual([bob.pubkey, carol.pubkey, alice.pubkey]);
    // The list of people says which conversation this is: it stays whole.
    const dm = await unwrapGiftWrap(carol.signer, wraps[1].wrap);
    expect(participantsOf(dm)).toEqual([alice.pubkey, bob.pubkey, NO_KEY, "not even hex", carol.pubkey]);
  });

  it("a signer that fails is an error, not somebody to leave out", async () => {
    const [alice, bob, carol] = [makeTestIdentity(), makeTestIdentity(), makeTestIdentity()];
    const signer = {
      ...alice.signer,
      nip44Encrypt: async (peer: string, text: string) => {
        if (peer === carol.pubkey) throw new Error("signer timed out");
        return alice.signer.nip44Encrypt(peer, text);
      },
    };
    await expect(
      createGroupMessageWraps({ myPubkey: alice.pubkey, signer }, "hi", [bob.pubkey, carol.pubkey]),
    ).rejects.toThrow("signer timed out");
  });
});

describe("participantsOf / isGroupDM", () => {
  const view = (sender: string, ps: string[]) => ({
    sender,
    tags: ps.map((p) => ["p", p]),
  });

  it("unions sender with p-tags, deduped", () => {
    expect(participantsOf(view("self", ["a", "b", "self"])).sort()).toEqual([
      "a",
      "b",
      "self",
    ]);
  });

  it("treats 3+ participants as a group, 2 as a 1:1", () => {
    expect(isGroupDM(view("self", ["a", "b"]))).toBe(true); // self,a,b
    expect(isGroupDM(view("self", ["a"]))).toBe(false); // self,a
  });
});

describe("roomIdOf / subjectOf", () => {
  it("prefers an explicit g tag, else derives from participants", () => {
    expect(
      roomIdOf({ sender: "self", tags: [["p", "a"], ["p", "b"], ["g", "room-42"]] }),
    ).toBe("room-42");
    expect(roomIdOf({ sender: "self", tags: [["p", "a"], ["p", "b"]] })).toBe(
      roomKeyFromParticipants(["self", "a", "b"]),
    );
  });

  it("reads the subject tag", () => {
    expect(subjectOf({ sender: "s", tags: [["subject", "Hi"]] })).toBe("Hi");
    expect(subjectOf({ sender: "s", tags: [] })).toBeUndefined();
  });
});

describe("quiet marker in rooms (contract 1.7.0)", () => {
  const TARGET = "b".repeat(64);

  it("an edit marks every recipient wrap and leaves the self-wrap bare", async () => {
    const alice = makeTestIdentity();
    const bob = makeTestIdentity();
    const carol = makeTestIdentity();
    const { wraps } = await createGroupMessageWraps(
      { myPubkey: alice.pubkey, signer: alice.signer },
      "fixed",
      [alice.pubkey, bob.pubkey, carol.pubkey],
      { roomId: "room-1", extraTags: controlRumorTags("dm_edit", { targetRumorId: TARGET }) },
    );
    expect(wraps.map((w) => [w.to, isQuietWrap(w.wrap)])).toEqual([
      [bob.pubkey, true],
      [carol.pubkey, true],
      [alice.pubkey, false],
    ]);
    // Receivers read the same rumor either way.
    const dm = await unwrapGiftWrap(bob.signer, wraps[0].wrap);
    expect(dm.content).toBe("fixed");
  });

  it("a room receipt keeps its expiration beside the mark; a room message has neither", async () => {
    const alice = makeTestIdentity();
    const bob = makeTestIdentity();
    const carol = makeTestIdentity();
    const ctx = { myPubkey: alice.pubkey, signer: alice.signer };
    const members = [alice.pubkey, bob.pubkey, carol.pubkey];
    const expiration = Math.floor(Date.now() / 1000) + 7 * 86400;

    const receipt = await createGroupMessageWraps(ctx, "", members, {
      kind: DM_KINDS.RECEIPT,
      extraTags: receiptRumorTags("read", [TARGET]),
      expiration,
      noSelfWrap: true,
    });
    expect(receipt.wraps).toHaveLength(2);
    for (const { to, wrap } of receipt.wraps) {
      expect(wrap.tags).toEqual([["p", to], ["expiration", String(expiration)], ["quiet"]]);
    }

    const message = await createGroupMessageWraps(ctx, "hi all", members);
    expect(message.wraps.some((w) => isQuietWrap(w.wrap))).toBe(false);
    // The explicit option reaches room wraps too (a client-level kind).
    const forced = await createGroupMessageWraps(ctx, "hi all", members, { quiet: true });
    expect(forced.wraps.map((w) => isQuietWrap(w.wrap))).toEqual([true, true, false]);
  });
});
