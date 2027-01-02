import type { FastifyReply, FastifyRequest } from "fastify";
import { isPlatformAdmin } from "../lib/authz.js";
import { suspensionService } from "../services/suspensionService.js";

const WRITE_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH"]);

/** Writes a suspended account keeps: reads that happen to be a POST,
 *  its own device and notification settings, and reporting someone. */
const STILL_OPEN = ["/profiles/batch", "/moderation/hidden/check", "/push/", "/notifications/", "/reports"];

/**
 * A suspended account can't act through the API either: no new spaces, joins,
 * invites, uploads or call tokens (the relay refuses its events on its own).
 * Runs after `authContext`. Reading stays open, and so does every DELETE:
 * leaving a space, removing its own files and deleting the account.
 *
 * A shadowed account is let through like anyone: being refused would tell it.
 * The suspension list is cached for up to 30 s, so one made from the CLI takes
 * that long to reach here.
 */
export async function suspendedWriteGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!WRITE_METHODS.has(request.method)) return;
  const pubkey = (request as { pubkey?: string }).pubkey;
  if (!pubkey || isPlatformAdmin(pubkey)) return;
  const path = request.url.split("?", 1)[0];
  if (STILL_OPEN.some((p) => path === p || path.startsWith(p.endsWith("/") ? p : `${p}/`))) return;
  if ((await suspensionService.modeOf(pubkey)) !== "suspended") return;
  await reply.status(403).send({ error: "This account is suspended", code: "ACCOUNT_SUSPENDED" });
}
