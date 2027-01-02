import { isEncryptedSpaceId } from "@/features/spaces/e2ee/spaceIdFormat";
import { api } from "@/lib/api/client";
import { APP_RELAY } from "@/lib/nostr/constants";
import { signWithAccount } from "@/lib/nostr/publish";
import { relayManager } from "@/lib/nostr/relayManager";
import { store } from "@/store";
import { EVENT_KINDS, type UnsignedEvent } from "@/types/nostr";
import type { ReportTarget } from "./ReportProvider";

/**
 * A report (NIP-56, kind 1984).
 *
 * It is signed by the person who reports, so whoever can read it knows who
 * reported whom. It goes to the app's own relay and nowhere else: that relay
 * shows a report to its author and to the moderators only. Never send one
 * through the default relays, never keep it in the event store, and never give
 * it an `h` tag.
 *
 * It carries ids, never the reported text. The tags are read by
 * `services/backend/src/lib/reports/reportInput.ts`.
 */

export type ReportCategory =
  | "child_safety"
  | "spam"
  | "harassment"
  | "nudity"
  | "illegal"
  | "impersonation"
  | "malware"
  | "copyright"
  | "other";

export const REPORT_NOTE_MAX = 500;

const LABEL = "app.soot.report";

/** NIP-56 has no type for these three. The label tag says which it is. */
const nip56Type = (c: ReportCategory) =>
  c === "child_safety" ? "illegal" : c === "harassment" || c === "copyright" ? "other" : c;

/** The space the reported event was posted in. */
export function reportedSpace(target: ReportTarget): string | undefined {
  return "id" in target ? target.tags.find((t) => t[0] === "h")?.[1] : undefined;
}

/** What identifies the target, for the event and for the HTTP request. */
function describe(target: ReportTarget) {
  if (!("id" in target)) return { target: "user", pubkey: target.pubkey };
  const { id, kind, pubkey, tags } = target;
  const d = kind >= 30000 && kind < 40000 ? tags.find((t) => t[0] === "d")?.[1] : undefined;
  // The server refuses a longer `d`. The event id says enough without it.
  const named = d !== undefined && d.length <= 256;
  return {
    target: "event",
    pubkey,
    eventId: id,
    // A message of an encrypted space has the id of the sealed event it came
    // in, so that is what the relay finds under it.
    eventKind: isEncryptedSpaceId(reportedSpace(target)) ? EVENT_KINDS.SPACE_SEALED_EVENT : kind,
    coordinate: named ? `${kind}:${pubkey}:${d}` : undefined,
  };
}

export function buildReportEvent(me: string, target: ReportTarget, category: ReportCategory, note: string): UnsignedEvent {
  const what = describe(target);
  const type = nip56Type(category);
  const tags = [["p", what.pubkey, type]];
  if (what.eventId) tags.push(["e", what.eventId, type]);
  if (what.coordinate) tags.push(["a", what.coordinate, type]);
  if (what.eventKind !== undefined) tags.push(["k", String(what.eventKind)]);
  const space = reportedSpace(target);
  if (space) tags.push(["space", space]);
  tags.push(["L", LABEL], ["l", category, LABEL], ["L", `${LABEL}.target`], ["l", what.target, `${LABEL}.target`]);
  return {
    pubkey: me,
    created_at: Math.floor(Date.now() / 1000),
    kind: EVENT_KINDS.REPORT,
    tags,
    content: note.trim().slice(0, REPORT_NOTE_MAX),
  };
}

/** A signer can take minutes to answer. Whoever is signed in by then has
 *  reported nobody. */
function assertReporter(me: string, signedBy = me): void {
  if (signedBy !== me || store.getState().identity.pubkey !== me) {
    throw new Error("You switched accounts in the meantime.");
  }
}

/** Sends a report. Resolves once the app's relay, or failing that its API, has
 *  taken it. Rejects with a sentence for the person otherwise. */
export async function sendReport(me: string, target: ReportTarget, category: ReportCategory, note: string): Promise<void> {
  const report = buildReportEvent(me, target, category, note);
  const signed = await signWithAccount(report).catch(() => {
    throw new Error("Your signer did not sign the report.");
  });
  assertReporter(me, signed.pubkey);
  const answers = await relayManager.publishWithConfirmation(signed, [APP_RELAY]);
  if (answers.some((a) => a.success)) return;
  assertReporter(me); // the API files it as whoever signs the request
  await api("/reports", {
    method: "POST",
    body: { ...describe(target), category, note: report.content || undefined },
  }).catch(() => {
    throw new Error("The Wired could not be reached. Try again in a moment.");
  });
}
