import { beforeEach, expect, it, vi } from "vitest";
import type { NostrEvent } from "@/types/nostr";

vi.mock("@/lib/nostr/loginFlow", () => ({ getSigner: () => null, getSignerTimeoutMs: () => 1_000 }));

import { store } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { putEvents } from "@/lib/db/eventStore";
import { addLocalEventId } from "@/lib/db/musicStore";
import { hydrateMusicFromCache } from "../music";

const ME = "a".repeat(64);
const release = (kind: number, d: string, tags: string[][] = []): NostrEvent => ({
  id: `${kind}-${d}`, pubkey: ME, kind, created_at: 1_700_000_000, content: "", sig: "",
  tags: [["d", d], ["title", d], ...tags],
});

beforeEach(() => void store.dispatch(login({ pubkey: ME, signerType: "nip07" })));

it("a release that was only saved here is a draft after a restart, whether or not it says so", async () => {
  const old = [release(31683, "old-draft"), release(33123, "old-draft")];
  await putEvents([...old, release(31683, "draft", [["visibility", "local"]]), release(31683, "out")]);
  for (const { id } of old) await addLocalEventId(id);
  await hydrateMusicFromCache(ME);
  const { tracks, albums } = store.getState().music;
  expect([...Object.values(tracks), ...Object.values(albums)].map((r) => [r.eventId, r.visibility]).sort()).toEqual([
    ["31683-draft", "local"],
    ["31683-old-draft", "local"],
    ["31683-out", "public"],
    ["33123-old-draft", "local"],
  ]);
});
