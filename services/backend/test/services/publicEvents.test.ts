/**
 * The public-event gate (services/publicEvents.ts): what an anonymous reader
 * may see on a share page. Deny by default — a kind allowlist, no `h`, no
 * `visibility`, not expired, not deleted or removed, author not suspended or
 * shadowed, content not ciphertext — in the SQL and again in code.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { sql, type SQL } from "drizzle-orm";
import { finalizeEvent, generateSecretKey, getPublicKey, nip04, nip44 } from "nostr-tools";
import { db } from "../../src/db/connection.js";
import { accountDeletions } from "../../src/db/schema/reports.js";
import {
  RENDERABLE_KINDS,
  getPublicAddress,
  getPublicAddresses,
  getPublicEvent,
  getPublicProfiles,
  hasLocalTrace,
  hasLocalTraceOf,
  isAccountHidden,
  isCiphertextShaped,
  passesCodeGate,
  type PublicEvent,
} from "../../src/services/publicEvents.js";
import { publicEventsById } from "../../src/services/eventSearchIndex.js";
import { suspensionService } from "../../src/services/suspensionService.js";
import {
  deleteProfiles,
  deleteRelayEventsByPubkey,
  ensureRelayEventsTable,
  insertRelayEvent,
} from "../helpers/relayEvents.js";

const ALICE_SK = generateSecretKey();
const ALICE = getPublicKey(ALICE_SK);
const BOB_SK = generateSecretKey();
const BOB = getPublicKey(BOB_SK);
const now = () => Math.floor(Date.now() / 1000);

function mk(kind: number, tags: string[][] = [], content = "hello", sk = ALICE_SK, createdAt = now() - 60): PublicEvent {
  return finalizeEvent({ kind, tags, content, created_at: createdAt }, sk) as unknown as PublicEvent;
}

async function put(ev: PublicEvent): Promise<PublicEvent> {
  await insertRelayEvent(ev);
  return ev;
}

const BLOCKED_KINDS = [4, 13, 14, 15, 1059, 20017, 30078, 10000, 10001, 30000, 30003, 31234, 9734, 9735, 23194, 23195, 24133, 22242];

beforeAll(async () => {
  await ensureRelayEventsTable();
});

beforeEach(async () => {
  await db.execute(sql`DELETE FROM relay.suspended_pubkeys WHERE pubkey IN (${ALICE}, ${BOB})`);
  suspensionService.invalidate();
});

afterAll(async () => {
  await deleteRelayEventsByPubkey([ALICE, BOB]);
  await db.execute(sql`DELETE FROM relay.deleted_events WHERE pubkey IN (${ALICE}, ${BOB})`);
  await db.execute(sql`DELETE FROM relay.deleted_addresses WHERE pubkey IN (${ALICE}, ${BOB})`);
  await db.execute(sql`DELETE FROM relay.vanished WHERE pubkey IN (${ALICE}, ${BOB})`);
  await db.execute(sql`DELETE FROM relay.tombstones WHERE pubkey IN (${ALICE}, ${BOB})`);
  await db.execute(sql`DELETE FROM relay.suspended_pubkeys WHERE pubkey IN (${ALICE}, ${BOB})`);
  suspensionService.invalidate();
});

describe("isCiphertextShaped", () => {
  it("flags NIP-04 and NIP-44 payloads", async () => {
    const nip04Payload = await nip04.encrypt(ALICE_SK, BOB, "meet at 10");
    expect(nip04Payload).toContain("?iv=");
    expect(isCiphertextShaped(nip04Payload)).toBe(true);
    const key = nip44.v2.utils.getConversationKey(ALICE_SK, BOB);
    expect(isCiphertextShaped(nip44.v2.encrypt("meet at 10", key))).toBe(true);
    expect(isCiphertextShaped(`  ${nip44.v2.encrypt("x".repeat(500), key)}\n`)).toBe(true);
  });

  it("leaves prose, links, hex ids and short tokens alone", () => {
    for (const text of [
      "Ridge St basement tonight. Three sets, no cover.",
      "https://example.com/a/b?c=d",
      "a".repeat(64),
      "f".repeat(128),
      "QmFzZTY0IGlzIG5vdCBhbHdheXMgY2lwaGVydGV4dA==",
      "",
    ]) {
      expect(isCiphertextShaped(text), text).toBe(false);
    }
  });
});

describe("passesCodeGate", () => {
  it("allows every renderable kind with plain content", () => {
    for (const kind of RENDERABLE_KINDS) expect(passesCodeGate(mk(kind)), String(kind)).toBe(true);
  });

  it("denies every blocked kind", () => {
    for (const kind of BLOCKED_KINDS) expect(passesCodeGate(mk(kind)), String(kind)).toBe(false);
  });

  it("denies h, visibility (even empty), expiry and ciphertext", () => {
    expect(passesCodeGate(mk(1, [["h", "space"]]))).toBe(false);
    expect(passesCodeGate(mk(1, [["h"]]))).toBe(false);
    expect(passesCodeGate(mk(1, [["visibility", "private"]]))).toBe(false);
    expect(passesCodeGate(mk(1, [["visibility", ""]]))).toBe(false);
    expect(passesCodeGate(mk(1, [["expiration", String(now() - 1)]]))).toBe(false);
    expect(passesCodeGate(mk(1, [["expiration", "soon"]]))).toBe(false);
    expect(passesCodeGate(mk(1, [["expiration", String(now() + 3600)]]))).toBe(true);
    expect(passesCodeGate(mk(1, [], "abc?iv=def"))).toBe(false);
    // A created_at the pages can't print (Date#toISOString throws past ~8.6e12).
    expect(passesCodeGate({ ...mk(1), created_at: 9e12 })).toBe(false);
    expect(passesCodeGate({ ...mk(1), created_at: -1 })).toBe(false);
    expect(passesCodeGate({ ...mk(1), created_at: 1.5 })).toBe(false);
  });
});

describe("getPublicEvent", () => {
  it("returns a public note", async () => {
    const ev = await put(mk(1, [], "public words"));
    const got = await getPublicEvent(ev.id);
    expect(got?.id).toBe(ev.id);
    expect(got?.created_at).toBe(ev.created_at);
  });

  it("returns every renderable kind", async () => {
    for (const kind of RENDERABLE_KINDS) {
      const tags = kind >= 30000 ? [["d", `gate-${kind}`]] : [];
      const ev = await put(mk(kind, tags, kind === 0 ? '{"name":"alice"}' : "fine"));
      expect((await getPublicEvent(ev.id))?.id, String(kind)).toBe(ev.id);
    }
  });

  it("denies every blocked kind even with harmless content", async () => {
    for (const kind of BLOCKED_KINDS) {
      const tags = kind >= 30000 ? [["d", `blocked-${kind}`]] : [];
      const ev = await put(mk(kind, tags, "looks harmless"));
      expect(await getPublicEvent(ev.id), String(kind)).toBeNull();
    }
  });

  it("denies space content, private content and ciphertext in a kind 1", async () => {
    const spaced = await put(mk(1, [["h", "some-space"]]));
    const emptyH = await put(mk(1, [["h", ""]]));
    const priv = await put(mk(1, [["visibility", "private"]]));
    const cipher = await put(mk(1, [], nip44.v2.encrypt("secret", nip44.v2.utils.getConversationKey(ALICE_SK, BOB))));
    for (const ev of [spaced, emptyH, priv, cipher]) expect(await getPublicEvent(ev.id)).toBeNull();
  });

  it("denies expired content (column and tag)", async () => {
    const byTag = await put(mk(1, [["expiration", String(now() - 5)]]));
    const byColumn = await put(mk(1, [], "column expiry"));
    await db.execute(sql`UPDATE relay.events SET expires_at = ${now() - 5} WHERE id = ${byColumn.id}`);
    const later = await put(mk(1, [["expiration", String(now() + 3600)]], "still here"));
    expect(await getPublicEvent(byTag.id)).toBeNull();
    expect(await getPublicEvent(byColumn.id)).toBeNull();
    expect((await getPublicEvent(later.id))?.id).toBe(later.id);
  });

  it("denies a note its author deleted (kind 5 or the ledger); a stranger's kind 5 does nothing", async () => {
    const a = await put(mk(1, [], "delete me (kind 5)"));
    await put(mk(5, [["e", a.id]], ""));
    const b = await put(mk(1, [], "delete me (ledger)"));
    await db.execute(
      sql`INSERT INTO relay.deleted_events (event_id, pubkey, deleted_by) VALUES (${b.id}, ${ALICE}, ${ALICE})`,
    );
    const c = await put(mk(1, [], "a stranger can't delete this"));
    await put(mk(5, [["e", c.id]], "", BOB_SK));
    expect(await getPublicEvent(a.id)).toBeNull();
    expect(await getPublicEvent(b.id)).toBeNull();
    expect((await getPublicEvent(c.id))?.id).toBe(c.id);
  });

  it("denies a note an operator removed (tombstone) until it is restored", async () => {
    const ev = await put(mk(1, [], "removed"));
    await db.execute(
      sql`INSERT INTO relay.tombstones (event_id, pubkey, kind, removed_by) VALUES (${ev.id}, ${ALICE}, 1, 'op')`,
    );
    expect(await getPublicEvent(ev.id)).toBeNull();
    await db.execute(sql`UPDATE relay.tombstones SET restored_at = NOW(), restored_by = 'op' WHERE event_id = ${ev.id}`);
    expect((await getPublicEvent(ev.id))?.id).toBe(ev.id);
  });

  it("denies a suspended or shadowed author's notes", async () => {
    const ev = await put(mk(1, [], "by alice"));
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${ALICE}, 'op')`);
    suspensionService.invalidate();
    expect(await getPublicEvent(ev.id)).toBeNull();
    await db.execute(sql`UPDATE relay.suspended_pubkeys SET mode = 'shadowed' WHERE pubkey = ${ALICE}`);
    suspensionService.invalidate();
    expect(await getPublicEvent(ev.id)).toBeNull();
    await db.execute(sql`UPDATE relay.suspended_pubkeys SET lifted_at = NOW() WHERE pubkey = ${ALICE}`);
    suspensionService.invalidate();
    expect((await getPublicEvent(ev.id))?.id).toBe(ev.id);
  });

  it("returns null for malformed and missing ids", async () => {
    expect(await getPublicEvent("nope")).toBeNull();
    expect(await getPublicEvent("0".repeat(64))).toBeNull();
  });
});

describe("getPublicAddress", () => {
  it("returns the newest public version", async () => {
    await put(mk(30023, [["d", "addr-pub"], ["title", "v1"]], "one", ALICE_SK, now() - 100));
    const v2 = await put(mk(30023, [["d", "addr-pub"], ["title", "v2"]], "two", ALICE_SK, now() - 50));
    expect((await getPublicAddress(30023, ALICE, "addr-pub"))?.id).toBe(v2.id);
  });

  it("never falls back to an older public version when the newest is private", async () => {
    await put(mk(30023, [["d", "addr-priv"]], "public once", ALICE_SK, now() - 100));
    await put(mk(30023, [["d", "addr-priv"], ["visibility", "private"]], "now private", ALICE_SK, now() - 50));
    expect(await getPublicAddress(30023, ALICE, "addr-priv")).toBeNull();
  });

  it("honours address deletions", async () => {
    await put(mk(31683, [["d", "addr-del"], ["title", "gone"]], "", ALICE_SK, now() - 100));
    await db.execute(
      sql`INSERT INTO relay.deleted_addresses (kind, pubkey, d_tag, deleted_upto, deleted_by)
          VALUES (31683, ${ALICE}, 'addr-del', ${now()}, ${ALICE})`,
    );
    expect(await getPublicAddress(31683, ALICE, "addr-del")).toBeNull();
  });

  it("batches tracks in the order asked, leaving out denied ones", async () => {
    await put(mk(31683, [["d", "trk-a"], ["title", "A"]], ""));
    await put(mk(31683, [["d", "trk-b"], ["title", "B"], ["h", "space"]], ""));
    await put(mk(31683, [["d", "trk-c"], ["title", "C"]], ""));
    const rows = await getPublicAddresses([
      { kind: 31683, pubkey: ALICE, d: "trk-c" },
      { kind: 31683, pubkey: ALICE, d: "trk-b" },
      { kind: 31683, pubkey: ALICE, d: "trk-a" },
      { kind: 31683, pubkey: ALICE, d: "trk-missing" },
    ]);
    expect(rows.map((r) => r.tags.find((t) => t[0] === "title")?.[1])).toEqual(["C", "A"]);
  });
});

describe("getPublicProfiles", () => {
  const names = async (pubkeys: string[], limit?: number) => (await getPublicProfiles(pubkeys, limit)).map((p) => p.name);
  beforeEach(() => deleteProfiles([ALICE, BOB]));

  it("reads the newest version of each profile, and nothing when that one can't be shown", async () => {
    const at = now() - 1000;
    await put(mk(0, [], JSON.stringify({ name: "alice", about: "first" }), ALICE_SK, at));
    await put(mk(0, [], JSON.stringify({ name: "bob" }), BOB_SK, at));
    expect((await names([ALICE, BOB])).sort()).toEqual(["alice", "bob"]);

    await put(mk(0, [], JSON.stringify({ name: "alice again" }), ALICE_SK, at + 1));
    expect(await getPublicProfiles([ALICE])).toEqual([expect.objectContaining({ pubkey: ALICE, name: "alice again", about: null })]);

    await put(mk(0, [["visibility", "private"]], JSON.stringify({ name: "alice in private" }), ALICE_SK, at + 2));
    expect(await names([ALICE, BOB])).toEqual(["bob"]);
    await put(mk(0, [], "", ALICE_SK, at + 3));
    expect(await names([ALICE, BOB])).toEqual(["bob"]);
  });

  it("leaves out a deleted one, and a suspended account's until that is lifted", async () => {
    const profile = await put(mk(0, [], JSON.stringify({ name: "alice" }), ALICE_SK, now() - 900));
    expect(await names([ALICE])).toEqual(["alice"]);
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${ALICE}, 'op')`);
    expect(await names([ALICE])).toEqual([]);
    await db.execute(sql`UPDATE relay.suspended_pubkeys SET lifted_at = NOW() WHERE pubkey = ${ALICE}`);
    expect(await names([ALICE])).toEqual(["alice"]);
    await put(mk(5, [["e", profile.id]], ""));
    expect(await names([ALICE])).toEqual([]);
  });

  it("looks up no more than its limit, the first ones asked for", async () => {
    await put(mk(0, [], JSON.stringify({ name: "alice" }), ALICE_SK, now() - 800));
    await put(mk(0, [], JSON.stringify({ name: "bob" }), BOB_SK, now() - 800));
    expect(await names([BOB, ALICE], 1)).toEqual(["bob"]);
    expect(await names(["not a key", BOB], 1)).toEqual(["bob"]);
    expect(await names([])).toEqual([]);
  });
});

describe("isAccountHidden", () => {
  it("is true while an account is suspended or shadowed", async () => {
    expect(await isAccountHidden(ALICE)).toBe(false);
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${ALICE}, 'op')`);
    expect(await isAccountHidden(ALICE)).toBe(true);
    await db.execute(sql`UPDATE relay.suspended_pubkeys SET mode = 'shadowed' WHERE pubkey = ${ALICE}`);
    expect(await isAccountHidden(ALICE)).toBe(true);
    expect(await isAccountHidden(BOB)).toBe(false);
    await db.execute(sql`UPDATE relay.suspended_pubkeys SET lifted_at = NOW() WHERE pubkey = ${ALICE}`);
    expect(await isAccountHidden(ALICE)).toBe(false);
  });
});

describe("hasLocalTrace", () => {
  it("is true for a stored or a removed id, false otherwise", async () => {
    const stored = await put(mk(1, [["h", "x"]], "private but here"));
    expect(await hasLocalTrace(stored.id)).toBe(true);
    expect(await hasLocalTrace("e".repeat(64))).toBe(false);
  });

  it("counts a deletion only when it is the author's own", async () => {
    const deletedId = "d".repeat(64);
    await db.execute(
      sql`INSERT INTO relay.deleted_events (event_id, pubkey, deleted_by) VALUES (${deletedId}, ${ALICE}, ${ALICE}) ON CONFLICT DO NOTHING`,
    );
    // Before the author is known, the ledger isn't consulted.
    expect(await hasLocalTrace(deletedId)).toBe(false);
    expect(await hasLocalTrace(deletedId, ALICE)).toBe(true);
    // A stranger's kind 5 naming someone else's id hides nothing.
    expect(await hasLocalTrace(deletedId, BOB)).toBe(false);
  });

  it("counts the author's stored kind 5", async () => {
    const target = "c".repeat(64);
    await put(mk(5, [["e", target]], "", BOB_SK));
    expect(await hasLocalTrace(target, BOB)).toBe(true);
    expect(await hasLocalTrace(target, ALICE)).toBe(false);
  });
});

describe("hasLocalTraceOf (a copy found elsewhere)", () => {
  it("is false for a version nothing here touches", async () => {
    expect(await hasLocalTraceOf(mk(30023, [["d", "trace-none"]], "Body."))).toBe(false);
    expect(await hasLocalTraceOf(mk(1, [], "a note"))).toBe(false);
  });

  it("counts an address deletion made at or after the version, not before", async () => {
    const version = mk(30023, [["d", "trace-addr-del"]], "Body.", ALICE_SK, now() - 600);
    await db.execute(
      sql`INSERT INTO relay.deleted_addresses (kind, pubkey, d_tag, deleted_upto, deleted_by)
          VALUES (30023, ${ALICE}, 'trace-addr-del', ${version.created_at - 1}, ${ALICE})`,
    );
    expect(await hasLocalTraceOf(version)).toBe(false);
    await db.execute(
      sql`UPDATE relay.deleted_addresses SET deleted_upto = ${version.created_at}
          WHERE kind = 30023 AND pubkey = ${ALICE} AND d_tag = 'trace-addr-del'`,
    );
    expect(await hasLocalTraceOf(version)).toBe(true);
  });

  it("counts the author's stored kind 5 naming the address, not a stranger's", async () => {
    const version = mk(30023, [["d", "trace-a-kind5"]], "Body.", ALICE_SK, now() - 600);
    await put(mk(5, [["a", `30023:${ALICE}:trace-a-kind5`]], "", BOB_SK, now()));
    expect(await hasLocalTraceOf(version)).toBe(false);
    await put(mk(5, [["a", `30023:${ALICE}:trace-a-kind5`]], "", ALICE_SK, now()));
    expect(await hasLocalTraceOf(version)).toBe(true);
  });

  it("counts an operator removal of any version of the address until it is restored", async () => {
    const removed = mk(31683, [["d", "trace-removed"], ["title", "Gone"]], "", ALICE_SK, now() - 900);
    const elsewhere = mk(31683, [["d", "trace-removed"], ["title", "Gone, newer copy"]], "", ALICE_SK, now() - 300);
    await db.execute(
      sql`INSERT INTO relay.tombstones (event_id, pubkey, kind, event, removed_by)
          VALUES (${removed.id}, ${ALICE}, 31683, ${JSON.stringify(removed)}::jsonb, 'op')`,
    );
    expect(await hasLocalTraceOf(elsewhere)).toBe(true);
    await db.execute(sql`UPDATE relay.tombstones SET restored_at = NOW(), restored_by = 'op' WHERE event_id = ${removed.id}`);
    expect(await hasLocalTraceOf(elsewhere)).toBe(false);
  });

  it("counts the author's deletion of the version's id", async () => {
    const version = mk(30023, [["d", "trace-by-id"]], "Body.");
    await put(mk(5, [["e", version.id]], "", ALICE_SK, now()));
    expect(await hasLocalTraceOf(version)).toBe(true);
  });

  it("counts its author's suspension until it is lifted", async () => {
    const note = mk(1, [], "from elsewhere");
    await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${ALICE}, 'op')`);
    expect(await hasLocalTraceOf(note)).toBe(true);
    expect(await hasLocalTraceOf(mk(1, [], "someone else's", BOB_SK))).toBe(false);
    await db.execute(sql`UPDATE relay.suspended_pubkeys SET lifted_at = NOW() WHERE pubkey = ${ALICE}`);
    expect(await hasLocalTraceOf(note)).toBe(false);
  });

  it("counts its author's request to vanish, for what was signed up to it", async () => {
    const upto = now() - 500;
    await db.execute(sql`INSERT INTO relay.vanished (pubkey, vanished_upto, event_id) VALUES (${BOB}, ${upto}, ${"b".repeat(64)})`);
    for (const [kind, tags] of [[1, []], [30023, [["d", "trace-vanished"]]]] as Array<[number, string[][]]>) {
      expect(await hasLocalTraceOf(mk(kind, tags, "before", BOB_SK, upto))).toBe(true);
      expect(await hasLocalTraceOf(mk(kind, tags, "after", BOB_SK, upto + 1))).toBe(false);
      expect(await hasLocalTraceOf(mk(kind, tags, "someone else's", ALICE_SK, upto))).toBe(false);
    }
  });

  it("counts an account deleted through this server, for what was signed up to it", async () => {
    const at = now() - 500;
    await db.insert(accountDeletions).values({ pubkey: ALICE, vanishEventId: "a".repeat(64), vanishCreatedAt: at, vanishEvent: {} });
    expect(await hasLocalTraceOf(mk(1, [], "before", ALICE_SK, at))).toBe(true);
    expect(await hasLocalTraceOf(mk(30023, [["d", "trace-account"]], "before", ALICE_SK, at))).toBe(true);
    expect(await hasLocalTraceOf(mk(1, [], "after", ALICE_SK, at + 1))).toBe(false);
  });
});

/** The two ways to ask: about one event, and about a list (search, trending). */
describe("alone or in a list", () => {
  let nth = 0;
  const note = (tags: string[][] = [], content = `note ${++nth}`) => mk(1, tags, content);
  const article = () => mk(30023, [["d", `both: ${++nth}`]], "Body.", ALICE_SK, now() - 600);
  const addressOf = (ev: PublicEvent) => `${ev.kind}:${ev.pubkey}:${ev.tags.find((t) => t[0] === "d")![1]}`;
  const deletes = (tags: string[][], sk = ALICE_SK, at = now()) => put(mk(5, tags, "", sk, at));
  const ledger = (id: string, by: string) =>
    db.execute(sql`INSERT INTO relay.deleted_events (event_id, pubkey, deleted_by) VALUES (${id}, ${by}, ${by})`);
  const addressLedger = (ev: PublicEvent, upTo: number) =>
    db.execute(sql`INSERT INTO relay.deleted_addresses (kind, pubkey, d_tag, deleted_upto, deleted_by)
                   VALUES (${ev.kind}, ${ev.pubkey}, ${ev.tags[0][1]}, ${upTo}, ${ev.pubkey})`);

  /** What happened to an event, and whether everybody may still see it. */
  const cases: [string, boolean, () => Promise<PublicEvent>][] = [
    ["nothing happened to it", true, () => put(note())],
    ["its author deleted it", false, async () => {
      const ev = await put(note());
      await deletes([["e", ev.id], ["k", "1"]]);
      return ev;
    }],
    ["a kind 5 dated before it names it", false, async () => {
      const ev = await put(note());
      await deletes([["e", ev.id]], ALICE_SK, ev.created_at - 100);
      return ev;
    }],
    ["it is the last of many in one kind 5", false, async () => {
      const ev = await put(note());
      await deletes([...Array.from({ length: 50 }, (_, i) => ["e", String(i).padStart(64, "a")]), ["e", ev.id, "wss://relay.example"]]);
      return ev;
    }],
    ["the kind 5 has its id later in the tag", false, async () => {
      const ev = await put(note());
      await deletes([["e", "", ev.id]]);
      return ev;
    }],
    ["the kind 5 was stored without its tag columns", false, async () => {
      const ev = await put(note());
      const deletion = await deletes([["e", ev.id]]);
      await db.execute(sql`UPDATE relay.events SET e_tags = NULL WHERE id = ${deletion.id}`);
      return ev;
    }],
    ["only the kind 5's tag column has it", false, async () => {
      const ev = await put(note());
      const deletion = await deletes([["e", ev.id]]);
      await db.execute(sql`UPDATE relay.events SET tags = '[]' WHERE id = ${deletion.id}`);
      return ev;
    }],
    ["a stranger's kind 5 names it", true, async () => {
      const ev = await put(note());
      await deletes([["e", ev.id]], BOB_SK);
      return ev;
    }],
    ["its author's kind 5 has its id in another tag", true, async () => {
      const ev = await put(note());
      await deletes([["q", ev.id], ["e", "f".repeat(64)]]);
      return ev;
    }],
    ["its author replied to it", true, async () => {
      const ev = await put(note());
      await put(note([["e", ev.id, "", "root"]], "one more thing"));
      return ev;
    }],
    ["its author deleted its address later", false, async () => {
      const ev = await put(article());
      await deletes([["a", addressOf(ev)]]);
      return ev;
    }],
    ["its author deleted its address in the same second", false, async () => {
      const ev = await put(article());
      await deletes([["a", addressOf(ev)]], ALICE_SK, ev.created_at);
      return ev;
    }],
    ["its author deleted its address before this version", true, async () => {
      const ev = await put(article());
      await deletes([["a", addressOf(ev)]], ALICE_SK, ev.created_at - 1);
      return ev;
    }],
    ["a stranger deleted its address", true, async () => {
      const ev = await put(article());
      await deletes([["a", addressOf(ev)]], BOB_SK);
      return ev;
    }],
    ["the ledger has it", false, async () => {
      const ev = await put(note());
      await ledger(ev.id, ALICE);
      return ev;
    }],
    ["the ledger has it from a stranger", true, async () => {
      const ev = await put(note());
      await ledger(ev.id, BOB);
      return ev;
    }],
    ["the ledger has its address", false, async () => {
      const ev = await put(article());
      await addressLedger(ev, ev.created_at);
      return ev;
    }],
    ["the ledger has its address, up to a version before", true, async () => {
      const ev = await put(article());
      await addressLedger(ev, ev.created_at - 1);
      return ev;
    }],
    ["an operator removed it", false, async () => {
      const ev = await put(note());
      await db.execute(sql`INSERT INTO relay.tombstones (event_id, pubkey, kind, removed_by) VALUES (${ev.id}, ${ALICE}, 1, 'op')`);
      return ev;
    }],
    ["its author is suspended", false, async () => {
      const ev = await put(mk(1, [], "by bob", BOB_SK));
      await db.execute(sql`INSERT INTO relay.suspended_pubkeys (pubkey, suspended_by) VALUES (${BOB}, 'op')`);
      return ev;
    }],
    ["it has expired", false, () => put(note([["expiration", String(now() - 5)]]))],
    ["it is in a space", false, () => put(note([["h", "space"]]))],
    ["it is private", false, () => put(note([["visibility", "private"]]))],
    ["it is encrypted", false, () => put(note([], "aGVsbG8=?iv=aGVsbG8="))],
    ["its kind is never shown", false, () => put(mk(30078, [["d", "both-settings"]], "{}"))],
  ];

  it("gets the same answer", async () => {
    // All at once: what happened to one is no reason to leave out another.
    const events: PublicEvent[] = [];
    for (const [, , arrange] of cases) events.push(await arrange());
    suspensionService.invalidate();

    const wanted = Object.fromEntries(cases.map(([what, shown]) => [what, shown]));
    const answers = (shown: (ev: PublicEvent) => boolean) =>
      Object.fromEntries(cases.map(([what], i) => [what, shown(events[i])]));
    const alone = new Map<string, PublicEvent | null>();
    for (const ev of events) alone.set(ev.id, await getPublicEvent(ev.id));
    const list = await publicEventsById(events.map((ev) => ev.id));
    expect(answers((ev) => alone.get(ev.id)?.id === ev.id)).toEqual(wanted);
    expect(answers((ev) => list.has(ev.id))).toEqual(wanted);

    const articles = events.filter((ev) => ev.kind === 30023);
    const byAddress = await getPublicAddresses(articles.map((ev) => ({ kind: ev.kind, pubkey: ev.pubkey, d: ev.tags[0][1] })));
    expect(byAddress.map((ev) => ev.id)).toEqual(articles.filter((ev) => list.has(ev.id)).map((ev) => ev.id));
  });

  /** The most rows any step of the plan goes through, for the last query `ask`
   *  sends. With the joins that compare every row with every other one: which
   *  join Postgres takes by itself depends on what it knows about the table. */
  async function mostRowsInAStep(ask: () => Promise<unknown>): Promise<number> {
    const execute = vi.spyOn(db, "execute");
    await ask();
    const query = execute.mock.calls.at(-1)![0] as SQL;
    execute.mockRestore();
    const [row] = (await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_hashjoin = off`);
      await tx.execute(sql`SET LOCAL enable_mergejoin = off`);
      return tx.execute(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`);
    })) as unknown as { "QUERY PLAN": { Plan: Step }[] }[];
    type Step = { Plans?: Step[] } & Record<string, number>;
    const rows = (step: Step): number =>
      step["Actual Loops"] *
      (step["Actual Rows"] + (step["Rows Removed by Filter"] ?? 0) + (step["Rows Removed by Join Filter"] ?? 0));
    const walk = (step: Step): number => Math.max(rows(step), ...(step.Plans ?? []).map(walk));
    return walk(row["QUERY PLAN"][0].Plan);
  }

  it("a list goes through its author's deletions once, not for each event again", async () => {
    const HITS = 40;
    const DELETIONS = 300;
    const carol = generateSecretKey();
    const CAROL = getPublicKey(carol);
    const posts: PublicEvent[] = [];
    for (let i = 0; i < HITS; i++) posts.push(await put(mk(30023, [["d", `carol-${i}`]], "Body.", carol, now() - i)));
    try {
      // Half name something that is gone, half an earlier version of a post.
      await db.execute(sql`
        INSERT INTO relay.events (id, pubkey, created_at, kind, tags, sig, e_tags)
        SELECT lpad(i::text, 64, 'c'), ${CAROL}, 1000 + i, 5,
               CASE WHEN i % 2 = 0 THEN jsonb_build_array(jsonb_build_array('e', lpad(i::text, 64, 'e')))
                    ELSE jsonb_build_array(jsonb_build_array('a', ${`30023:${CAROL}:carol-0`}::text)) END,
               '', CASE WHEN i % 2 = 0 THEN ARRAY[lpad(i::text, 64, 'e')] ELSE '{}' END
        FROM generate_series(1, ${DELETIONS}) i`);
      const ids = posts.map((ev) => ev.id);
      expect((await publicEventsById(ids)).size).toBe(HITS);
      expect(await mostRowsInAStep(() => publicEventsById(ids))).toBeLessThan((HITS * DELETIONS) / 4);
      const refs = posts.map((_, i) => ({ kind: 30023, pubkey: CAROL, d: `carol-${i}` }));
      expect(await mostRowsInAStep(() => getPublicAddresses(refs))).toBeLessThan((HITS * DELETIONS) / 4);
    } finally {
      await deleteRelayEventsByPubkey([CAROL]);
    }
  });
});
