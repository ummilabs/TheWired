/**
 * Links to the platform's own hosts inside content: a shared post renders as
 * an embedded card, and a profile or space link opens in the app instead of a
 * new browser tab. Every other link still opens outside.
 */
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { nip19 } from "nostr-tools";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { RichContent } from "../RichContent";

vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));
vi.mock("../EmbeddedNote", () => ({
  EmbeddedNote: ({ idRef, addrRef }: { idRef?: { id: string }; addrRef?: { identifier: string } }) => (
    <div data-testid="embedded-note" data-id={idRef?.id ?? addrRef?.identifier} />
  ),
}));

const ID = "e".repeat(64);
const PK = "a".repeat(64);

function Where() {
  const loc = useLocation();
  return <div data-testid="where">{loc.pathname}</div>;
}

function renderContent(content: string) {
  return render(
    <Provider store={createTestStore()}>
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route
            path="*"
            element={
              <>
                <RichContent content={content} />
                <Where />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </Provider>,
  );
}

describe.each(["https://thewired.app", "https://soot.win"])("RichContent with %s links", (origin) => {
  it("embeds a shared note", () => {
    renderContent(`${origin}/${nip19.neventEncode({ id: ID, author: PK })}`);
    expect(screen.getByTestId("embedded-note").dataset.id).toBe(ID);
  });

  it("embeds a /note/ link", () => {
    renderContent(`${origin}/note/${nip19.noteEncode(ID)}`);
    expect(screen.getByTestId("embedded-note").dataset.id).toBe(ID);
  });

  it("opens a profile link in the app", () => {
    renderContent(`see ${origin}/profile/${nip19.npubEncode(PK)}`);
    const link = screen.getByRole("link");
    // Copying the link still copies the web URL.
    expect(link.getAttribute("href")).toBe(`${origin}/profile/${nip19.npubEncode(PK)}`);
    expect(link.getAttribute("target")).toBeNull();
    fireEvent.click(link);
    expect(screen.getByTestId("where").textContent).toBe(`/profile/${PK}`);
  });

  it("opens a space link in the app", () => {
    renderContent(`${origin}/space/abc/channel/ch1`);
    fireEvent.click(screen.getByRole("link"));
    expect(screen.getByTestId("where").textContent).toBe("/space/abc/channel/ch1");
  });
});

describe("RichContent with other links", () => {
  it("opens them outside the app", () => {
    renderContent("https://example.com/profile/x");
    const link = screen.getByRole("link");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(screen.queryByTestId("embedded-note")).toBeNull();
  });
});
