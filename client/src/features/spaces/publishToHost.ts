import type { NostrEvent, UnsignedEvent } from "@/types/nostr";
import type { Space } from "@/types/space";
import { publishExisting, signWithAccount } from "@/lib/nostr/publish";
import { relayManager } from "@/lib/nostr/relayManager";
import { resolveRelaySet } from "./relaySet";

/**
 * Send a management event (9001, 9002, …) of a NIP-29-native space to its host
 * relay and wait for the answer. Only that relay knows who may do what, and
 * what the group looks like by now. When it refuses or does not answer, this
 * throws, and the caller changes nothing on this screen either. The mirrors
 * get their copy once it counts.
 */
export async function publishToHost(
  unsigned: UnsignedEvent,
  space: Pick<Space, "hostRelay" | "relayUrls">,
): Promise<NostrEvent> {
  const signed = await signWithAccount(unsigned);
  const [host, ...mirrors] = resolveRelaySet(space);
  relayManager.connect(host, "read+write");
  relayManager.signIn(host); // the person wants this done: ask again if they declined
  const [verdict] = await relayManager.publishWithConfirmation(signed, [host]);
  if (!verdict) throw new Error("The space's relay didn't answer. Try again.");
  const reason = verdict.message ?? ""; // not every relay gives one
  if (!verdict.success && !reason.startsWith("duplicate:")) throw new Error(refusalText(reason));
  if (mirrors.length > 0) await publishExisting(signed, mirrors);
  return signed;
}

/** A relay's reason, without the word in front that is meant for programs. */
function refusalText(reason: string): string {
  const text = reason.replace(/^[a-z-]+:\s*/, "");
  if (text === "not authorized") return "You don't have permission to do that here.";
  return `The space's relay refused: ${text || "it gave no reason"}`;
}
