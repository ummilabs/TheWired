import { describe, it, expect } from "vitest";
import type { NostrEvent } from "@/types/nostr";
import { readZapReceipt } from "../zapReceipt";

// 10 micro-BTC = 1000 sats.
const BOLT11 = "lnbc10u1p3unwfusp5t9r3yymhpfqculx78u027lxspgxcr2n2987";
const MSAT = 1_000_000;
const RECIPIENT = "b".repeat(64);
const ZAPPER = "c".repeat(64);
const NOTE = "f".repeat(64);
const OTHER = "d".repeat(64);

function request(over: Partial<NostrEvent> = {}): NostrEvent {
  return {
    id: "1".repeat(64),
    pubkey: ZAPPER,
    created_at: 1,
    kind: 9734,
    content: "gm",
    sig: "2".repeat(128),
    tags: [["p", RECIPIENT], ["e", NOTE], ["amount", String(MSAT)], ["relays", "wss://r"]],
    ...over,
  };
}

/** A receipt; `null` leaves the tag out. */
function receipt(over: Record<string, string | null> = {}, kind = 9735): NostrEvent {
  const values: Record<string, string | null> = {
    p: RECIPIENT, e: NOTE, bolt11: BOLT11, description: JSON.stringify(request()), ...over,
  };
  const tags = Object.entries(values).filter((t): t is [string, string] => t[1] !== null);
  return { id: "r1", pubkey: "5".repeat(64), created_at: 1, kind, content: "", sig: "x", tags };
}
const withRequest = (over: Partial<NostrEvent>) => receipt({ description: JSON.stringify(request(over)) });
/** The request names no amount, so the invoice alone decides. */
const withInvoice = (bolt11: string | null) =>
  receipt({ bolt11, description: JSON.stringify(request({ tags: [["p", RECIPIENT], ["e", NOTE]] })) });

describe("readZapReceipt", () => {
  it("reads the amount, the note, the comment and the request", () => {
    expect(readZapReceipt(receipt(), RECIPIENT)).toEqual({
      msat: MSAT, noteId: NOTE, comment: "gm", request: request(),
    });
  });

  it("reads a zap on a profile", () => {
    const tags = [["p", RECIPIENT]];
    const claim = readZapReceipt(receipt({ e: null, description: JSON.stringify(request({ tags })) }), RECIPIENT);
    expect(claim).toMatchObject({ msat: MSAT, noteId: undefined });
  });

  it.each<[string, NostrEvent]>([
    ["is no receipt", receipt({}, 1)],
    ["names somebody else", receipt({ p: OTHER })],
    ["names nobody", receipt({ p: null })],
    ["has no invoice", withInvoice(null)],
    ["has an invoice without an amount", withInvoice(`lnbc1${"q".repeat(60)}`)],
    ["has an invoice of another network", withInvoice(BOLT11.replace("lnbc", "lntb"))],
    ["carries no request", receipt({ description: null })],
    ["carries no JSON", receipt({ description: "gm" })],
    ["carries null", receipt({ description: "null" })],
    ["carries another kind", withRequest({ kind: 1 })],
    ["carries a request without a signature", withRequest({ sig: undefined })],
    ["carries a request with malformed tags", withRequest({ tags: [["p", RECIPIENT], ["e", NOTE], "x"] as string[][] })],
    ["carries a request for another person", withRequest({ tags: [["p", OTHER], ["e", NOTE]] })],
    ["carries a request for another note", withRequest({ tags: [["p", RECIPIENT], ["e", OTHER]] })],
    ["carries a request for the profile, but names a note", withRequest({ tags: [["p", RECIPIENT]] })],
    ["names no note, but its request does", receipt({ e: null })],
    ["is for another amount than the request", withRequest({ tags: [["p", RECIPIENT], ["e", NOTE], ["amount", String(MSAT + 1000)]] })],
  ])("ignores a receipt that %s", (_name, bad) => {
    expect(readZapReceipt(bad, RECIPIENT)).toBeNull();
  });

  it("takes a request that names no amount", () => {
    expect(readZapReceipt(withInvoice(BOLT11), RECIPIENT)?.msat).toBe(MSAT);
  });
});
