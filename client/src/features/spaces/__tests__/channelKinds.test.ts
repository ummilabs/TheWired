import { describe, it, expect } from "vitest";
import {
  CHANNEL_KINDS,
  channelDisplayName,
  channelKind,
  channelKindLabel,
  channelKindName,
  channelKindSummary,
  describeChannel,
  isFeedChannel,
} from "../channelKinds";
import { SPACE_CHANNEL_ROUTES } from "../spaceChannelRoutes";

const MEMBERS = { name: "Night Shift", mode: "read-write" } as const;
const SOURCED = { name: "Headlines", mode: "read" } as const;

describe("channel kinds", () => {
  it("covers every channel type the app routes, rooms listed before feeds", () => {
    expect(CHANNEL_KINDS.map((k) => k.type).sort()).toEqual(Object.keys(SPACE_CHANNEL_ROUTES).sort());
    const groups = CHANNEL_KINDS.map((k) => k.group);
    expect(groups.lastIndexOf("room")).toBeLessThan(groups.indexOf("feed"));
  });

  it("a feed is exactly a type that is filled by author, a room one that is posted into", () => {
    for (const kind of CHANNEL_KINDS) {
      const byAuthor = SPACE_CHANNEL_ROUTES[kind.type].filterMode === "authors";
      expect(isFeedChannel(kind.type), kind.type).toBe(byAuthor);
    }
  });

  it("shows a type it does not know as chat", () => {
    expect(channelKind("forum").type).toBe("chat");
    expect(channelKind("constructor").type).toBe("chat");
  });

  it("keeps '#' for chat only", () => {
    expect(channelDisplayName({ type: "chat", label: "#general" })).toBe("#general");
    expect(channelDisplayName({ type: "notes", label: "#peeps-in-space" })).toBe("peeps-in-space");
    expect(channelDisplayName({ type: "voice", label: "#lounge" })).toBe("lounge");
    expect(channelDisplayName({ type: "music", label: "Shelf" })).toBe("Shelf");
    // A label that is nothing but '#' is still shown as something.
    expect(channelDisplayName({ type: "media", label: "#" })).toBe("#");
  });

  it("names the notes type for what it shows", () => {
    expect(channelKindName("notes")).toBe("Member feed");
    expect(channelKindName("notes", { sourced: true })).toBe("Posts");
    expect(channelKindLabel("notes")).toBe("Member feed");
    expect(channelKindLabel("notes", { sourced: true })).toBe("Posts feed");
    expect(channelKindLabel("media")).toBe("Media feed");
    expect(channelKindLabel("chat")).toBe("Chat");
    expect(channelKind("notes").defaultLabel).toBe("#member-feed");
  });

  it("says where a feed's content comes from", () => {
    expect(channelKindSummary("notes")).toBe("Public posts from people in this space");
    expect(channelKindSummary("notes", { sourced: true })).toBe("Public posts from this space's feed sources");
    expect(channelKindSummary("music", { feedMode: "curated" })).toBe("Tracks shared to this channel");
    expect(channelKindSummary("chat")).toBe("Messages between people in this space");
  });

  it("describes a channel in its header by the space it belongs to", () => {
    expect(describeChannel({ type: "chat" }, MEMBERS)).toBe("in Night Shift");
    expect(describeChannel({ type: "notes" }, MEMBERS)).toBe("Public posts from people in Night Shift");
    expect(describeChannel({ type: "notes" }, SOURCED)).toBe("Public posts from Headlines's feed sources");
    expect(describeChannel({ type: "music", feedMode: "curated" }, MEMBERS)).toBe(
      "Tracks shared to this channel in Night Shift",
    );
  });
});
