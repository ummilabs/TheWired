import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  filesBlock,
  myRights,
  offersPosting,
  postingBlock,
  postRefusal,
  reactionsBlock,
  slowModeEnd,
  slowModeFor,
  slowModeLine,
  type LimitedChannel,
  type MyRights,
} from "../postingLimits";

const MEMBER = ["SEND_MESSAGES", "ATTACH_FILES", "ADD_REACTIONS"];
const channel = (over: Partial<LimitedChannel> = {}): LimitedChannel => ({
  id: "general",
  adminOnly: false,
  slowModeSeconds: 0,
  ...over,
});
const member = (over: Partial<MyRights> = {}): MyRights => ({ isAdmin: false, space: MEMBER, channels: {}, ...over });
const here = (allow: string[], deny: string[]) => ({ channels: { general: { allow, deny } } });

describe("myRights", () => {
  it("is unknown until the server answered", () => {
    expect(myRights(undefined, undefined, undefined)).toBeNull();
  });

  it("takes an empty answer from an older server as none, and from a newer one as no rights", () => {
    expect(myRights([], {}, undefined)).toBeNull();
    expect(myRights([], {}, false)).toEqual({ isAdmin: false, space: [], channels: {} });
  });

  it("goes by the server's word on who is an admin, and guesses only without it", () => {
    expect(myRights(["MANAGE_ROLES"], {}, undefined)?.isAdmin).toBe(true);
    expect(myRights(["MANAGE_ROLES"], {}, false)?.isAdmin).toBe(false);
    expect(myRights([], {}, true)?.isAdmin).toBe(true);
  });
});

describe("what a channel takes from me", () => {
  it("is everything, with the usual rights and no settings", () => {
    const rights = member();
    expect(postingBlock(rights, channel())).toBeNull();
    expect(filesBlock(rights, channel())).toBeNull();
    expect(reactionsBlock(rights, channel())).toBeNull();
    expect(slowModeFor(rights, channel())).toBe(0);
  });

  it("is nothing but reactions where only admins post", () => {
    expect(postingBlock(member(), channel({ adminOnly: true }))).toBe("Only admins can post in this channel.");
    expect(reactionsBlock(member(), channel({ adminOnly: true }))).toBeNull();
  });

  it("follows the role, and the channel where it differs", () => {
    const silent = member({ space: [] });
    expect(postingBlock(silent, channel())).toBe("Your role can't send messages here.");
    expect(filesBlock(silent, channel())).toBe("Your role can't attach files here.");
    expect(reactionsBlock(silent, channel())).toBe("Your role can't add reactions here.");

    expect(postingBlock(member(here([], ["SEND_MESSAGES"])), channel())).toBe("Your role can't send messages here.");
    expect(postingBlock(member(here([], ["SEND_MESSAGES"])), channel({ id: "other" }))).toBeNull();
    expect(postingBlock(member({ space: [], ...here(["SEND_MESSAGES"], []) }), channel())).toBeNull();
  });

  it("is never limited for an admin", () => {
    const admin = member({ isAdmin: true, space: [], ...here([], [...MEMBER, "MANAGE_MESSAGES"]) });
    const strict = channel({ adminOnly: true, slowModeSeconds: 60 });
    expect(postingBlock(admin, strict)).toBeNull();
    expect(filesBlock(admin, strict)).toBeNull();
    expect(reactionsBlock(admin, strict)).toBeNull();
    expect(slowModeFor(admin, strict)).toBe(0);
  });

  it("isn't limited by rights we don't know: the relay decides", () => {
    expect(postingBlock(null, channel({ adminOnly: true }))).toBeNull();
    expect(slowModeFor(null, channel({ slowModeSeconds: 60 }))).toBe(0);
    // A list that offers channels to pick from is more careful.
    expect(offersPosting(null, channel({ adminOnly: true }))).toBe(false);
    expect(offersPosting(null, channel())).toBe(true);
  });

  it("is slowed for everyone but who may delete messages there", () => {
    const slow = channel({ slowModeSeconds: 30 });
    expect(slowModeFor(member(), slow)).toBe(30);
    expect(slowModeFor(member({ space: [...MEMBER, "MANAGE_MESSAGES"] }), slow)).toBe(0);
    expect(slowModeFor(member(here(["MANAGE_MESSAGES"], [])), slow)).toBe(0);
    expect(slowModeFor(member({ space: ["MANAGE_MESSAGES"], ...here([], ["MANAGE_MESSAGES"]) }), slow)).toBe(30);
  });
});

describe("saying why, and until when", () => {
  const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
  const soon = NOW / 1000 + 9;
  beforeEach(() => vi.useFakeTimers({ now: NOW }));
  afterEach(() => vi.useRealTimers());

  it("counts seconds while that is easy to read, then names the time", () => {
    expect(slowModeLine(NOW + 1_000)).toBe("Slow mode is on. You can post again in 1 second.");
    expect(slowModeLine(NOW + 1_001)).toBe("Slow mode is on. You can post again in 2 seconds.");
    expect(slowModeLine(NOW + 119_000)).toBe("Slow mode is on. You can post again in 119 seconds.");
    expect(slowModeLine(NOW + 600_000)).toMatch(/^Slow mode is on\. You can post again at \d{1,2}:\d{2}/);
    expect(slowModeLine(NOW - 5_000)).toBe("Slow mode is on. You can post again in 1 second.");
  });

  it("reads the end out of the relay's refusal", () => {
    const refusal = `restricted: slow mode is on in this channel, you can post again in 9 seconds, at ${soon}`;
    expect(slowModeEnd(refusal)).toBe(soon);
    expect(postRefusal(refusal)).toBe("Slow mode is on. You can post again in 9 seconds.");
    expect(slowModeEnd(`restricted: you are muted in this space until ${soon}`)).toBeNull();
  });

  it("puts every refusal in a sentence", () => {
    expect(postRefusal("restricted: only admins can post in this channel")).toBe("Only admins can post in this channel.");
    expect(postRefusal("restricted: your role can't attach files here")).toBe("Your role can't attach files here.");
    expect(postRefusal("restricted: you can't post in this channel")).toBe("You can't post in this channel.");
    expect(postRefusal(`restricted: you are muted in this space until ${soon}`)).toMatch(/^You're muted in this space until .+\.$/);
    expect(postRefusal("auth-required: not a member of this group")).toBe("You're not a member of this space.");
    expect(postRefusal("auth-required: not a member of this group (banned)")).toBe("You're banned from this space.");
    expect(postRefusal("blocked: this account is suspended on this relay")).toBe("This account is suspended on this relay.");
    expect(postRefusal("")).toBe("The space's relay refused this.");
  });
});
