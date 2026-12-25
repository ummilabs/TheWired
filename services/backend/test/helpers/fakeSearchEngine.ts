/**
 * An in-memory Meilisearch for tests that check what ends up in an index. In
 * a test file:
 *
 *   vi.mock("../../src/lib/meilisearch.js", async () =>
 *     (await import("../helpers/fakeSearchEngine.js")).meilisearchMock);
 *
 * It behaves like the real one where the backend relies on it: documents are
 * listed by an internal number, a new document takes the lowest number that is
 * free, and a write is a task that can be waited for. Tasks apply at once. A
 * search returns documents in that same order, and matches when every word of
 * the query is in one of the document's text fields. Punctuation separates
 * words, so a query of nothing else matches every document. A query with half
 * of a character in it is refused.
 */
export type Doc = Record<string, unknown> & { id: string };

type Clause = (doc: Doc) => boolean;

/** `field = "text"`, `field = 12`, `field = true`, `NOT` before one of them, and
 *  `field IN [..]`, joined by AND. */
function parseFilter(filter: string | undefined): Clause {
  if (!filter) return () => true;
  const value = (raw: string): unknown => {
    const text = raw.trim();
    if (text.startsWith('"')) return text.slice(1, -1).replace(/\\(.)/g, "$1");
    return text === "true" ? true : text === "false" ? false : Number(text);
  };
  const clauses = filter.split(" AND ").map((clause): Clause => {
    const one = clause.match(/^(NOT )?(\w+) = (.+)$/);
    if (one) return (doc) => (doc[one[2]] === value(one[3])) === !one[1];
    const many = clause.match(/^(\w+) IN \[(.*)\]$/);
    if (many) {
      const wanted = many[2].split(",").map(value);
      return (doc) => wanted.includes(doc[many[1]]);
    }
    throw new Error(`fake search engine: unsupported filter clause ${clause}`);
  });
  return (doc) => clauses.every((matches) => matches(doc));
}

export class FakeIndex {
  private slots: (Doc | undefined)[] = [];
  /** Calls that changed something, in order. */
  writes: { op: "add" | "delete"; ids: string[] }[] = [];
  searches: { q: string; opts: Record<string, unknown> }[] = [];
  /** Set to make the next writes end as a failed task. */
  failTasks = false;

  constructor(private readonly primaryKey: string) {}

  docs(): Doc[] {
    return this.slots.filter((doc): doc is Doc => doc !== undefined);
  }
  has(id: string): boolean {
    return this.docs().some((doc) => doc[this.primaryKey] === id);
  }
  get(id: string): Doc | undefined {
    return this.docs().find((doc) => doc[this.primaryKey] === id);
  }

  private task(op: "add" | "delete", ids: string[], apply: () => void) {
    this.writes.push({ op, ids });
    const failed = this.failTasks;
    if (!failed) apply();
    return Object.assign(Promise.resolve({ taskUid: this.writes.length }), {
      waitTask: async () => (failed ? { status: "failed", error: { message: "no space left" } } : { status: "succeeded" }),
    });
  }

  addDocuments = (batch: Doc[]) =>
    this.task("add", batch.map((d) => d[this.primaryKey] as string), () => {
      for (const doc of batch) {
        const same = this.slots.findIndex((held) => held?.[this.primaryKey] === doc[this.primaryKey]);
        const free = this.slots.findIndex((held) => held === undefined);
        this.slots[same !== -1 ? same : free !== -1 ? free : this.slots.length] = { ...doc };
      }
    });
  deleteDocuments = (what: string[] | { filter: string }) => {
    const matches = Array.isArray(what)
      ? (doc: Doc) => what.includes(doc[this.primaryKey] as string)
      : parseFilter(what.filter);
    return this.task("delete", Array.isArray(what) ? what : [what.filter], () => {
      this.slots = this.slots.map((doc) => (doc && matches(doc) ? undefined : doc));
    });
  };
  deleteDocument = (id: string) => this.deleteDocuments([id]);

  getDocument = async (id: string) => {
    const doc = this.get(id);
    if (!doc) throw Object.assign(new Error("document_not_found"), { code: "document_not_found" });
    return doc;
  };
  getDocuments = async (opts: { offset?: number; limit?: number; fields?: string[] } = {}) => {
    const { offset = 0, limit = 20, fields } = opts;
    const page = this.docs().slice(offset, offset + limit);
    const results = page.map((doc) =>
      fields ? Object.fromEntries(fields.filter((f) => f in doc).map((f) => [f, doc[f]])) : doc,
    );
    return { results, offset, limit, total: this.docs().length };
  };
  search = async (q: string, opts: { filter?: string; offset?: number; limit?: number } = {}) => {
    this.searches.push({ q, opts });
    if (!q.isWellFormed()) throw new Error("malformed_payload: lone leading surrogate in hex escape");
    const words = q.toLowerCase().split(/[\p{P}\p{Z}\s]+/u).filter(Boolean);
    const matches = parseFilter(opts.filter);
    const hits = this.docs().filter((doc) => {
      const text = JSON.stringify(doc).toLowerCase();
      return matches(doc) && words.every((word) => text.includes(word));
    });
    const { offset = 0, limit = 20 } = opts;
    return { hits: hits.slice(offset, offset + limit), estimatedTotalHits: hits.length };
  };
}

class FakeEngine {
  private indexes = new Map<string, FakeIndex>();
  index = (name: string): FakeIndex => {
    let held = this.indexes.get(name);
    if (!held) {
      held = new FakeIndex(name === "profiles" ? "pubkey" : "id");
      this.indexes.set(name, held);
    }
    return held;
  };
  reset() {
    this.indexes.clear();
  }
}

export const searchEngine = new FakeEngine();
export const meilisearchMock = { getMeilisearchClient: () => searchEngine };
