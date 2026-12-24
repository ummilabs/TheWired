import { afterEach, beforeEach, expect, it, vi } from "vitest";

const started: string[] = [];
const platform = { isTauri: false };
vi.mock("@/lib/platform", () => ({ get isTauri() { return platform.isTauri; } }));
vi.mock("@/lib/db/eviction", () => ({ startUpkeep: () => started.push("upkeep") }));
vi.mock("@/features/settings/backgroundStartup", () => ({ startBackgroundMode: () => started.push("background") }));

import { afterStart } from "../afterStart";

const persist = vi.fn(async () => true);
beforeEach(() => {
  started.length = 0;
  persist.mockClear();
  vi.stubGlobal("navigator", { ...navigator, storage: { persist } });
});
afterEach(() => vi.unstubAllGlobals());

// Asking to keep the data raises a prompt in some browsers.
it("in a browser: the cache upkeep, and no question about storage", () => {
  platform.isTauri = false;
  afterStart();
  expect(started).toEqual(["upkeep"]);
  expect(persist).not.toHaveBeenCalled();
});

it("in the desktop app: background mode too, and the webview is asked to keep the data", () => {
  platform.isTauri = true;
  afterStart();
  expect(started).toEqual(["upkeep", "background"]);
  expect(persist).toHaveBeenCalledTimes(1);
});
