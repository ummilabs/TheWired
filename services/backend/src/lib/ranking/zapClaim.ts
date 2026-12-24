/**
 * What a zap receipt (kind 9735) says that its payer signed. Anyone can publish
 * a receipt naming any payer, target and amount, so the rankings go by the
 * payer's request (kind 9734) inside it: it names the payer and the target, and
 * the invoice has to be for the amount it asks for (nostr/zapAmount.ts). Pure;
 * the caller checks the request's signature, which costs far more than
 * everything here.
 */
import { parseZapSats } from "../nostr/zapAmount.js";

export interface SignedRequest {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface ZapClaim {
  request: SignedRequest;
  /** The post it was for: an event id, or the address of an article or track. */
  ref: string;
  sats: number;
}

function isSignedRequest(value: unknown): value is SignedRequest {
  const e = value as SignedRequest | null;
  return (
    typeof e === "object" && e !== null && e.kind === 9734 &&
    typeof e.id === "string" && typeof e.pubkey === "string" && typeof e.sig === "string" &&
    typeof e.content === "string" && Number.isInteger(e.created_at) &&
    Array.isArray(e.tags) && e.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === "string"))
  );
}

/** Null for a receipt that is not for a post, or was never paid. */
export function parseZapClaim(receiptTags: string[][]): ZapClaim | null {
  const description = receiptTags.find((t) => t[0] === "description")?.[1];
  if (!description) return null;
  let request: unknown;
  try {
    request = JSON.parse(description);
  } catch {
    return null;
  }
  if (!isSignedRequest(request)) return null;
  const tag = (name: string) => (request as SignedRequest).tags.find((t) => t[0] === name)?.[1];
  // The address first: the event id is one version of it, gone after an edit.
  const ref = tag("a") ?? tag("e");
  const sats = parseZapSats(receiptTags);
  return ref && sats > 0 ? { request, ref, sats } : null;
}
