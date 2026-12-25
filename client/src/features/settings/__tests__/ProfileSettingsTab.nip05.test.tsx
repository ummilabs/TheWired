import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";

const registerNip05 = vi.fn();
const getMyNip05 = vi.fn();
const getNip05Domains = vi.fn();
vi.mock("@/lib/api/nip05", () => ({
  registerNip05: (...args: unknown[]) => registerNip05(...args),
  getMyNip05: (...args: unknown[]) => getMyNip05(...args),
  getNip05Domains: (...args: unknown[]) => getNip05Domains(...args),
}));

const signAndPublish = vi.fn();
vi.mock("@/lib/nostr/publish", () => ({
  signAndPublish: (...args: unknown[]) => signAndPublish(...args),
}));
vi.mock("@/lib/nostr/ownListRelays", async () =>
  (await import("@/features/profile/__tests__/nip05SaveHarness")).ownListRelaysOver((event) => signAndPublish(event)),
);
vi.mock("@/lib/nostr/loginFlow", () => ({ takeOwnProfile: vi.fn() }));

// Uploads and the display preferences are not part of the address flow.
vi.mock("@/components/ui/ImageUpload", () => ({ ImageUpload: () => null }));
vi.mock("../ProfileDisplaySection", () => ({ ProfileDisplaySection: () => null }));

import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import {
  BOTH_DOMAINS,
  PUBKEY,
  apiError,
  inputUnder,
  publishedProfile,
  signedInState,
  type,
} from "@/features/profile/__tests__/nip05SaveHarness";
import { ProfileSettingsTab } from "../ProfileSettingsTab";

beforeEach(() => {
  registerNip05.mockReset();
  getMyNip05.mockReset();
  getNip05Domains.mockReset();
  signAndPublish.mockReset();
  signAndPublish.mockImplementation(async (event: unknown) => event);
  getNip05Domains.mockResolvedValue(BOTH_DOMAINS);
});

const save = () => fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));

describe("profile settings: the Nostr address", () => {
  it("offers both domains once the server lists them, claims the name and publishes the picked address", async () => {
    registerNip05.mockResolvedValue({ data: { username: "alice" } });
    renderWithProviders(<ProfileSettingsTab />, { preloadedState: signedInState({ name: "alice" }) });

    type(inputUnder("NIP-05 Identifier"), "alice@thewired.app");
    fireEvent.click(await screen.findByRole("radio", { name: "@soot.win" }));
    expect(inputUnder("NIP-05 Identifier")).toHaveValue("alice@soot.win");
    expect(screen.getByRole("radio", { name: "@soot.win" })).toHaveAttribute("aria-checked", "true");

    save();
    expect(await screen.findByText("Profile saved!")).toBeInTheDocument();
    expect(registerNip05).toHaveBeenCalledExactlyOnceWith("alice");
    expect(signAndPublish).toHaveBeenCalledOnce();
    expect(publishedProfile(signAndPublish)).toMatchObject({ name: "alice", nip05: "alice@soot.win" });
    expect((signAndPublish.mock.calls[0][0] as { pubkey: string }).pubkey).toBe(PUBKEY);
    // The claim comes first: an address that is not registered never verifies.
    expect(registerNip05.mock.invocationCallOrder[0]).toBeLessThan(signAndPublish.mock.invocationCallOrder[0]);
  });

  it("fills the address from the username when a domain is picked on an empty field", async () => {
    registerNip05.mockResolvedValue({ data: { username: "al_ice" } });
    renderWithProviders(<ProfileSettingsTab />, { preloadedState: signedInState({ name: "Al_ice!" }) });

    fireEvent.click(await screen.findByRole("radio", { name: "@soot.win" }));
    expect(inputUnder("NIP-05 Identifier")).toHaveValue("al_ice@soot.win");
  });

  it("still claims a thewired.app address, as before", async () => {
    registerNip05.mockResolvedValue({ data: { username: "alice" } });
    renderWithProviders(<ProfileSettingsTab />, { preloadedState: signedInState({ name: "alice" }) });
    await screen.findByRole("radiogroup", { name: "Address domain" });

    type(inputUnder("NIP-05 Identifier"), "alice@thewired.app");
    save();
    expect(await screen.findByText("Profile saved!")).toBeInTheDocument();
    expect(registerNip05).toHaveBeenCalledExactlyOnceWith("alice");
    expect(publishedProfile(signAndPublish).nip05).toBe("alice@thewired.app");
  });

  it("stops the save when the account holds a different name, and publishes nothing", async () => {
    registerNip05.mockRejectedValue(apiError("ALREADY_REGISTERED"));
    getMyNip05.mockResolvedValue({ data: { username: "luna" } });
    renderWithProviders(<ProfileSettingsTab />, { preloadedState: signedInState({ name: "alice" }) });
    await screen.findByRole("radiogroup", { name: "Address domain" });

    type(inputUnder("NIP-05 Identifier"), "alice@soot.win");
    save();
    expect(
      await screen.findByText('You already have the name "luna". Your address here is luna@thewired.app or luna@soot.win.'),
    ).toBeInTheDocument();
    expect(signAndPublish).not.toHaveBeenCalled();
    expect(screen.queryByText("Profile saved!")).toBeNull();
  });

  it("says a taken name is taken, and publishes nothing", async () => {
    registerNip05.mockRejectedValue(apiError("USERNAME_TAKEN"));
    renderWithProviders(<ProfileSettingsTab />, { preloadedState: signedInState({ name: "alice" }) });
    await screen.findByRole("radiogroup", { name: "Address domain" });

    type(inputUnder("NIP-05 Identifier"), "alice@soot.win");
    save();
    expect(await screen.findByText("That username is already taken. Choose a different one.")).toBeInTheDocument();
    expect(signAndPublish).not.toHaveBeenCalled();
  });

  it("saves an address on another domain without asking the name service", async () => {
    renderWithProviders(<ProfileSettingsTab />, { preloadedState: signedInState({ name: "alice" }) });
    await screen.findByRole("radiogroup", { name: "Address domain" });

    type(inputUnder("NIP-05 Identifier"), "alice@example.com");
    save();
    expect(await screen.findByText("Profile saved!")).toBeInTheDocument();
    expect(registerNip05).not.toHaveBeenCalled();
    expect(publishedProfile(signAndPublish).nip05).toBe("alice@example.com");
  });

  it("on a server from before the change: no domain choice, thewired.app claims, soot.win is not published unclaimed", async () => {
    getNip05Domains.mockResolvedValue(["thewired.app"]);
    registerNip05.mockResolvedValue({ data: { username: "alice" } });
    renderWithProviders(<ProfileSettingsTab />, { preloadedState: signedInState({ name: "alice" }) });
    await waitFor(() => expect(getNip05Domains).toHaveBeenCalled());
    expect(screen.queryByRole("radiogroup")).toBeNull();

    type(inputUnder("NIP-05 Identifier"), "alice@soot.win");
    save();
    expect(await screen.findByText(/can't claim soot\.win names right now\. Use alice@thewired\.app/)).toBeInTheDocument();
    expect(registerNip05).not.toHaveBeenCalled();
    expect(signAndPublish).not.toHaveBeenCalled();

    type(inputUnder("NIP-05 Identifier"), "alice@thewired.app");
    save();
    await waitFor(() => expect(signAndPublish).toHaveBeenCalledOnce());
    expect(registerNip05).toHaveBeenCalledExactlyOnceWith("alice");
    expect(publishedProfile(signAndPublish).nip05).toBe("alice@thewired.app");
  });

  it("keeps the rest of the stored profile when only the address changes", async () => {
    registerNip05.mockResolvedValue({ data: { username: "alice" } });
    renderWithProviders(<ProfileSettingsTab />, {
      preloadedState: signedInState({ name: "alice", about: "hello", lud16: "alice@wallet.example", nip05: "alice@thewired.app" }),
    });

    fireEvent.click(await screen.findByRole("radio", { name: "@soot.win" }));
    save();
    expect(await screen.findByText("Profile saved!")).toBeInTheDocument();
    expect(publishedProfile(signAndPublish)).toMatchObject({
      name: "alice",
      about: "hello",
      lud16: "alice@wallet.example",
      nip05: "alice@soot.win",
    });
  });
});
