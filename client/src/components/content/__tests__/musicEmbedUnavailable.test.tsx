/** The card of a release the reader can't open, and its button to ask the artist. */
import "@testing-library/jest-dom/vitest";
import { describe, it, expect, afterEach, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { BoundaryResetContext } from "@/components/ui/boundaryReset";
import { getCrashRecords, resetCrashLogForTests } from "@/lib/crash/crashLog";
import { setLazyImportsFailingForTests } from "@/lib/lazyWithRetry";
import { login } from "@/store/slices/identitySlice";
import { MusicEmbedCard } from "../MusicEmbedCard";

vi.mock("@/lib/api/music", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/music")>()),
  resolveMusic: async () => {
    throw new Error("not found");
  },
}));
vi.mock("@/features/music/listenRequests", () => ({
  requestListenAccess: () => async () => {},
  forgetListenAccessRequest: () => async () => {},
  hydrateListenAccessRequests: () => async () => {},
  checkListenAccessRequests: () => async () => {},
  loadIncomingListenRequests: () => async () => {},
}));

afterEach(() => {
  setLazyImportsFailingForTests(false);
  resetCrashLogForTests();
  vi.restoreAllMocks();
});

describe("a release the reader can't open", () => {
  it("keeps its card when the button can't be loaded, and has the button after the next page", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    setLazyImportsFailingForTests(true);
    const store = createTestStore();
    store.dispatch(login({ pubkey: "a".repeat(64), signerType: "nip07" }));
    const card = (page: string) => (
      <BoundaryResetContext.Provider value={page}>
        <MusicEmbedCard kind={31683} pubkey={"b".repeat(64)} identifier="spiral" />
      </BoundaryResetContext.Provider>
    );

    const { rerender } = renderWithProviders(card("one"), { store });
    await waitFor(() => expect(getCrashRecords().map((r) => r.boundary)).toEqual(["inline:request-access"]));
    expect(screen.getByText("Track unavailable")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Request Access" })).toBeNull();

    setLazyImportsFailingForTests(false);
    rerender(card("two"));
    expect(await screen.findByRole("button", { name: "Request Access" })).toBeInTheDocument();
    expect(screen.getByText("Track unavailable")).toBeInTheDocument();
  });
});
