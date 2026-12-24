/**
 * A link to a Settings tab (`/settings?tab=security`) has to land on that tab
 * when Settings is already open, and again after the person has moved to
 * another tab by hand: the logout question sends people to Security to save
 * their key before removing it.
 */
import { describe, it, expect, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useNavigate } from "react-router-dom";

vi.mock("../ProfileSettingsTab", () => ({ ProfileSettingsTab: () => <p>profile tab</p> }));
vi.mock("../RelaySettingsTab", () => ({ RelaySettingsTab: () => <p>relays tab</p> }));
vi.mock("../StorageSettingsTab", () => ({ StorageSettingsTab: () => <p>storage tab</p> }));
vi.mock("../AppSettingsTab", () => ({ AppSettingsTab: () => <p>app tab</p> }));
vi.mock("../NotificationSettingsTab", () => ({ NotificationSettingsTab: () => <p>notifications tab</p> }));
vi.mock("../SecuritySettingsTab", () => ({ SecuritySettingsTab: () => <p>security tab</p> }));
vi.mock("../ThemeSettingsTab", () => ({ ThemeSettingsTab: () => <p>appearance tab</p> }));
vi.mock("../WalletSettingsTab", () => ({ WalletSettingsTab: () => <p>wallet tab</p> }));
vi.mock("../FeaturesSettingsTab", () => ({ FeaturesSettingsTab: () => <p>features tab</p> }));
vi.mock("../AISettingsTab", () => ({ AISettingsTab: () => <p>ai tab</p> }));
vi.mock("../VoiceSettingsTab", () => ({ VoiceSettingsTab: () => <p>voice tab</p> }));

import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { SettingsPage } from "../SettingsPage";

function LinkToSecurity() {
  const navigate = useNavigate();
  return <button onClick={() => navigate("/settings?tab=security")}>save the key first</button>;
}

function open(route: string) {
  renderWithProviders(
    <>
      <SettingsPage />
      <LinkToSecurity />
    </>,
    { route },
  );
}

describe("a link to a Settings tab", () => {
  it("opens Settings on that tab", () => {
    open("/settings?tab=security");
    expect(screen.getByText("security tab")).toBeInTheDocument();
  });

  it("is followed when Settings is already open on another tab", async () => {
    open("/settings?tab=app");
    expect(screen.getByText("app tab")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "save the key first" }));

    expect(screen.getByText("security tab")).toBeInTheDocument();
  });

  it("is followed again after the person moved to another tab by hand", async () => {
    open("/settings?tab=security");
    await userEvent.click(screen.getByRole("button", { name: "App" }));
    expect(screen.getByText("app tab")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "save the key first" }));

    expect(screen.getByText("security tab")).toBeInTheDocument();
  });

  it("an unknown tab name changes nothing", () => {
    open("/settings?tab=nonsense");
    expect(screen.getByText("profile tab")).toBeInTheDocument();
  });
});
