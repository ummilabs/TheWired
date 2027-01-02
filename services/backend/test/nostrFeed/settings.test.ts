import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SEEDS } from "../../src/lib/nostrFeed/params.js";
import { readFeedSettings } from "../../src/workers/nostrFeed/settings.js";

beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith("NOSTR_FEED")) vi.stubEnv(name, undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("readFeedSettings", () => {
  it("has a choice for everything, and no model", () => {
    const s = readFeedSettings();
    expect(s).toMatchObject({ noteRelays: ["wss://nos.lol"], actRelays: ["wss://relay.primal.net"], seeds: DEFAULT_SEEDS, modelKey: "", modelDailyUsd: 0.25 });
    expect(s.graphRelays.length).toBeGreaterThan(1);
  });

  it("takes an empty value for none, as compose passes it", () => {
    for (const name of ["NOTE_RELAYS", "ACT_RELAYS", "GRAPH_RELAYS", "SEEDS", "MODEL_DAILY_USD"]) vi.stubEnv(`NOSTR_FEED_${name}`, "");
    expect(readFeedSettings()).toMatchObject({ noteRelays: ["wss://nos.lol"], seeds: DEFAULT_SEEDS, modelDailyUsd: 0.25 });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("drops what is no relay or no key, and says so", () => {
    vi.stubEnv("NOSTR_FEED_NOTE_RELAYS", " wss://a.example/ , https://b.example, wss://a.example,,");
    vi.stubEnv("NOSTR_FEED_SEEDS", `npub1abc,${"A".repeat(64)}`);
    expect(readFeedSettings()).toMatchObject({ noteRelays: ["wss://a.example"], seeds: ["a".repeat(64)] });
    expect(console.warn).toHaveBeenCalledTimes(2);
  });

  it.each([["0", 0], ["-1", 0], ["a lot", 0], ["Infinity", 0], ["1.5", 1.5]])("spends %s dollars as %d", (value, dollars) => {
    vi.stubEnv("NOSTR_FEED_MODEL_DAILY_USD", value);
    expect(readFeedSettings().modelDailyUsd).toBe(dollars);
  });
});
