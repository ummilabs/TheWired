import { describe, it, expect, beforeEach } from "vitest";
import { noteSeenOn, resetSeenOn, seenOnRelay } from "../seenOn";

/**
 * A copied link names the first public relay a post came from. A relay that
 * could never go into a link (ws://, private, a URL with a path or query)
 * doesn't take that place, so a later public delivery still counts.
 */

const NOTE = { id: "e".repeat(64), kind: 1 };

beforeEach(() => resetSeenOn());

describe("seenOn", () => {
  it("records the first public relay in its hint form", () => {
    noteSeenOn(NOTE, "wss://Relay.Damus.IO/");
    noteSeenOn(NOTE, "wss://nos.lol");
    expect(seenOnRelay(NOTE.id)).toBe("wss://relay.damus.io");
  });

  it("skips relays that can't go into a link", () => {
    noteSeenOn(NOTE, "ws://localhost:7787");
    noteSeenOn(NOTE, "wss://192.168.1.4");
    noteSeenOn(NOTE, "wss://filter.example.com/npub1abc?broadcast=true");
    noteSeenOn(NOTE, "resolve");
    expect(seenOnRelay(NOTE.id)).toBeUndefined();
    noteSeenOn(NOTE, "wss://nos.lol/");
    expect(seenOnRelay(NOTE.id)).toBe("wss://nos.lol");
  });

  it("keeps only kinds people share as posts", () => {
    noteSeenOn({ id: "d".repeat(64), kind: 7 }, "wss://nos.lol");
    expect(seenOnRelay("d".repeat(64))).toBeUndefined();
  });
});
