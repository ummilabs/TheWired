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
  (await import("./nip05SaveHarness")).ownListRelaysOver((event) => signAndPublish(event)),
);
vi.mock("@/lib/nostr/loginFlow", () => ({ takeOwnProfile: vi.fn() }));

vi.mock("@/components/ui/ImageUpload", () => ({ ImageUpload: () => null }));

import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { BOTH_DOMAINS, apiError, inputUnder, publishedProfile, signedInState, type } from "./nip05SaveHarness";
import { ProfileEditModal } from "../ProfileEditModal";

beforeEach(() => {
  registerNip05.mockReset();
  getMyNip05.mockReset();
  getNip05Domains.mockReset();
  signAndPublish.mockReset();
  signAndPublish.mockImplementation(async (event: unknown) => event);
  getNip05Domains.mockResolvedValue(BOTH_DOMAINS);
});

const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

describe("profile edit modal: the Nostr address", () => {
  it("claims the name before publishing an own-domain address, then closes", async () => {
    registerNip05.mockResolvedValue({ data: { username: "alice" } });
    const onClose = vi.fn();
    renderWithProviders(<ProfileEditModal onClose={onClose} />, { preloadedState: signedInState({ name: "alice" }) });

    type(inputUnder("NIP-05 Identifier"), "alice@thewired.app");
    fireEvent.click(await screen.findByRole("radio", { name: "@soot.win" }));
    expect(inputUnder("NIP-05 Identifier")).toHaveValue("alice@soot.win");

    save();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(registerNip05).toHaveBeenCalledExactlyOnceWith("alice");
    expect(publishedProfile(signAndPublish)).toMatchObject({ name: "alice", nip05: "alice@soot.win" });
    expect(registerNip05.mock.invocationCallOrder[0]).toBeLessThan(signAndPublish.mock.invocationCallOrder[0]);
  });

  it("stays open with the reason when the name belongs to someone else", async () => {
    registerNip05.mockRejectedValue(apiError("USERNAME_TAKEN"));
    const onClose = vi.fn();
    renderWithProviders(<ProfileEditModal onClose={onClose} />, { preloadedState: signedInState({ name: "alice" }) });
    await screen.findByRole("radiogroup", { name: "Address domain" });

    type(inputUnder("NIP-05 Identifier"), "alice@thewired.app");
    save();
    expect(await screen.findByText("That username is already taken. Choose a different one.")).toBeInTheDocument();
    expect(signAndPublish).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // The form is usable again: the save button is back.
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("stays open when the account holds a different name", async () => {
    registerNip05.mockRejectedValue(apiError("ALREADY_REGISTERED"));
    getMyNip05.mockResolvedValue({ data: { username: "luna" } });
    const onClose = vi.fn();
    renderWithProviders(<ProfileEditModal onClose={onClose} />, { preloadedState: signedInState({ name: "alice" }) });
    await screen.findByRole("radiogroup", { name: "Address domain" });

    type(inputUnder("NIP-05 Identifier"), "alice@soot.win");
    save();
    expect(await screen.findByText(/You already have the name "luna"/)).toBeInTheDocument();
    expect(signAndPublish).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("re-saving the name the account already holds goes through", async () => {
    registerNip05.mockRejectedValue(apiError("ALREADY_REGISTERED"));
    getMyNip05.mockResolvedValue({ data: { username: "alice" } });
    const onClose = vi.fn();
    renderWithProviders(<ProfileEditModal onClose={onClose} />, {
      preloadedState: signedInState({ name: "alice", nip05: "alice@thewired.app" }),
    });

    fireEvent.click(await screen.findByRole("radio", { name: "@soot.win" }));
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(publishedProfile(signAndPublish).nip05).toBe("alice@soot.win");
  });

  it("saves an address on another domain without asking the name service", async () => {
    const onClose = vi.fn();
    renderWithProviders(<ProfileEditModal onClose={onClose} />, { preloadedState: signedInState({ name: "alice" }) });
    await screen.findByRole("radiogroup", { name: "Address domain" });

    type(inputUnder("NIP-05 Identifier"), "alice@example.com");
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(registerNip05).not.toHaveBeenCalled();
    expect(publishedProfile(signAndPublish).nip05).toBe("alice@example.com");
  });

  it("saves an edit to another field when the claim fails and the address is unchanged", async () => {
    registerNip05.mockRejectedValue(new Error("offline"));
    const onClose = vi.fn();
    renderWithProviders(<ProfileEditModal onClose={onClose} />, {
      preloadedState: signedInState({ name: "alice", nip05: "alice@thewired.app" }),
    });
    await screen.findByRole("radiogroup", { name: "Address domain" });

    type(inputUnder("Website"), "https://alice.example");
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(publishedProfile(signAndPublish)).toMatchObject({
      nip05: "alice@thewired.app",
      website: "https://alice.example",
    });
  });
});
