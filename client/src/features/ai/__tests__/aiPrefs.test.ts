import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetAll, store } from "@/store";
import { setPrefs } from "@/store/slices/aiSlice";
import { DEFAULT_AI_PREFS, saveAIPrefs, type AIPrefs } from "../aiPrefs";
import { setDefaultModelPref } from "../aiPrefsActions";

const KEY = "thewired_ai_prefs";
const stored = () => JSON.parse(localStorage.getItem(KEY)!) as Partial<AIPrefs>;
const inUse = () => store.getState().ai.prefs;
const set = (change: Partial<AIPrefs>) => store.dispatch(setPrefs(saveAIPrefs(change)));

beforeEach(() => localStorage.setItem(KEY, JSON.stringify({ temperature: 1.1 })));
afterEach(() => vi.restoreAllMocks());

it("a setting that could not be stored outlives the next change, and is stored with it", () => {
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("no space left", "QuotaExceededError");
  });
  setDefaultModelPref("ollama", "qwen3");
  set({ showReasoning: false });
  const mine = { defaultProviderId: "ollama", defaultModel: "qwen3", showReasoning: false };
  expect(inUse()).toEqual({ ...DEFAULT_AI_PREFS, ...mine, temperature: 1.1 });
  // The settings are the computer's, so the next account has them as well.
  store.dispatch(resetAll());
  expect(inUse()).toMatchObject(mine);

  full.mockRestore();
  set({ enableTools: false });
  expect(stored()).toMatchObject({ ...mine, temperature: 1.1, enableTools: false });

  // From then on only what is stored counts: another window may change it.
  localStorage.setItem(KEY, JSON.stringify({ defaultProviderId: "cloud", defaultModel: "big" }));
  set({ enableTools: true });
  expect(inUse()).toMatchObject({ defaultProviderId: "cloud", defaultModel: "big", showReasoning: true });
});

it.each(["{", "7", "null", '"text"'])("a damaged entry reads as the defaults: %s", (damaged) => {
  localStorage.setItem(KEY, damaged);
  store.dispatch(resetAll());
  expect(inUse()).toMatchObject(DEFAULT_AI_PREFS);
  set({ showReasoning: false });
  expect(stored()).toMatchObject({ ...DEFAULT_AI_PREFS, showReasoning: false });
});
