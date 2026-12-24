import { boolean, integer, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { cachedProfiles } from "./profiles.js";
import { appSchema } from "./spaces.js";

export const nip05Identities = appSchema.table("nip05_identities", {
  username: text("username").primaryKey(),
  pubkey: text("pubkey").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  uniqueIndex("uq_nip05_pubkey").on(t.pubkey),
]);

/** What is known about a profile's address: its domain vouches for this key,
 *  it does not, or nobody has an answer (never asked, or it did not say). */
export type Nip05State = "confirmed" | "mismatch" | "unknown";

/** What came of asking a profile's domain about its address
 *  (services/nip05CheckService.ts). About `nip05` and no other address. */
export const nip05Checks = appSchema.table("nip05_checks", {
  pubkey: text("pubkey")
    .primaryKey()
    .references(() => cachedProfiles.pubkey, { onDelete: "cascade" }),
  nip05: text("nip05").notNull(),
  /** The last two labels of the host that is asked: the limit per domain. */
  domain: text("domain").notNull(),
  state: text("state").$type<Nip05State>().notNull().default("unknown"),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  failures: integer("failures").notNull().default(0),
  dueAt: timestamp("due_at", { withTimezone: true }).notNull().defaultNow(),
  wanted: boolean("wanted").notNull().default(true),
});
