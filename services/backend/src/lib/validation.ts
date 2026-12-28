import { z } from "zod";
import type { FastifyReply } from "fastify";
import { config } from "../config.js";

/** Parse input with a Zod schema, sending 400 on failure. Returns parsed data or null. */
export function validate<S extends z.ZodTypeAny>(schema: S, data: unknown, reply: FastifyReply): z.output<S> | null {
  const result = schema.safeParse(data);
  if (!result.success) {
    reply.status(400).send({
      error: "Validation error",
      details: result.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    });
    return null;
  }
  return result.data;
}

// ── Reusable field schemas ──

/** 64-character lowercase hex string (Nostr pubkey / event ID) */
export const hexId = z.string().regex(/^[0-9a-f]{64}$/, "Must be a 64-character hex string");

/** Positive integer with optional upper bound */
export const positiveInt = (max?: number) => {
  let s = z.coerce.number().int().min(1);
  if (max !== undefined) s = s.max(max);
  return s;
};

/** Non-negative integer */
export const nonNegativeInt = z.coerce.number().int().min(0);

/** Non-empty trimmed string */
export const nonEmptyString = z.string().trim().min(1);

/** An image that every member's app loads: https, or a file stored on this
 *  server, whose address on a development machine is plain http. */
export const sharedImageUrl = z
  .string()
  .max(2048)
  .url()
  .refine((u) => u.startsWith("https://") || u.startsWith(`${config.publicUrl}/`), "Must be an https URL");

/** Optional bounded limit with default */
export const limitParam = (def: number, max: number) =>
  z.coerce.number().int().min(1).max(max).default(def);

/** Optional non-negative offset */
export const offsetParam = z.coerce.number().int().min(0).default(0);

/** The most roles, onboarding questions, answers to one question and to-dos a
 *  space keeps. A new order names every one of them, so it takes as many. */
export const MAX_ORDERED_ITEMS = 200;

/** The new order of such a list, as ids. */
export const orderedIds = z.array(z.string().max(128)).min(1).max(MAX_ORDERED_ITEMS);
