import { vi } from "vitest";
import { db } from "../../src/db/connection.js";

type Unsafe = (query: string, ...rest: unknown[]) => unknown;

/**
 * Run `work` with its `nth` query (from 1) failing in the database, and return
 * what it answered and how many queries it made. With 0 none fails.
 */
export async function withFailingQuery<T>(nth: number, work: () => Promise<T>): Promise<{ result: T; queries: number }> {
  // What drizzle sends every statement through, whether `select` or `execute`.
  const client = (db as unknown as { $client: { unsafe: Unsafe } }).$client;
  const unsafe = client.unsafe.bind(client);
  let queries = 0;
  const spy = vi.spyOn(client, "unsafe").mockImplementation((query, ...rest) => {
    queries += 1;
    return queries === nth ? unsafe("SELECT 1 / 0") : unsafe(query, ...rest);
  });
  try {
    return { result: await work(), queries };
  } finally {
    spy.mockRestore();
  }
}
