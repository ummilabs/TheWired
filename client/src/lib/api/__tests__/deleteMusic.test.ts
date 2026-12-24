import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { setApiBaseUrl } from "../client";
import { deleteMusic } from "../deleteMusic";
import { buildAuthHeaders } from "../nip98";

vi.mock("../nip98", () => ({
  buildAuthHeaders: vi.fn().mockResolvedValue({ Authorization: "Nostr dGVzdA==" }),
}));

const BASE = "http://test-api.local";

describe("deleteMusic", () => {
  const PUBKEY = "c".repeat(64);
  const answer = (status: number, body: unknown = {}, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers });
  const fetching = () => vi.spyOn(globalThis, "fetch");
  const signed = vi.mocked(buildAuthHeaders);

  beforeEach(() => {
    setApiBaseUrl(BASE);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    signed.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("names the files to keep in the address it signs, and says whether the release was public", async () => {
    const fetched = fetching().mockResolvedValue(answer(200, { data: { deleted: true, wasPublic: true } }));
    const keep = ["1".repeat(64), "2".repeat(64)];
    expect(await deleteMusic("track", PUBKEY, "a song?", undefined, keep)).toBe(true);
    const url = `${BASE}/music/track/${PUBKEY}/a%20song%3F?keep=${keep.join(",")}`;
    expect(fetched.mock.calls.map(([to, init]) => [to, init?.method])).toEqual([[url, "DELETE"]]);
    expect(signed).toHaveBeenCalledWith(url, "DELETE", undefined);
  });

  it("counts a release that is already gone as deleted", async () => {
    fetching().mockResolvedValue(answer(404));
    expect(await deleteMusic("album", PUBKEY, "gone")).toBe(false);
  });

  it("waits its turn when it is one deletion too many, and signs again", async () => {
    const fetched = fetching()
      .mockResolvedValueOnce(answer(429, {}, { "Retry-After": "40" }))
      .mockResolvedValueOnce(answer(200, { data: { deleted: true, wasPublic: false } }));
    const done = deleteMusic("track", PUBKEY, "song");
    await vi.advanceTimersByTimeAsync(39_000);
    expect(fetched).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await done).toBe(false);
    expect(fetched).toHaveBeenCalledTimes(2);
    expect(signed).toHaveBeenCalledTimes(2);
  });

  it("fails when its turn does not come, and on any other answer", async () => {
    fetching().mockImplementation(async () => answer(429, {}, { "Retry-After": "60" }));
    const failed = expect(deleteMusic("track", PUBKEY, "song")).rejects.toThrow("429");
    await vi.advanceTimersByTimeAsync(180_000);
    await failed;
    fetching().mockResolvedValue(answer(500));
    await expect(deleteMusic("track", PUBKEY, "song")).rejects.toThrow("500");
  });
});
