import { sql, type SQL } from "drizzle-orm";

/**
 * SQL over `app.reports`: this report is about that account. The author this
 * server has on record for the reported post (`author_pubkey`), else the
 * account the reporter named. Written as two branches so each can use its own
 * index.
 */
export function reportIsAbout(pubkey: string): SQL {
  return sql`(author_pubkey = ${pubkey} OR (author_pubkey IS NULL AND target_pubkey = ${pubkey}))`;
}

/** SQL over `app.reports`: the report is about no account at all. */
export const reportIsAboutNobody: SQL = sql`(author_pubkey IS NULL AND target_pubkey IS NULL)`;

/**
 * SQL over `app.reports`: this report is about the post at that address. For a
 * report whose post was looked up, that is the post's own address; the
 * report's word counts only until then.
 */
export function reportIsAboutAddress(address: string): SQL {
  return sql`(post_coordinate = ${address} OR (post_checked_at IS NULL AND target_coordinate = ${address}))`;
}
