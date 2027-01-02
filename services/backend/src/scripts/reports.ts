/**
 * Operator CLI for user reports (App Store 1.2) — the same service functions
 * as the admin routes, for when the in-app inbox is not at hand.
 *
 * Dev (repo root or services/backend):
 *   pnpm reports:list [open|actioned|dismissed]
 *   pnpm reports:show <id>
 *   pnpm reports:resolve <id> <dismiss|remove_event|remove_music|suspend_pubkey|shadow_pubkey|escalate> [note…]
 *   pnpm reports suspend <pubkey> [note…]     (no report needed: relay refuses writes, API hides)
 *   pnpm reports shadow <pubkey> [note…]      (no report needed: writes accepted, served only to the author)
 *   pnpm reports:lift <pubkey> [note…]        (reverses suspend / shadow)
 *   pnpm reports:restore <eventId> [note…]    (reverses remove_event / remove_music)
 *   pnpm reports triage [--apply]             (close the open reports that today's rules would not keep: foreign
 *                                              ones — outside reporter, outside target, no post of theirs here —
 *                                              and ones about an account suspended since)
 *   pnpm reports held                         (files kept as evidence when a post was taken down, and where they are)
 *   pnpm reports held-drop <sha256>           (deletes such a file for good)
 * Production (inside the backend container):
 *   node dist/scripts/reports.js <command> …
 *
 * Actions are attributed to REPORTS_ACTOR, else the first ADMIN_PUBKEYS entry,
 * else "cli".
 */
import { config } from "../config.js";
import { REPORT_ACTIONS, reportService, serializeReports, type ReportAction } from "../services/reportService.js";
import { removeUnclaimed } from "../services/blobStore.js";
import { dropHeld, listHeld } from "../services/heldFiles.js";
import { liftSuspension, logPlatformAudit, restoreEvent, suspendPubkey } from "../services/platformModeration.js";
import { voiceModeration } from "../services/voiceModeration.js";

const USAGE = `usage:
  reports list [open|actioned|dismissed]
  reports show <id>
  reports resolve <id> <${REPORT_ACTIONS.join("|")}> [note…]
  reports suspend <pubkey> [note…]
  reports shadow <pubkey> [note…]
  reports lift <pubkey> [note…]
  reports restore <eventId> [note…]
  reports held                   (files kept as evidence)
  reports held-drop <sha256>     (delete one for good)
  reports triage [--apply]       (open relay-sourced reports: list the foreign and already-answered ones; --apply closes them)`;

const HEX_PUBKEY = /^[0-9a-f]{64}$/;

const actor = process.env.REPORTS_ACTOR || config.adminPubkeys[0] || "cli";

function short(v: string | undefined, n = 12): string {
  return v ? `${v.slice(0, n)}…` : "-";
}

async function list(status: string): Promise<void> {
  if (status !== "open" && status !== "actioned" && status !== "dismissed") throw new Error(USAGE);
  let cursor: string | undefined;
  let total = 0;
  do {
    const page = await reportService.list({ status, cursor, limit: 100 });
    if (!page) break;
    for (const r of await serializeReports(page.reports)) {
      total++;
      const target = r.targetEventId ?? r.targetCoordinate ?? r.space?.name ?? r.targetPubkey;
      console.log(
        `${r.id}  ${r.createdAt.slice(0, 16)}  ${r.category.padEnd(13)} ${r.targetType.padEnd(6)} ${short(target)}` +
          `  by ${r.reporterPubkey ? short(r.reporterPubkey, 8) : r.source === "http" ? "guest" : "-"}` +
          (r.resolution ? `  → ${r.resolution}` : ""),
      );
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  console.log(`${total} ${status} report(s)`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case "list":
      return list(args[0] ?? "open");
    case "show": {
      const row = args[0] ? await reportService.get(args[0]) : null;
      if (!row) throw new Error(args[0] ? `no report ${args[0]}` : USAGE);
      console.log(JSON.stringify(await reportService.detail(row), null, 2));
      return;
    }
    case "resolve": {
      const [id, action, ...note] = args;
      if (!id || !REPORT_ACTIONS.includes(action as ReportAction)) throw new Error(USAGE);
      const result = await reportService.resolve(id, action as ReportAction, actor, note.join(" ") || null);
      if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
      const [report] = await serializeReports([result.report]);
      console.log(JSON.stringify({ report, closedSiblings: result.siblings, ...result.detail }, null, 2));
      return;
    }
    case "suspend":
    case "shadow": {
      const [pubkey, ...note] = args;
      if (!pubkey || !HEX_PUBKEY.test(pubkey)) throw new Error(`${command}: expected a 64-char hex pubkey\n${USAGE}`);
      const mode = command === "shadow" ? "shadowed" : "suspended";
      const result = await suspendPubkey(pubkey, { actor, note: note.join(" ") || null }, mode);
      if (!result.ok) throw new Error(`${command}: refusing an ADMIN_PUBKEYS account`);
      // Taking them out of a call runs in the background; this process is
      // about to end.
      await voiceModeration.settled();
      console.log(mode + (result.closedReports > 0 ? `, ${result.closedReports} open report(s) closed` : ""));
      return;
    }
    case "lift": {
      const [pubkey, ...note] = args;
      if (!pubkey) throw new Error(USAGE);
      console.log((await liftSuspension(pubkey, actor, note.join(" ") || null)) ? "lifted" : "not suspended");
      return;
    }
    case "restore": {
      const [eventId, ...note] = args;
      if (!eventId) throw new Error(USAGE);
      console.log(JSON.stringify(await restoreEvent(eventId, actor, note.join(" ") || null)));
      return;
    }
    case "triage": {
      const apply = args.includes("--apply");
      if (args.some((a) => a !== "--apply")) throw new Error(USAGE);
      const result = await reportService.triageOpenForeign({ apply, actor });
      for (const id of result.foreign) console.log(`${id}  foreign${apply ? "  → dismissed" : ""}`);
      for (const id of result.answered) console.log(`${id}  already suspended${apply ? "  → closed" : ""}`);
      console.log(
        `${result.checked} open relay-sourced report(s) checked, ${result.foreign.length} foreign, ` +
          `${result.answered.length} about a suspended account` +
          (apply ? `, ${result.closed} closed` : " (dry run; pass --apply to close them)"),
      );
      return;
    }
    case "held": {
      const held = await listHeld();
      for (const f of held) {
        console.log(`${f.sha256}  ${f.heldAt.toISOString().slice(0, 16)}  ${f.type ?? "?"}  ${f.size ?? "?"} bytes`);
        console.log(`  event ${f.eventId}  account ${f.pubkey}  report ${f.reportId ?? "-"}  by ${f.heldBy}`);
        console.log(`  ${f.path ?? "not on this server any more"}`);
      }
      console.log(`${held.length} file(s) kept`);
      return;
    }
    case "held-drop": {
      const sha = args[0];
      if (!sha || !HEX_PUBKEY.test(sha)) throw new Error(USAGE);
      const dropped = await dropHeld(sha);
      // One that could not be moved is still in the blob folder.
      if (dropped) {
        await removeUnclaimed(sha);
        await logPlatformAudit(actor, "held_file_drop", null, { sha256: sha });
      }
      console.log(dropped ? "deleted" : "no such file is kept");
      return;
    }
    default:
      throw new Error(USAGE);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
