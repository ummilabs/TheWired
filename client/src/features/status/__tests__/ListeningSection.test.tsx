/** Settings → Profile: the switch for the "listening to" status. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { getUserState, saveUserState, setActivePubkey } from "@/lib/db/userStateStore";

const h = vi.hoisted(() => ({ setListening: vi.fn() }));
vi.mock("../listening", () => ({ LISTENING_KEY: "listening_status", setListening: h.setListening }));

import { ListeningSection } from "../ListeningSection";

const toggle = () => screen.getByRole("switch", { name: "Show what I'm listening to" });

beforeEach(() => {
  setActivePubkey(Math.random().toString(16).slice(2).padEnd(64, "0"));
  h.setListening.mockReset().mockResolvedValue(null);
});
afterEach(cleanup);

describe("the switch for the listening status", () => {
  it("is off until the person turns it on, and says what becomes public", async () => {
    renderWithProviders(<ListeningSection />);
    await getUserState("anything");
    expect(toggle()).not.toBeChecked();
    expect(toggle()).toHaveAccessibleDescription(/title, artist and link are published .* everybody can see/);
    expect(h.setListening).not.toHaveBeenCalled();

    fireEvent.click(toggle());
    expect(h.setListening).toHaveBeenCalledExactlyOnceWith(true);
    await waitFor(() => expect(toggle()).toBeChecked());
  });

  it("shows what was chosen before, and turns it off", async () => {
    await saveUserState("listening_status", true);
    renderWithProviders(<ListeningSection />);
    await waitFor(() => expect(toggle()).toBeChecked());
    fireEvent.click(toggle());
    expect(h.setListening).toHaveBeenCalledExactlyOnceWith(false);
    await waitFor(() => expect(toggle()).not.toBeChecked());
  });

  it("stays off with the reason when the signer would ask each time", async () => {
    let answer: (reason: string) => void = () => {};
    h.setListening.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderWithProviders(<ListeningSection />);
    fireEvent.click(toggle());
    expect(await screen.findByText("Waiting for your signer…")).toBeInTheDocument();
    fireEvent.click(toggle());
    expect(h.setListening).toHaveBeenCalledOnce();

    answer("Allow it first.");
    expect(await screen.findByRole("alert")).toHaveTextContent("Allow it first.");
    expect(toggle()).not.toBeChecked();
    expect(screen.queryByText("Waiting for your signer…")).toBeNull();
  });
});
