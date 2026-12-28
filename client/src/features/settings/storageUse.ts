import { getCacheSize } from "@/lib/db/audioCache";
import { rowsOf } from "@/lib/db/eviction";

/** About how many bytes each kind of data takes, for all accounts together. */
export interface StorageUse {
  cache: number;
  account: number;
  music: number;
  drafts: number;
  ai: number;
}

const STORES = [
  "articleDrafts",
  "outbox",
  "user_state",
  "aiConversations",
  "aiMessages",
  "aiPendingWrites",
  "profiles",
  "events",
] as const;

function partOf(store: (typeof STORES)[number], row: object): keyof StorageUse {
  if (store === "events" || store === "profiles") return "cache";
  if (store === "articleDrafts" || store === "outbox") return "drafts";
  if (store !== "user_state") return "ai";
  return (row as { key: string }).key.includes(":draft:") ? "drafts" : "account";
}

/** Counts what the app keeps on this computer, and tells how far it is as it
 *  goes: a cache of many thousand posts takes a few seconds to read. */
export async function* measureStorage(): AsyncGenerator<StorageUse> {
  const use: StorageUse = { cache: 0, account: 0, music: await getCacheSize(), drafts: 0, ai: 0 };
  for (const store of STORES) {
    for await (const rows of rowsOf(store)) {
      for (const row of rows) use[partOf(store, row)] += JSON.stringify(row).length;
      yield { ...use };
    }
  }
}
