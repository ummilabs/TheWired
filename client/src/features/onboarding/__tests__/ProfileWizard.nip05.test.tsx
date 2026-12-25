import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, screen, fireEvent, waitFor } from "@testing-library/react";

const checkNip05Username = vi.fn();
const registerNip05 = vi.fn();
const getMyNip05 = vi.fn();
const getNip05Domains = vi.fn();
vi.mock("@/lib/api/nip05", () => ({
  checkNip05Username: (...args: unknown[]) => checkNip05Username(...args),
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

vi.mock("@/components/ui/ImageUpload", () => ({ ImageUpload: () => null }));
vi.mock("../onboardingPersistence", () => ({ persistOnboardingFlag: vi.fn() }));

// The steps swap inside <AnimatePresence mode="wait">, which holds the next
// step back until the exit animation ends. jsdom never ends it.
vi.mock("motion/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("motion/react")>()),
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import {
  BOTH_DOMAINS,
  apiError,
  publishedProfile,
  signedInState,
  type,
} from "@/features/profile/__tests__/nip05SaveHarness";
import { setProfile } from "@/store/slices/identitySlice";
import { ProfileWizard } from "../ProfileWizard";

beforeEach(() => {
  checkNip05Username.mockReset();
  registerNip05.mockReset();
  getMyNip05.mockReset();
  getNip05Domains.mockReset();
  signAndPublish.mockReset();
  signAndPublish.mockImplementation(async (event: unknown) => event);
  getNip05Domains.mockResolvedValue(BOTH_DOMAINS);
  getMyNip05.mockResolvedValue({ data: null });
  checkNip05Username.mockResolvedValue({ data: { available: true } });
});

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const usernameInput = () => screen.getByPlaceholderText("username") as HTMLInputElement;
const addressInput = () => screen.getByPlaceholderText("username@thewired.app") as HTMLInputElement;

/** Welcome → Basic Info, once the served domains have been read. */
async function openBasicInfo() {
  renderWithProviders(<ProfileWizard />, { preloadedState: signedInState() });
  await waitFor(() => expect(getNip05Domains).toHaveBeenCalled());
  await waitFor(() => expect(getMyNip05).toHaveBeenCalled());
  click(/Set Up Your Profile/);
  await screen.findByText("Basic Info");
}

/** Basic Info → Media → Optional Details. */
async function openOptionalDetails() {
  click("Next");
  await screen.findByText("Avatar & Banner");
  click("Next");
  await screen.findByText("Optional Details");
}

describe("onboarding wizard: the Nostr address", () => {
  it("fills the address from the username, lets a domain be picked, claims and publishes it", async () => {
    registerNip05.mockResolvedValue({ data: { username: "alice" } });
    await openBasicInfo();
    type(usernameInput(), "Alice");
    await openOptionalDetails();

    // The server's first domain until one is picked.
    expect(addressInput()).toHaveValue("alice@thewired.app");
    expect(await screen.findByText("Username available", undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(checkNip05Username).toHaveBeenLastCalledWith("alice");

    fireEvent.click(screen.getByRole("radio", { name: "@soot.win" }));
    expect(addressInput()).toHaveValue("alice@soot.win");
    expect(screen.getByRole("radio", { name: "@soot.win" })).toHaveAttribute("aria-checked", "true");

    click(/Complete Profile/);
    await waitFor(() => expect(signAndPublish).toHaveBeenCalledOnce());
    expect(registerNip05).toHaveBeenCalledExactlyOnceWith("alice");
    expect(publishedProfile(signAndPublish)).toMatchObject({ name: "Alice", nip05: "alice@soot.win" });
    expect(registerNip05.mock.invocationCallOrder[0]).toBeLessThan(signAndPublish.mock.invocationCallOrder[0]);
  });

  it("a picked domain is kept when the username changes afterwards", async () => {
    registerNip05.mockResolvedValue({ data: { username: "alicia" } });
    await openBasicInfo();
    type(usernameInput(), "alice");
    await openOptionalDetails();
    fireEvent.click(screen.getByRole("radio", { name: "@soot.win" }));
    expect(addressInput()).toHaveValue("alice@soot.win");

    click("Back");
    click("Back");
    await screen.findByText("Basic Info");
    type(usernameInput(), "alicia");
    await openOptionalDetails();
    expect(addressInput()).toHaveValue("alicia@soot.win");

    click(/Complete Profile/);
    await waitFor(() => expect(signAndPublish).toHaveBeenCalledOnce());
    expect(registerNip05).toHaveBeenCalledExactlyOnceWith("alicia");
    expect(publishedProfile(signAndPublish).nip05).toBe("alicia@soot.win");
  });

  it("an address typed by hand stops following the username", async () => {
    await openBasicInfo();
    type(usernameInput(), "alice");
    await openOptionalDetails();
    type(addressInput(), "me@example.com");

    click("Back");
    click("Back");
    await screen.findByText("Basic Info");
    type(usernameInput(), "alicia");
    await openOptionalDetails();
    expect(addressInput()).toHaveValue("me@example.com");
  });

  it("tells the holder the name is theirs instead of taken", async () => {
    getMyNip05.mockResolvedValue({ data: { username: "alice" } });
    checkNip05Username.mockResolvedValue({ data: { available: false } });
    await openBasicInfo();
    type(usernameInput(), "alice");
    await openOptionalDetails();

    expect(await screen.findByText("This name is yours")).toBeInTheDocument();
    expect(screen.queryByText("Username already taken")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "@soot.win" }));
    expect(await screen.findByText("This name is yours")).toBeInTheDocument();
  });

  it("says taken for someone else's name", async () => {
    checkNip05Username.mockResolvedValue({ data: { available: false } });
    await openBasicInfo();
    type(usernameInput(), "alice");
    await openOptionalDetails();
    expect(await screen.findByText("Username already taken", undefined, { timeout: 3000 })).toBeInTheDocument();
  });

  it("does not look up an address on another domain", async () => {
    await openBasicInfo();
    type(usernameInput(), "alice");
    await openOptionalDetails();
    checkNip05Username.mockClear();
    type(addressInput(), "alice@example.com");
    await new Promise((r) => setTimeout(r, 700));
    expect(checkNip05Username).not.toHaveBeenCalled();
    expect(screen.queryByText("Checking availability...")).toBeNull();
  });

  it("a claim that fails stops the publish and offers a way back", async () => {
    registerNip05.mockRejectedValue(apiError("USERNAME_TAKEN"));
    await openBasicInfo();
    type(usernameInput(), "alice");
    await openOptionalDetails();
    click(/Complete Profile/);

    expect(await screen.findByText("That username is already taken. Choose a different one.")).toBeInTheDocument();
    expect(signAndPublish).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Edit details/ })).toBeInTheDocument();
  });

  it("on a server from before the change, offers thewired.app only", async () => {
    getNip05Domains.mockResolvedValue(["thewired.app"]);
    registerNip05.mockResolvedValue({ data: { username: "alice" } });
    await openBasicInfo();
    type(usernameInput(), "alice");
    await openOptionalDetails();

    expect(addressInput()).toHaveValue("alice@thewired.app");
    expect(screen.queryByRole("radiogroup")).toBeNull();
    click(/Complete Profile/);
    await waitFor(() => expect(signAndPublish).toHaveBeenCalledOnce());
    expect(registerNip05).toHaveBeenCalledExactlyOnceWith("alice");
    expect(publishedProfile(signAndPublish).nip05).toBe("alice@thewired.app");
  });

  it("keeps the address of a profile that arrives after the wizard opened", async () => {
    const { store } = renderWithProviders(<ProfileWizard />, { preloadedState: signedInState() });
    click(/Set Up Your Profile/);
    await screen.findByText("Basic Info");
    act(() => {
      store.dispatch(setProfile({ profile: { name: "me", nip05: "me@example.com" }, createdAt: 1_700_000_001 }));
    });
    await waitFor(() => expect(usernameInput()).toHaveValue("me"));

    type(usernameInput(), "newname");
    await openOptionalDetails();
    expect(addressInput()).toHaveValue("me@example.com");
  });
});
