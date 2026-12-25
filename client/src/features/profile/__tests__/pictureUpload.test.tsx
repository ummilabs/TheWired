// The profile's three editors (settings, the edit modal, the onboarding
// wizard) and a picture that is still uploading: its URL reaches the form only
// when it is up, so a save before that would publish the profile without it.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/lib/api/nip05", () => ({
  checkNip05Username: async () => ({ data: { available: true } }),
  registerNip05: async () => ({ data: { username: "alice" } }),
  getMyNip05: async () => ({ data: null }),
  getNip05Domains: async () => ["thewired.app"],
}));

const signAndPublish = vi.fn();
vi.mock("@/lib/nostr/publish", () => ({
  signAndPublish: (...args: unknown[]) => signAndPublish(...args),
}));
vi.mock("@/lib/nostr/ownListRelays", async () =>
  (await import("./nip05SaveHarness")).ownListRelaysOver((event) => signAndPublish(event)),
);
vi.mock("@/lib/nostr/loginFlow", () => ({ takeOwnProfile: vi.fn() }));

const upload = vi.fn();
vi.mock("@/lib/media/uploadPlan", () => ({
  uploadWithContext: (...args: unknown[]) => upload(...args),
}));

vi.mock("@/features/settings/ProfileDisplaySection", () => ({ ProfileDisplaySection: () => null }));
vi.mock("@/features/onboarding/onboardingPersistence", () => ({ persistOnboardingFlag: vi.fn() }));
// jsdom never ends the exit animation the wizard's next step waits for.
vi.mock("motion/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("motion/react")>()),
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { ProfileWizard } from "@/features/onboarding/ProfileWizard";
import { ProfileSettingsTab } from "@/features/settings/ProfileSettingsTab";
import { ProfileEditModal } from "../ProfileEditModal";
import { publishedProfile, signedInState, type } from "./nip05SaveHarness";

beforeEach(() => {
  signAndPublish.mockReset();
  signAndPublish.mockImplementation(async (event: unknown) => event);
  upload.mockReset();
});

const button = (name: string | RegExp) => screen.getByRole("button", { name });

/** Start an upload in a field, and hand back what ends it. */
async function startUpload(field: "Avatar" | "Banner") {
  let resolve!: (result: { url: string }) => void;
  let reject!: (error: Error) => void;
  upload.mockReturnValueOnce(new Promise((res, rej) => ((resolve = res), (reject = rej))));
  const calls = upload.mock.calls.length;
  const input = screen.getByRole("group", { name: field }).querySelector<HTMLInputElement>('input[type="file"]')!;
  await userEvent.upload(input, new File([new Uint8Array([1])], "me.png", { type: "image/png" }));
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(calls + 1));
  return {
    finish: (url: string) => act(async () => resolve({ url })),
    fail: () => act(async () => reject(new Error("Server said no"))),
  };
}

describe.each([
  ["the edit modal", "Save", () => <ProfileEditModal onClose={vi.fn()} />],
  ["profile settings", "Save Profile", () => <ProfileSettingsTab />],
])("%s", (_name, save, editor) => {
  it("can't be saved until every picture is up, and says why", async () => {
    renderWithProviders(editor(), { preloadedState: signedInState({ name: "alice" }) });
    const avatar = await startUpload("Avatar");
    const banner = await startUpload("Banner");
    expect(button("Uploading…")).toBeDisabled();

    await avatar.finish("https://example.test/me.png");
    expect(button("Uploading…")).toBeDisabled();
    await banner.finish("https://example.test/wide.png");
    expect(button(save)).toBeEnabled();
    fireEvent.click(button(save));

    await waitFor(() => expect(signAndPublish).toHaveBeenCalledOnce());
    expect(publishedProfile(signAndPublish)).toMatchObject({
      picture: "https://example.test/me.png",
      banner: "https://example.test/wide.png",
    });
  });

  it("can be saved again after an upload that failed or was cancelled", async () => {
    renderWithProviders(editor(), { preloadedState: signedInState({ name: "alice" }) });
    const avatar = await startUpload("Avatar");
    await avatar.fail();
    expect(screen.getByRole("alert")).toHaveTextContent("Server said no");
    expect(button(save)).toBeEnabled();

    await startUpload("Banner");
    expect(button("Uploading…")).toBeDisabled();
    await userEvent.click(button("Cancel upload"));
    expect(button(save)).toBeEnabled();
  });
});

describe("the onboarding wizard", () => {
  it("stays on the picture step, both ways, until every upload has ended or is cancelled", async () => {
    renderWithProviders(<ProfileWizard />, { preloadedState: signedInState() });
    fireEvent.click(button(/Set Up Your Profile/));
    type(await screen.findByPlaceholderText("username"), "alice");
    fireEvent.click(button("Next"));
    await screen.findByText("Avatar & Banner");

    await startUpload("Avatar");
    expect(button("Uploading…")).toBeDisabled();
    expect(button("Back")).toBeDisabled();
    await userEvent.click(button("Cancel upload"));
    expect(button("Next")).toBeEnabled();
    expect(button("Back")).toBeEnabled();

    const avatar = await startUpload("Avatar");
    const banner = await startUpload("Banner");
    await avatar.finish("https://example.test/me.png");
    expect(button("Uploading…")).toBeDisabled();
    expect(button("Back")).toBeDisabled();
    await banner.finish("https://example.test/wide.png");
    expect(within(screen.getByRole("group", { name: "Avatar" })).getByAltText("Preview")).toHaveAttribute(
      "src",
      "https://example.test/me.png",
    );
    fireEvent.click(button("Next"));
    fireEvent.click(button(/Complete Profile/));
    await waitFor(() => expect(signAndPublish).toHaveBeenCalledOnce());
    expect(publishedProfile(signAndPublish)).toMatchObject({
      picture: "https://example.test/me.png",
      banner: "https://example.test/wide.png",
    });
  });
});
