// The profile is one event that says everything, and the forms that edit it can
// be behind: opened before the profile has arrived (a new computer), or open
// while another app changes it. What they have not shown is not saved over.
// Which version is the newest is ownListRelays' business; here it is `relays`.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { NostrEvent } from "@/types/nostr";

const registerNip05 = vi.fn();
vi.mock("@/lib/api/nip05", () => ({
  checkNip05Username: async () => ({ data: { available: true } }),
  registerNip05: (...args: unknown[]) => registerNip05(...args),
  getMyNip05: async () => ({ data: null }),
  getNip05Domains: async () => ["thewired.app"],
}));

const signAndPublish = vi.fn();
const takeOwnProfile = vi.fn();
vi.mock("@/lib/nostr/publish", () => ({
  signAndPublish: (...args: unknown[]) => signAndPublish(...args),
}));
vi.mock("@/lib/nostr/ownListRelays", async () =>
  (await import("./nip05SaveHarness")).ownListRelaysOver((event) => signAndPublish(event)),
);
vi.mock("@/lib/nostr/loginFlow", () => ({ takeOwnProfile: (...args: unknown[]) => takeOwnProfile(...args) }));

vi.mock("@/components/ui/ImageUpload", () => ({ ImageUpload: () => null }));
vi.mock("@/features/settings/ProfileDisplaySection", () => ({ ProfileDisplaySection: () => null }));
vi.mock("@/features/onboarding/onboardingPersistence", () => ({ persistOnboardingFlag: vi.fn() }));
// jsdom never ends the exit animation the wizard's next step waits for.
vi.mock("motion/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("motion/react")>()),
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { ProfileWizard } from "@/features/onboarding/ProfileWizard";
import { setLoginMethod } from "@/features/onboarding/onboardingSlice";
import { ProfileSettingsTab } from "@/features/settings/ProfileSettingsTab";
import { setProfile } from "@/store/slices/identitySlice";
import type { Kind0Profile } from "@/types/profile";
import { ProfileEditModal } from "../ProfileEditModal";
import { parseProfile } from "../profileParser";
import { inputUnder, publishedProfile, relays, signedInState, type } from "./nip05SaveHarness";

const REAL = {
  name: "ana",
  display_name: "Ana Real",
  about: "hello",
  nip05: "ana@own.example",
  lud16: "ana@wallet.example",
  // Not in the forms.
  lud06: "lnurl1keepme",
  pronouns: "they/them",
};
const PROOF = ["i", "github:ana", "a-proof"];
const NOTICE = /Your newest profile was not shown here yet\. It is now, with your edits kept/;

let onClose: ReturnType<typeof vi.fn<() => void>>;

beforeEach(() => {
  registerNip05.mockReset().mockResolvedValue({ data: { username: "ana" } });
  signAndPublish.mockReset().mockImplementation(async (event: unknown) => event);
  takeOwnProfile.mockReset();
  onClose = vi.fn<() => void>();
});

/** Render a form for somebody whose profile has not arrived (`shown` null) or
 *  has. What the save takes in reaches the store, as in the app. */
function open(form: React.ReactElement, shown: Kind0Profile | null = null) {
  const state = signedInState(shown);
  state.identity = { ...state.identity!, profileChecked: shown !== null };
  const { store } = renderWithProviders(form, { preloadedState: state });
  takeOwnProfile.mockImplementation(async (_pubkey: string, event: NostrEvent) => {
    store.dispatch(setProfile({ profile: parseProfile(event)!, createdAt: event.created_at }));
  });
  return store;
}

const about = () => screen.getByText("About").parentElement!.querySelector("textarea")!;
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

describe.each([
  ["the edit modal", "Save", () => <ProfileEditModal onClose={onClose} />, () => waitFor(() => expect(onClose).toHaveBeenCalledOnce())],
  ["profile settings", "Save Profile", () => <ProfileSettingsTab />, () => screen.findByText("Profile saved!")],
])("%s", (_name, save, form, saved) => {
  it("opened before the profile has arrived: shows it first, and then saves all of it", async () => {
    open(form());
    relays.hold(REAL, 1_700_000_500, [PROOF]);
    expect(screen.getByText(/Loading.*current profile/)).toBeInTheDocument();
    type(inputUnder("Website"), "https://ana.example");
    click(save);

    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(signAndPublish).not.toHaveBeenCalled();
    expect(registerNip05).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(inputUnder("Username")).toHaveValue("ana");
    expect(about()).toHaveValue("hello");
    expect(inputUnder("Website")).toHaveValue("https://ana.example");

    click(save);
    await saved();
    expect(publishedProfile(signAndPublish)).toEqual({ ...REAL, website: "https://ana.example" });
    expect((signAndPublish.mock.calls[0][0] as NostrEvent).tags).toEqual([PROOF]);
    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it("another app has changed a field since: shows that first", async () => {
    open(form(), REAL);
    relays.hold({ ...REAL, about: "moved to Lisbon" }, 1_700_000_500);
    type(inputUnder("Username"), "ana2");
    click(save);
    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(signAndPublish).not.toHaveBeenCalled();
    expect(about()).toHaveValue("moved to Lisbon");
    expect(inputUnder("Username")).toHaveValue("ana2");

    click(save);
    await saved();
    expect(publishedProfile(signAndPublish)).toEqual({ ...REAL, name: "ana2", about: "moved to Lisbon" });
  });

  it("another app has changed what the form does not show, or the edited field itself: saves at once", async () => {
    open(form(), REAL);
    relays.hold({ ...REAL, name: "other", pronouns: "she/they" }, 1_700_000_500);
    type(inputUnder("Username"), "ana2");
    click(save);
    await saved();
    expect(publishedProfile(signAndPublish)).toEqual({ ...REAL, name: "ana2", pronouns: "she/they" });
  });

  it("a newer version that nobody can read gives way to the one that is shown", async () => {
    open(form(), REAL);
    relays.newest = { ...relays.newest!, created_at: 1_700_000_500, content: "{" };
    type(inputUnder("Username"), "ana2");
    click(save);
    await saved();
    expect(publishedProfile(signAndPublish)).toEqual({ ...REAL, name: "ana2" });
  });

  it("without an edit nothing is signed", async () => {
    open(form(), REAL);
    click(save);
    await saved();
    expect(signAndPublish).not.toHaveBeenCalled();
  });

  it("says why nothing could be saved, and can be tried again", async () => {
    open(form(), REAL);
    relays.problem = "None of your own relays answered. Try again in a moment, or check Settings → Relays.";
    type(inputUnder("Username"), "ana2");
    click(save);
    expect(await screen.findByRole("alert")).toHaveTextContent(relays.problem);
    expect(inputUnder("Username")).toHaveValue("ana2");

    relays.problem = null;
    click(save);
    await saved();
    expect(publishedProfile(signAndPublish).name).toBe("ana2");
  });
});

describe("profile settings", () => {
  it("what is typed while a save runs is still there afterwards, and is saved with the next one", async () => {
    let finish!: () => void;
    signAndPublish.mockImplementationOnce((event: NostrEvent) => new Promise((resolve) => (finish = () => resolve(event))));
    open(<ProfileSettingsTab />, REAL);
    type(inputUnder("Username"), "ana2");
    type(inputUnder("Website"), "ana.example");
    click("Save Profile");
    await waitFor(() => expect(signAndPublish).toHaveBeenCalledOnce());

    type(inputUnder("Display Name"), "Ana Two");
    await act(async () => finish());
    await screen.findByText("Profile saved!");
    expect(inputUnder("Display Name")).toHaveValue("Ana Two");
    // As every client reads it.
    expect(inputUnder("Website")).toHaveValue("https://ana.example");

    type(inputUnder("Lightning Address"), "ana@new.example");
    expect(screen.queryByText("Profile saved!")).toBeNull();
    click("Save Profile");
    await waitFor(() => expect(signAndPublish).toHaveBeenCalledTimes(2));
    expect(publishedProfile(signAndPublish, 1)).toMatchObject({ name: "ana2", display_name: "Ana Two", about: "hello" });
  });

  it("follows a profile that changes while it is open", async () => {
    const store = open(<ProfileSettingsTab />, REAL);
    type(inputUnder("Username"), "ana2");
    act(() => {
      store.dispatch(setProfile({ profile: { ...REAL, name: "other", about: "new" }, createdAt: 1_700_000_500 }));
    });
    expect(inputUnder("Username")).toHaveValue("ana2");
    expect(about()).toHaveValue("new");
  });

  it("does not go back to an older one after a save", async () => {
    const store = open(<ProfileSettingsTab />, REAL);
    // The app has not taken in what the save found yet.
    takeOwnProfile.mockReset();
    relays.hold({ ...REAL, name: "other", about: "newest" }, 1_700_000_500);
    type(inputUnder("Username"), "ana2");
    click("Save Profile");
    await screen.findByText(NOTICE);
    act(() => {
      store.dispatch(setProfile({ profile: { ...REAL, about: "older" }, createdAt: 1_700_000_200 }));
    });
    expect(about()).toHaveValue("newest");
  });
});

describe("the onboarding wizard", () => {
  const usernameInput = () => screen.getByPlaceholderText("username") as HTMLInputElement;
  const addressInput = () => screen.getByPlaceholderText("username@thewired.app") as HTMLInputElement;
  async function toBasicInfo() {
    click(/Set Up Your Profile/);
    await screen.findByText("Basic Info");
  }
  async function toOptionalDetails() {
    click("Next");
    await screen.findByText("Avatar & Banner");
    click("Next");
    await screen.findByText("Optional Details");
  }

  it("somebody whose profile has not arrived yet sees it before anything is saved or claimed", async () => {
    open(<ProfileWizard />);
    relays.hold(REAL, 1_700_000_500, [PROOF]);
    await toBasicInfo();
    type(usernameInput(), "newname");
    await toOptionalDetails();
    expect(addressInput()).toHaveValue("newname@thewired.app");
    expect(await screen.findByText("Username available")).toBeInTheDocument();
    click(/Complete Profile/);

    expect(await screen.findByText("Basic Info")).toBeInTheDocument();
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(signAndPublish).not.toHaveBeenCalled();
    expect(registerNip05).not.toHaveBeenCalled();
    expect(usernameInput()).toHaveValue("newname");
    expect(screen.getByPlaceholderText("Display Name")).toHaveValue("Ana Real");

    await toOptionalDetails();
    // The app's guess has given way to the address they have.
    expect(addressInput()).toHaveValue("ana@own.example");
    expect(screen.queryByText("Username available")).toBeNull();
    click(/Complete Profile/);
    await waitFor(() => expect(signAndPublish).toHaveBeenCalledOnce());
    expect(publishedProfile(signAndPublish)).toEqual({ ...REAL, name: "newname" });
    expect((signAndPublish.mock.calls[0][0] as NostrEvent).tags).toEqual([PROOF]);
    expect(registerNip05).not.toHaveBeenCalled();
  });

  it("its guess of an address does not take the place of the one they have", async () => {
    open(<ProfileWizard />);
    relays.hold({ name: "ana", nip05: "ana@own.example" }, 1_700_000_500);
    await toBasicInfo();
    type(usernameInput(), "ana");
    await toOptionalDetails();
    expect(addressInput()).toHaveValue("ana@thewired.app");
    click(/Complete Profile/);
    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(signAndPublish).not.toHaveBeenCalled();
    expect(registerNip05).not.toHaveBeenCalled();
  });

  it("does not replace what was typed when the profile arrives", async () => {
    const store = open(<ProfileWizard />);
    await toBasicInfo();
    type(usernameInput(), "newname");
    act(() => {
      store.dispatch(setProfile({ profile: REAL, createdAt: 1_700_000_500 }));
    });
    expect(usernameInput()).toHaveValue("newname");
    expect(screen.getByPlaceholderText("Display Name")).toHaveValue("Ana Real");
  });

  it("a key made here a moment ago has no other profile: the first one does not wait for relays", async () => {
    const store = open(<ProfileWizard />);
    act(() => {
      store.dispatch(setLoginMethod("generate"));
    });
    relays.problem = "No answer from one.example about your relay list.";
    await toBasicInfo();
    type(usernameInput(), "newname");
    await toOptionalDetails();
    click(/Complete Profile/);
    await waitFor(() => expect(signAndPublish).toHaveBeenCalledOnce());
    expect(registerNip05).toHaveBeenCalledExactlyOnceWith("newname");
    expect(publishedProfile(signAndPublish)).toEqual({ name: "newname", nip05: "newname@thewired.app" });
    // The next change is made on it.
    expect(takeOwnProfile).toHaveBeenCalledOnce();
  });

  it("offers another try when nothing could be saved", async () => {
    open(<ProfileWizard />);
    relays.problem = "No answer from one.example about your relay list.";
    await toBasicInfo();
    type(usernameInput(), "newname");
    await toOptionalDetails();
    click(/Complete Profile/);
    expect(await screen.findByText(relays.problem)).toBeInTheDocument();
    relays.problem = null;
    click(/Retry|Try again/);
    await waitFor(() => expect(signAndPublish).toHaveBeenCalledOnce());
  });

  it("somebody who goes back to the details after that does not read it again there", async () => {
    open(<ProfileWizard />);
    relays.problem = "No answer from one.example about your relay list.";
    await toBasicInfo();
    type(usernameInput(), "newname");
    await toOptionalDetails();
    click(/Complete Profile/);
    await screen.findByText(relays.problem);
    click("Edit details");
    await screen.findByText("Optional Details");
    click("Back");
    await screen.findByText("Avatar & Banner");
    click("Back");
    await screen.findByText("Basic Info");
    expect(screen.queryByText(relays.problem)).toBeNull();
  });
});
