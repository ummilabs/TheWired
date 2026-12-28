import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";

const chunk = vi.hoisted(() => ({ loads: 0, missing: false }));
vi.mock("../AIProvider", () => {
  chunk.loads += 1;
  return {
    get AIProvider() {
      if (chunk.missing) throw new TypeError("Failed to fetch dynamically imported module: /assets/AIProvider.js");
      return () => <p>provider</p>;
    },
  };
});

import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { setFeatureEnabled, FEATURE_AI } from "@/store/slices/featuresSlice";

type Store = ReturnType<typeof renderWithProviders>["store"];
const turnAI = (store: Store, enabled: boolean) =>
  act(async () => {
    store.dispatch(setFeatureEnabled({ feature: FEATURE_AI, enabled }));
  });

/** A freshly started app: AI has not been on yet. */
async function freshAIRoot() {
  vi.resetModules();
  return (await import("../AIRoot")).AIRoot;
}

beforeEach(() => {
  chunk.loads = 0;
  chunk.missing = false;
});

describe("AIRoot", () => {
  it("loads nothing while AI has never been on", async () => {
    const AIRoot = await freshAIRoot();
    renderWithProviders(<AIRoot />);
    await act(async () => {});
    expect(chunk.loads).toBe(0);
    expect(screen.queryByText("provider")).toBeNull();
  });

  it("keeps the provider when AI is turned off, so that it can put the keys and the engine away", async () => {
    const AIRoot = await freshAIRoot();
    const { store } = renderWithProviders(<AIRoot />);
    await turnAI(store, true);
    expect(await screen.findByText("provider")).toBeInTheDocument();

    await turnAI(store, false);
    expect(screen.getByText("provider")).toBeInTheDocument();
  });

  it("brings it back for the next account, with AI or without", async () => {
    const AIRoot = await freshAIRoot();
    const first = renderWithProviders(<AIRoot />);
    await turnAI(first.store, true);
    await screen.findByText("provider");
    // Logging out takes the shell away, and this with it.
    first.unmount();

    renderWithProviders(<AIRoot />);
    expect(await screen.findByText("provider")).toBeInTheDocument();
  });

  it("says so when it did not load, for as long as AI is on", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    chunk.missing = true;
    const AIRoot = await freshAIRoot();
    const { store } = renderWithProviders(<AIRoot />);
    await turnAI(store, true);
    expect(await screen.findByRole("alert")).toHaveTextContent("The AI assistant didn't load.");
    expect(screen.getByRole("button", { name: "Reload app" })).toBeInTheDocument();

    await turnAI(store, false);
    expect(screen.queryByRole("alert")).toBeNull();

    await turnAI(store, true);
    chunk.missing = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("provider")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    vi.restoreAllMocks();
  });
});
