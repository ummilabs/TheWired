import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ stored: undefined as unknown }));
vi.mock("@/lib/db/userStateStore", () => ({
  getUserState: async () => db.stored,
  saveUserState: async (_key: string, value: unknown) => void (db.stored = value),
}));

import { loadFeedPrefs, saveFeedPrefs } from "../feedPrefsPersistence";

describe("the remembered feed source", () => {
  it("comes back as it was saved", async () => {
    await saveFeedPrefs({ source: "everything", showReplies: true, showReposts: false, hiddenPubkeys: [] });
    expect(await loadFeedPrefs()).toMatchObject({ source: "everything", showReplies: true });
  });

  it("is the default for prefs saved before there was a choice, or naming a source we do not have", async () => {
    db.stored = { showReplies: true };
    expect(await loadFeedPrefs()).toMatchObject({ source: "following", showReplies: true });
    db.stored = { source: "ranked", hiddenPubkeys: ["x"] };
    expect(await loadFeedPrefs()).toMatchObject({ source: "following", hiddenPubkeys: ["x"] });
  });
});
