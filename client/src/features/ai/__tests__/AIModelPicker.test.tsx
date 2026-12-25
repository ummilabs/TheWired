import { beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { resetAll, store } from "@/store";
import { patchProviderStatus, setPrefs, upsertProviderConfig } from "@/store/slices/aiSlice";
import { AIModelPicker } from "../AIModelPicker";
import { DEFAULT_AI_PREFS } from "../aiPrefs";

beforeEach(() => {
  store.dispatch(resetAll());
  store.dispatch(
    upsertProviderConfig({
      id: "ollama",
      kind: "openai-compat",
      label: "Ollama",
      baseUrl: "http://localhost:11434/v1",
      keyRequired: false,
    }),
  );
  store.dispatch(
    patchProviderStatus({
      providerId: "ollama",
      patch: { status: "connected", models: ["one", "two", "three", "four"].map((id) => ({ id })) },
    }),
  );
  store.dispatch(setPrefs({ ...DEFAULT_AI_PREFS, defaultProviderId: "ollama", defaultModel: "three" }));
});

describe("the model picker with the keyboard", () => {
  const option = (name: string) => screen.getByRole("option", { name });

  it("opens on the model in use, moves with the arrows, and Enter picks", async () => {
    const user = userEvent.setup();
    renderWithProviders(<AIModelPicker conversationId={null} />, { store: store as never });
    await user.tab();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(option("three")).toHaveFocus());

    await user.keyboard("{ArrowDown}");
    expect(option("four")).toHaveFocus();
    await user.keyboard("{Home}{ArrowUp}");
    expect(option("four")).toHaveFocus(); // round the end
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(store.getState().ai.prefs.defaultModel).toBe("two");
  });

  it("closes on Escape and gives the focus back", async () => {
    const user = userEvent.setup();
    renderWithProviders(<AIModelPicker conversationId={null} />, { store: store as never });
    const trigger = screen.getByRole("button", { name: "three" });
    await user.click(trigger);
    await waitFor(() => expect(option("three")).toHaveFocus());
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });
});
