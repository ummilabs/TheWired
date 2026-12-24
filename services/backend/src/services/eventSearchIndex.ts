/**
 * The public `events` search index, kept in step with the relay's table.
 *
 * `relay.events` is the truth. The index is a copy that can lag behind it: the
 * engine may be down when a deletion arrives, or lose a task when it restarts.
 * So a document is trusted for nothing but the event it names: `search` reads
 * its answers from the table, through the public gate, and the sweep
 * (workers/searchIndexSweep.ts) repairs what the live path missed.
 */
import { sql, type SQL } from "drizzle-orm";
import type { EnqueuedTaskPromise } from "meilisearch";
import { db } from "../db/connection.js";
import { getMeilisearchClient } from "../lib/meilisearch.js";
import { escapeMsFilter } from "../lib/meiliFilter.js";
import {
  SEARCHABLE_ADDRESS_KINDS,
  addressDocId,
  buildEventSearchDoc,
  isRetracted,
  searchAddressOf,
  searchDocId,
  type EventSearchDoc,
  type SearchableEvent,
} from "../lib/eventSearchDoc.js";
import {
  nowSeconds,
  parseAddress,
  passesCodeGate,
  publicGateSql,
  type AddressRef,
  type PublicEvent,
} from "./publicEvents.js";

export const eventsIndex = () => getMeilisearchClient().index<EventSearchDoc>("events");

/** What to wait for after a write: by default only that the engine took it. */
export type Settle = (task: EnqueuedTaskPromise) => Promise<unknown>;
const accepted: Settle = (task) => task;

/**
 * The events `where` finds in the relay's table that the index may stand for.
 * Unlike the readers in publicEvents.ts this throws when the database fails:
 * "could not look" must never be taken for "is not public", or a short outage
 * would empty the index.
 */
async function readPublic(where: SQL): Promise<PublicEvent[]> {
  const now = nowSeconds();
  const rows = (await db.execute(
    sql`SELECT e.id, e.pubkey, e.created_at, e.kind, e.tags, e.content, e.sig
        FROM relay.events e
        WHERE ${where} AND ${publicGateSql(now)}`,
  )) as unknown as PublicEvent[];
  return rows
    .map((row) => ({ ...row, created_at: Number(row.created_at) }))
    .filter((row) => passesCodeGate(row, now) && !isRetracted(row));
}

const list = (values: string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

/** The public events among `ids`, by id. */
export async function publicEventsById(ids: string[]): Promise<Map<string, PublicEvent>> {
  if (ids.length === 0) return new Map();
  const rows = await readPublic(sql`e.id IN (${list(ids)})`);
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * Work on one address runs strictly in turn. Bringing a document up to date is
 * read-then-write, and the ingester does not wait for one event before it
 * starts the next: without this, a slow read of an old version could be
 * written after the new one. The ingester and the sweep share one process, so
 * a chain in memory is enough.
 */
const tails = new Map<string, Promise<unknown>>();

function inTurn<T>(addresses: string[], work: () => Promise<T>): Promise<T> {
  const run = Promise.all(addresses.map((a) => tails.get(a))).then(work);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  for (const a of addresses) tails.set(a, settled);
  void settled.then(() => {
    for (const a of addresses) if (tails.get(a) === settled) tails.delete(a);
  });
  return run;
}

/**
 * Make the documents of these addresses say what the relay's table says now:
 * the current version if it is public, no document otherwise. It does not
 * matter which event led here, in what order they came, or how often this
 * runs. Returns how many documents were written and how many were asked away.
 */
export async function syncAddressDocs(
  addresses: string[],
  settle: Settle = accepted,
): Promise<{ written: number; removed: number }> {
  if (addresses.length === 0) return { written: 0, removed: 0 };
  return inTurn(addresses, async () => {
    const refs = addresses.map(parseAddress).filter((ref): ref is AddressRef => ref !== null);
    const tuples = sql.join(
      refs.map((r) => sql`(${r.kind}::int, ${r.pubkey}::text, ${r.d}::text)`),
      sql`, `,
    );
    const rows = refs.length === 0 ? [] : await readPublic(sql`(e.kind, e.pubkey, e.d_tag) IN (${tuples})`);
    const docs = rows.map(buildEventSearchDoc);
    const current = new Set(docs.map((doc) => doc.id));
    const gone = addresses.map(addressDocId).filter((id) => !current.has(id));
    if (docs.length > 0) await settle(eventsIndex().addDocuments(docs));
    if (gone.length > 0) await settle(eventsIndex().deleteDocuments(gone));
    return { written: docs.length, removed: gone.length };
  });
}

/** Index an event our relay has just stored. A new version of an address may
 *  also be one that is not public: it takes the version before it out. */
export async function indexEvent(event: SearchableEvent): Promise<void> {
  const address = searchAddressOf(event);
  if (address === null) await eventsIndex().addDocuments([buildEventSearchDoc(event)]);
  else await syncAddressDocs([address]);
}

/** Take the document that stands for `event` out. */
export async function dropEventDoc(event: Pick<SearchableEvent, "id" | "kind" | "pubkey" | "tags">): Promise<void> {
  await eventsIndex().deleteDocument(searchDocId(event));
}

/** Most of one author's address documents a deletion is matched against. */
const AUTHOR_DOCS_MAX = 1000;

/** `pubkey`'s documents that are keyed by address: which version of what is in
 *  the index. By the time a deletion arrives the relay has dropped the row, so
 *  only these still tie an address to the id of its event. */
export async function addressDocsOf(
  pubkey: string,
): Promise<Pick<EventSearchDoc, "event_id" | "address" | "created_at">[]> {
  const { hits } = await eventsIndex().search("", {
    filter: `pubkey = "${escapeMsFilter(pubkey)}" AND kind IN [${SEARCHABLE_ADDRESS_KINDS.join(", ")}]`,
    attributesToRetrieve: ["event_id", "address", "created_at"],
    limit: AUTHOR_DOCS_MAX,
  });
  return hits;
}
