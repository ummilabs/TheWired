/**
 * A link can lead from one profile or invite straight to the next one. What was
 * open for the first must not stay open over the second: its button would act
 * on the wrong person or space.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import { Outlet, useNavigate, type NavigateFunction } from "react-router-dom";

const h = vi.hoisted(() => ({
  navigate: null as NavigateFunction | null,
  removeFriend: vi.fn(),
  redeem: vi.fn(),
}));

vi.mock("../Layout", () => ({
  Layout: function LayoutStub() {
    h.navigate = useNavigate();
    return <Outlet />;
  },
}));
vi.mock("@/features/spaces/SpaceView", () => ({ SpaceView: () => null }));
vi.mock("@/features/spaces/ChannelPanel", () => ({ ChannelPanel: () => null }));
vi.mock("@/features/friends/FriendsFeedPanel", () => ({ FriendsFeedPanel: () => null }));
vi.mock("@/lib/nostr/loginFlow", () => ({
  tryRestoreSession: () => Promise.resolve(),
  getSigner: () => null,
}));
vi.mock("@/features/settings/useEmbeddedRelayAutostart", () => ({ useEmbeddedRelayAutostart: () => {} }));
vi.mock("@/hooks/useAppUpdater", () => ({
  useAppUpdater: () => ({ status: "idle", version: null, progress: 0, error: null }),
  updateScreenIsDue: () => false,
}));
vi.mock("@/lib/debug/NavigationLogger", () => ({ NavigationLogger: () => null }));
vi.mock("@/contexts/ThemeContext", () => ({ ThemeProvider: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: () => {} }) }));
vi.mock("@/lib/nostr/friendRequest", async (original) => ({
  ...(await original<object>()),
  removeFriendAction: h.removeFriend,
}));
vi.mock("@/lib/api/invites", () => ({
  getInviteWithPreview: async (code: string) => ({
    data: { code, spaceId: `space-${code}`, space: { name: `Space ${code}`, memberCount: 3 } },
  }),
  redeemInvite: h.redeem,
}));

import App from "../App";
// The app loads these on demand. Loaded here, they are there at once.
import "@/features/profile/ProfilePage";
import "@/features/spaces/JoinSpaceModal";
import { profileCache } from "@/lib/nostr/profileCache";
import { store, resetAll } from "@/store";
import { addFriendRequest } from "@/store/slices/friendRequestSlice";
import { login } from "@/store/slices/identitySlice";

/** No relay and no server is asked anything: every request stays unanswered. */
class SilentSocket {
  static OPEN = 1;
  readyState = 0;
  close() {}
  send() {}
}
vi.stubGlobal("WebSocket", SilentSocket);
vi.stubGlobal("fetch", () => new Promise(() => {}));

const ANA = "a1".repeat(32);
const BEN = "b2".repeat(32);

async function openAt(path: string) {
  window.history.pushState({}, "", path);
  render(
    <Provider store={store}>
      <App />
    </Provider>,
  );
  await waitFor(() => expect(h.navigate).not.toBeNull());
}

const goTo = (path: string) => act(async () => void h.navigate!(path));

beforeEach(() => {
  h.navigate = null;
  h.removeFriend.mockReset();
  h.redeem.mockReset().mockReturnValue(new Promise(() => {}));
  store.dispatch(resetAll());
  store.dispatch(login({ pubkey: "ee".repeat(32), signerType: "nip07" }));
});

/** Somebody the signed-in account is friends with. */
function befriend(pubkey: string, name: string) {
  profileCache.handleProfileEvent({
    id: pubkey, pubkey, kind: 0, created_at: 1, tags: [], content: JSON.stringify({ name }), sig: "",
  });
  store.dispatch(
    addFriendRequest({ id: pubkey, pubkey, message: "", createdAt: 1, status: "accepted", direction: "incoming" }),
  );
}

describe("a link to the next page of the same kind", () => {
  it("does not take the question about one friend to the next profile", async () => {
    befriend(ANA, "Ana");
    befriend(BEN, "Ben");
    await openAt(`/profile/${ANA}`);
    fireEvent.click(await screen.findByTitle("Remove friend"));
    expect(screen.getByText("Remove this user as a friend?")).toBeInTheDocument();

    await goTo(`/profile/${BEN}`);
    expect(await screen.findByRole("heading", { name: "Ben" })).toBeInTheDocument();
    expect(screen.queryByText("Remove this user as a friend?")).toBeNull();
    expect(h.removeFriend).not.toHaveBeenCalled();
  });

  it("shows and joins the second invite", async () => {
    await openAt("/invite/First123");
    expect(await screen.findByText("Space First123")).toBeInTheDocument();

    await goTo("/invite/Second45/space-Second45");
    expect(await screen.findByText("Space Second45")).toBeInTheDocument();
    expect(screen.queryByText("Space First123")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^Join/ }));
    expect(h.redeem).toHaveBeenCalledExactlyOnceWith("Second45");
  });
});
