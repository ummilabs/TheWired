import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";

vi.mock("@/features/ai/engine/llmManager", () => ({
  upsertProvider: vi.fn(),
  removeProvider: vi.fn(),
  testProvider: vi.fn(),
  detectAndAddLocalEngines: vi.fn(async () => 0),
}));

import { AISettingsTab } from "../AISettingsTab";

const KEY = "thewired_ai_prefs";
const mine = {
  showReasoning: false,
  showTokenStats: true,
  enableTools: false,
  systemPrompt: "Short answers.",
  temperature: 0.3,
  defaultProviderId: "ollama",
  defaultModel: "llama3.2",
};
const stored = () => JSON.parse(localStorage.getItem(KEY) ?? "{}");

beforeEach(() => localStorage.setItem(KEY, JSON.stringify(mine)));

// `AIProvider` is not mounted in any of these: its chunk may have failed to load.
describe("AISettingsTab: what the person had set", () => {
  it("is what the tab shows", () => {
    renderWithProviders(<AISettingsTab />);
    expect(screen.getByRole("switch", { name: "Show token usage" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Let the AI use tools" })).not.toBeChecked();
    expect(screen.getByDisplayValue("Short answers.")).toBeInTheDocument();
  });

  it("stays when another setting is changed", () => {
    renderWithProviders(<AISettingsTab />);
    fireEvent.click(screen.getByRole("switch", { name: "Show reasoning" }));
    expect(stored()).toEqual({ ...mine, showReasoning: true });
    fireEvent.click(screen.getByRole("switch", { name: "Let the AI search the web" }));
    expect(stored()).toEqual({ ...mine, showReasoning: true, webSearchEnabled: true });
    fireEvent.change(screen.getByDisplayValue("Short answers."), { target: { value: "Be brief." } });
    expect(stored()).toEqual({
      ...mine,
      showReasoning: true,
      webSearchEnabled: true,
      systemPrompt: "Be brief.",
    });
  });

  it("stays when another window changed it after this one had read it", () => {
    renderWithProviders(<AISettingsTab />);
    localStorage.setItem(KEY, JSON.stringify({ ...mine, temperature: 1.1 }));
    fireEvent.click(screen.getByRole("switch", { name: "Show reasoning" }));
    expect(stored()).toEqual({ ...mine, temperature: 1.1, showReasoning: true });
  });
});
