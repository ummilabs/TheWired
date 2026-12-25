/**
 * People with keys of their own and what they do, stored the way the relay
 * stores it. For tests about whose engagement counts.
 */
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { sql } from "drizzle-orm";
import { db } from "../../src/db/connection.js";
import { invoiceForSats } from "./bolt11.js";
import { insertRelayEvent } from "./relayEvents.js";

export interface Person {
  sk: Uint8Array;
  pubkey: string;
}

const nowSec = () => Math.floor(Date.now() / 1000);

/** A key nobody has seen before. */
export function stranger(): Person {
  const sk = generateSecretKey();
  return { sk, pubkey: getPublicKey(sk) };
}

/** Somebody the relay has known for a month. */
export async function person(): Promise<Person> {
  const who = stranger();
  const hello = await act(who, 0, [], "{}", nowSec() - 30 * 86_400);
  await db.execute(sql`UPDATE relay.events SET first_seen = NOW() - INTERVAL '30 days' WHERE id = ${hello.id}`);
  return who;
}
export const people = (n: number) => Promise.all(Array.from({ length: n }, person));

export async function act(who: Person, kind: number, tags: string[][] = [], content = "", created_at = nowSec() - 60) {
  const event = finalizeEvent({ kind, created_at, tags, content }, who.sk);
  await insertRelayEvent(event);
  return event;
}

export interface ZapOptions {
  sats?: number;
  /** When the request was signed. */
  at?: number;
  /** The tags that say what it is for; the event `id` by default. */
  target?: string[][];
}

/** What the payer signs. */
export const zapRequest = (who: Person, id: string, { sats = 100, at = nowSec() - 60, target = [["e", id]] }: ZapOptions = {}) =>
  finalizeEvent({ kind: 9734, created_at: at, tags: [...target, ["amount", String(sats * 1000)]], content: "" }, who.sk);

/** What a wallet service publishes. `sats` is what was paid. */
export async function zap(who: Person, id: string, opts: ZapOptions & { request?: object; receivedAt?: number } = {}) {
  const request = opts.request ?? zapRequest(who, id, opts);
  const tags = [["e", id], ["bolt11", invoiceForSats(opts.sats ?? 100)], ["description", JSON.stringify(request)]];
  await act(stranger(), 9735, tags, "", opts.receivedAt);
}
