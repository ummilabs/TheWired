/** The Members panel changes the newest published events, wherever they are
 *  held, and sends each one where it already lives. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NostrEvent, UnsignedEvent } from "@/types/nostr";

const h = vi.hoisted(() => ({
  latest: {} as Record<string, unknown>,
  published: [] as { event: { kind: number; tags: string[][] }; relays?: string[] }[],
  failOn: "" as string,
}));
vi.mock("../listenRequests", () => ({
  listenRequestActions: { latestOwnEvent: async (_state: unknown, ref: string) => h.latest[ref] ?? null },
}));
vi.mock("@/lib/nostr/publish", () => ({
  signAndPublish: async (event: UnsignedEvent, relays?: string[]) => {
    if (event.tags.some((t) => t[0] === "d" && t[1] === h.failOn)) throw new Error("Signing was cancelled.");
    h.published.push({ event, relays });
    return event;
  },
}));
vi.mock("../spacePublish", () => ({
  spacePublishRelaysForAll: async (ids: string[]) => (ids.length > 0 ? ids.map((id) => `wss://${id}.example`) : undefined),
}));

import { store, resetAll } from "@/store";
import { login } from "@/store/slices/identitySlice";
import { makeAlbum } from "@/__tests__/fixtures/music";
import { addProjectMember, removeProjectMember } from "../projectMembers";

const ME = "a".repeat(64);
const FRIEND = "b".repeat(64);
const SOMEONE = "c".repeat(64);

function put(kind: number, d: string, ...tags: string[][]): void {
  const event: NostrEvent = { id: d, pubkey: ME, created_at: 1000, kind, tags: [["d", d], ...tags], content: "", sig: "" };
  h.latest[`${kind}:${ME}:${d}`] = event;
}
const names = () => h.published.map((p) => p.event.tags.find((t) => t[0] === "d")?.[1]);

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: ME, signerType: "tauri_keystore" }));
  h.latest = {};
  h.published = [];
  h.failOn = "";
});

describe("the members of a project", () => {
  // What the app parsed is out of date on purpose: the published event counts.
  const album = makeAlbum(ME, "lp", { visibility: "space", spaceIds: ["old"] });

  it("sends the new versions to the spaces the published events are in", async () => {
    put(33123, "lp", ["h", "one"], ["h", "two"], ["a", `31683:${ME}:song`], ["a", `31683:${SOMEONE}:theirs`]);
    put(31683, "song", ["visibility", "private"]);
    await addProjectMember(album, FRIEND);

    expect(names()).toEqual(["song", "lp"]);
    expect(h.published[0].relays).toBeUndefined(); // private: the publish step decides
    expect(h.published[1].relays).toEqual(["wss://one.example", "wss://two.example"]);
    for (const { event } of h.published) expect(event.tags).toContainEqual(["p", FRIEND, "", "collaborator"]);
  });

  it("leaves someone listed when taking them off stopped halfway, so it can be repeated", async () => {
    put(33123, "lp", ["h", "one"], ["p", FRIEND, "", "collaborator"], ["a", `31683:${ME}:song`]);
    put(31683, "song", ["h", "one"], ["p", FRIEND, "", "collaborator"]);
    h.failOn = "song";
    await expect(removeProjectMember(album, FRIEND)).rejects.toThrow("Signing was cancelled.");
    expect(names()).toEqual([]);

    h.failOn = "";
    await removeProjectMember(album, FRIEND);
    expect(names()).toEqual(["song", "lp"]);
  });

  it("publishes nothing when the project can't be loaded, or isn't mine", async () => {
    await expect(addProjectMember(album, FRIEND)).rejects.toThrow(/Couldn't load this project/);
    await expect(addProjectMember(makeAlbum(SOMEONE, "lp"), FRIEND)).rejects.toThrow(/Only the owner/);
    expect(h.published).toEqual([]);
  });
});
