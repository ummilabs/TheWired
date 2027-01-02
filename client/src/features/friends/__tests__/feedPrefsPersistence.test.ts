import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ stored: undefined as unknown }));
vi.mock("@/lib/db/userStateStore", () => ({
  getUserState: async () => db.stored,
  saveUserState: async (_key: string, value: unknown) => void (db.stored = value),
}));

import { loadFeedPrefs, saveFeedPrefs } from "../feedPrefsPersistence";

describe("the remembered feed source", () => {
  it("comes back as it was saved", async () => {
    await saveFeedPrefs({ source: "everything", order: "top-7d", showReplies: true, showReposts: false, hiddenPubkeys: [] });
    expect(await loadFeedPrefs()).toMatchObject({ source: "everything", order: "top-7d", showReplies: true });
  });

  it("is the default for prefs saved before there was a choice, or naming a source we do not have", async () => {
    db.stored = { showReplies: true };
    expect(await loadFeedPrefs()).toMatchObject({ source: "following", showReplies: true });
    db.stored = { source: "ranked", hiddenPubkeys: ["x"] };
    expect(await loadFeedPrefs()).toMatchObject({ source: "following", hiddenPubkeys: ["x"] });
  });

  it("has its order, newest first for prefs without one or with one we do not have", async () => {
    db.stored = { source: "everything" };
    expect(await loadFeedPrefs()).toMatchObject({ source: "everything", order: "live" });
    db.stored = { source: "everything", order: "top-1y" };
    expect(await loadFeedPrefs()).toMatchObject({ source: "everything", order: "live" });
  });
});
