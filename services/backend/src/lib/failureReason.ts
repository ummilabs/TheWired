import { DrizzleQueryError } from "drizzle-orm";

/**
 * Why something failed, for the log. The message of a failed query is the whole
 * statement with its parameters, which can be keys, addresses or what somebody
 * wrote. What the database said about it is the cause.
 */
export function failureReason(err: unknown): string {
  const { message, code } = ((err instanceof DrizzleQueryError ? err.cause : err) ?? {}) as { message?: string; code?: string };
  // A refused connection has a code and no message.
  return message || code || "unknown error";
}
