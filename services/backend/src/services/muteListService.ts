/**
 * Who has muted what a push is about? Reads the public tags of each
 * recipient's NIP-51 mute list (kind 10000) as our relay stores it:
 *
 *   ["p", pubkey]   a person: nothing they do is pushed
 *   ["e", id]       a thread: nothing that points at that note is pushed
 *   ["t", tag]      a hashtag, and
 *   ["word", text]  a word or phrase, anywhere in the text (any case)
 *
 * Entries a client encrypted into the list's content are not ours to read; the
 * app applies those itself. The answer is computed in the database: an
 * `@everyone` asks about hundreds of people, and a list can be long.
 */
import { sql } from "drizzle-orm";
import { db } from "../db/connection.js";

const KIND_MUTE_LIST = 10000;

export interface MuteSubject {
  /** Who acted (for a zap: who paid). */
  actor: string;
  /** The notes it points at (`e` tags): thread root, parent, liked note. */
  threadIds?: string[];
  hashtags?: string[];
  /** Its text, when it is text somebody wrote. */
  text?: string;
}

/** The recipients whose mute list covers `subject`. A lookup that fails mutes
 *  nobody: a push too many beats losing everyone's. */
export async function whoMuted(recipients: string[], subject: MuteSubject): Promise<Set<string>> {
  const asked = [...new Set(recipients)];
  if (asked.length === 0) return new Set();
  const lower = (values: string[] = []) => JSON.stringify([...new Set(values.map((v) => v.toLowerCase()))]);
  try {
    const rows = (await db.execute(sql`
      SELECT latest.pubkey
      FROM (
        SELECT DISTINCT ON (pubkey) pubkey, tags
        FROM relay.events
        WHERE kind = ${KIND_MUTE_LIST}
          AND pubkey IN (${sql.join(asked.map((pk) => sql`${pk}`), sql`, `)})
        ORDER BY pubkey, created_at DESC
      ) AS latest
      WHERE EXISTS (
        SELECT 1
        FROM jsonb_array_elements(CASE jsonb_typeof(latest.tags) WHEN 'array' THEN latest.tags ELSE '[]'::jsonb END) AS tag
        WHERE CASE tag->>0
          WHEN 'p' THEN lower(tag->>1) = ${subject.actor.toLowerCase()}
          WHEN 'e' THEN ${lower(subject.threadIds)}::jsonb ? lower(tag->>1)
          WHEN 't' THEN ${lower(subject.hashtags)}::jsonb ? lower(tag->>1)
          WHEN 'word' THEN btrim(tag->>1) <> '' AND strpos(${(subject.text ?? "").toLowerCase()}, lower(btrim(tag->>1))) > 0
          ELSE FALSE
        END
      )
    `)) as unknown as Array<{ pubkey: string }>;
    return new Set(rows.map((r) => r.pubkey));
  } catch (err) {
    console.error("[notifications] mute list lookup failed:", (err as Error).message);
    return new Set();
  }
}
