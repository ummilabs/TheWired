/**
 * Text search over the directory of spaces, on top of plain matching: it finds
 * tags, any order of the words, and a word that is misspelt.
 *
 * The index only proposes ids. Whether a space is listed, and everything that
 * is shown of it, is read from app.spaces (discoveryService.getListedSpaces),
 * so a document that is behind cannot show a space that left the directory.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { hasSearchWords } from "../lib/meiliFilter.js";
import { getMeilisearchClient } from "../lib/meilisearch.js";

interface SpaceDoc {
  /** A space id is somebody's text, and a key here is letters, digits, - and _. */
  id: string;
  space_id: string;
  name: string;
  tags: string[];
  about: string;
}

const spacesIndex = () => getMeilisearchClient().index<SpaceDoc>("spaces");

/** Most spaces one search proposes. */
const MAX_FOUND = 200;
/** Somebody is waiting for the directory; it can answer without the index. */
const SEARCH_TIMEOUT_MS = 1_000;
const BATCH = 200;

/** Ids of the spaces that match, the best first. None while the engine is away. */
export async function findSpaces(query: string): Promise<string[]> {
  if (!hasSearchWords(query)) return [];
  try {
    const { hits } = await spacesIndex().search(
      query,
      { limit: MAX_FOUND, matchingStrategy: "all", attributesToRetrieve: ["space_id"] },
      { signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) },
    );
    return hits.map((hit) => hit.space_id);
  } catch {
    return [];
  }
}

/** Make the index hold the listed spaces as they are now, and nothing else.
 *  Writes only what differs, so running it often costs a read. */
export async function syncSpaceIndex(): Promise<void> {
  const listed = (await db.execute(sql`
    SELECT s.id AS space_id, s.name, left(COALESCE(s.about, ''), 1000) AS about,
           ARRAY(SELECT t.tag FROM app.space_tags t WHERE t.space_id = s.id ORDER BY t.tag) AS tags
    FROM app.spaces s WHERE s.listed`)) as unknown as Omit<SpaceDoc, "id">[];

  const held = new Map<string, SpaceDoc>();
  for (let offset = 0; ; offset += BATCH) {
    const { results } = await spacesIndex()
      .getDocuments({ offset, limit: BATCH })
      .catch((err: { cause?: { code?: string } }) => {
        // Not made yet, or the engine was away at the start: writing makes it.
        if (err.cause?.code === "index_not_found") return { results: [] };
        throw err;
      });
    for (const doc of results) held.set(doc.id, { ...doc });
    if (results.length < BATCH) break;
  }

  const changed: SpaceDoc[] = [];
  for (const { space_id, name, tags, about } of listed) {
    const doc = { id: createHash("sha256").update(space_id).digest("hex"), space_id, name, tags, about };
    if (!isDeepStrictEqual(held.get(doc.id), doc)) changed.push(doc);
    held.delete(doc.id);
  }
  // What is left is not listed any more.
  if (held.size > 0) await spacesIndex().deleteDocuments([...held.keys()]);
  for (let i = 0; i < changed.length; i += BATCH) {
    await spacesIndex().addDocuments(changed.slice(i, i + BATCH), { primaryKey: "id" });
  }
}
