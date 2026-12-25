import { describe, it, expect, vi, beforeEach } from "vitest";

const api = vi.hoisted(() => vi.fn());
vi.mock("../client", () => ({ api }));

import { fetchVoiceToken } from "../voice";

beforeEach(() => {
  api.mockReset().mockResolvedValue({ data: { token: "t", url: "wss://sfu", roomName: "s:c" } });
});

describe("fetchVoiceToken", () => {
  // An older app next to us shows no name for `<pubkey>:<device>` and sends it no
  // key, which is silence both ways. docs/VOICE_CONTRACT.md lists what has to be
  // true before this changes.
  it("does not ask for a device identity yet", async () => {
    await fetchVoiceToken("s", "c");
    expect(api).toHaveBeenCalledWith("/voice/token", {
      method: "POST",
      body: { spaceId: "s", channelId: "c", supportsE2EE: true },
    });
  });
});
