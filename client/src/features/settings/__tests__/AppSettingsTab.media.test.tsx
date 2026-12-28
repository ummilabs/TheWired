/** Settings → App: the two rows about what posts show, saved and followed. */
import { describe, it, expect, beforeEach } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { AppSettingsTab } from "../AppSettingsTab";
import { loadSettings } from "../appSettingsStore";

/** The switch in the row with this label. */
const toggle = (label: string) =>
  fireEvent.click(within(screen.getByText(label).parentElement!.parentElement!).getByRole("switch"));

beforeEach(() => localStorage.clear());

describe("media and content-warning settings", () => {
  it("keep today's behavior until changed", () => {
    expect(loadSettings()).toMatchObject({ autoLoadMedia: true, alwaysShowSensitive: false });
  });

  it("are saved from their switches", () => {
    renderWithProviders(<AppSettingsTab />);
    toggle("Load media automatically");
    expect(loadSettings().autoLoadMedia).toBe(false);
    toggle("Always show sensitive content");
    expect(loadSettings()).toMatchObject({ autoLoadMedia: false, alwaysShowSensitive: true });
  });
});
