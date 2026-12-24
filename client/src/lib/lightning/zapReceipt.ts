/**
 * What a kind:9735 zap receipt claims, when its parts agree with each other. No proof
 * that anything was paid: anyone can publish a receipt that agrees with itself. Whether
 * to believe one is decided in `verifiedZap.ts`, the only place that may use this.
 */
import { getSatoshisAmountFromBolt11 } from "nostr-tools/nip57";
import type { NostrEvent } from "../../types/nostr";
import { isValidEventStructure } from "../nostr/validation";

export interface ZapClaim {
  msat: number;
  /** The zapped note; undefined for a zap on a profile. */
  noteId?: string;
  /** Zap comment (may be empty). */
  comment: string;
  /** The embedded kind:9734. Its signature has not been checked. */
  request: NostrEvent;
}

const tagValue = (tags: string[][], name: string) => tags.find((t) => t[0] === name)?.[1];

/**
 * Read a receipt for a zap to `recipient`. Null unless:
 *  - it names the recipient (`p`) and carries a bolt11 with a positive amount;
 *  - its `description` is a kind:9734 request that names the same recipient and the same
 *    note (`e`), or no note when the receipt names none;
 *  - the request's `amount` tag, when present, equals the bolt11 amount.
 */
export function readZapReceipt(receipt: NostrEvent, recipient: string): ZapClaim | null {
  if (receipt.kind !== 9735 || tagValue(receipt.tags, "p") !== recipient) return null;

  const bolt11 = tagValue(receipt.tags, "bolt11");
  const msat = Math.round(getSatoshisAmountFromBolt11(bolt11 ?? "") * 1000);
  if (!(msat > 0)) return null;

  let request: unknown;
  try {
    request = JSON.parse(tagValue(receipt.tags, "description") ?? "");
  } catch {
    return null;
  }
  if (!isValidEventStructure(request) || request.kind !== 9734) return null;

  const noteId = tagValue(receipt.tags, "e");
  if (tagValue(request.tags, "e") !== noteId || tagValue(request.tags, "p") !== recipient) return null;
  const amount = tagValue(request.tags, "amount");
  if (amount !== undefined && Number(amount) !== msat) return null;

  return { msat, noteId, comment: request.content, request };
}
