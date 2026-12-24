import { describe, it, expect } from "vitest";
import type { InAppNotification } from "@/store/slices/notificationSlice";
import { describeNotification, leadActor, nameOrKey } from "../notificationText";

function n(overrides: Partial<InAppNotification>): InAppNotification {
  return { id: "x", type: "reply", title: "stored", body: "the text", timestamp: 1, ...overrides };
}

describe("describeNotification", () => {
  it.each<[Partial<InAppNotification>, string, string]>([
    [{ type: "reply" }, "Ada replied to you", "the text"],
    [{ type: "reply", count: 3 }, "3 replies to your note", "Ada: the text"],
    [{ type: "mention", noteId: "n" }, "Ada mentioned you", "the text"],
    [{ type: "reaction", detail: "+" }, "Ada liked your note", "the text"],
    [{ type: "reaction", detail: "🔥" }, "Ada reacted 🔥", "the text"],
    [{ type: "reaction", count: 2 }, "Ada and 1 other reacted to your note", "the text"],
    [{ type: "reaction", count: 4 }, "Ada and 3 others reacted to your note", "the text"],
    [{ type: "repost" }, "Ada reposted your note", "the text"],
    [{ type: "post" }, "Ada posted", "the text"],
    [{ type: "post", count: 2 }, "Ada posted 2 notes", "the text"],
    [{ type: "release", detail: "project" }, "Ada released a new project", "the text"],
    [{ type: "release" }, "Ada released a new track", "the text"],
    [{ type: "thread_reply" }, "Ada replied in a thread you follow", "the text"],
    [{ type: "thread_reply", count: 5 }, "5 new replies in a thread you follow", "Ada: the text"],
    [{ type: "zap", detail: "2,100" }, "Ada zapped you 2,100 sats", "the text"],
    [{ type: "friend_request", actionType: "accept_friend" }, "Ada sent you a friend request", "the text"],
    [{ type: "friend_request", actionType: "accept_friend", count: 2 }, "Ada sent you a friend request", "the text"],
    [{ type: "friend_request" }, "Ada accepted your friend request", ""],
    [{ type: "chat", groupKey: "chat:s:c", detail: "#general" }, "Ada in #general", "the text"],
    [{ type: "chat", groupKey: "chat:s:c", detail: "#general", count: 3 }, "3 new messages in #general", "Ada: the text"],
    [{ type: "space_post", detail: "Neon", count: 2 }, "2 new posts in Neon", "Ada: the text"],
    [{ type: "reply", count: 3, body: "" }, "3 replies to your note", ""],
    [{ type: "thread_reply", count: 5, body: "" }, "5 new replies in a thread you follow", ""],
    [{ type: "chat", groupKey: "chat:s:c", detail: "#general", count: 3, body: "" }, "3 new messages in #general", ""],
    [{ type: "space_post", detail: "Neon", count: 2, body: "" }, "2 new posts in Neon", ""],
  ])("%o reads %s", (overrides, title, body) => {
    expect(describeNotification(n(overrides), "Ada")).toEqual({ title, body });
  });

  it("keeps the stored words of kinds raised before (DMs, chat mentions, the zap-sent toast)", () => {
    expect(describeNotification(n({ type: "dm" }), "Ada")).toEqual({ title: "stored", body: "the text" });
    expect(describeNotification(n({ type: "mention" }), "Ada")).toEqual({ title: "stored", body: "the text" });
    expect(describeNotification(n({ type: "zap", ephemeral: true }), "Ada")).toEqual({ title: "stored", body: "the text" });
    expect(describeNotification(n({ type: "chat" }), "Ada")).toEqual({ title: "stored", body: "the text" });
  });
});

describe("nameOrKey / leadActor", () => {
  it("falls back to a short npub", () => {
    const key = "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d";
    expect(nameOrKey("Ada", key)).toBe("Ada");
    expect(nameOrKey(undefined, key)).toBe("npub180cvv…h6w6");
    expect(nameOrKey(undefined, "not-a-key")).toBe("not-a-ke…");
    expect(nameOrKey(undefined, undefined)).toBe("Someone");
  });

  it("leads with the newest actor of a group", () => {
    expect(leadActor(n({ actorPubkey: "old", actors: ["new", "old"] }))).toBe("new");
    expect(leadActor(n({ actorPubkey: "only" }))).toBe("only");
  });
});
