/**
 * The one component that prints a NIP-05 address, and the places that use it.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import type { ComponentProps } from "react";
import { act, render, screen } from "@testing-library/react";
import { noteNip05States, resetNip05States } from "@/lib/nip05State";
import type { Nip05State } from "@/lib/api/profiles";
import { Nip05Handle } from "../Nip05Handle";

vi.mock("@/lib/api/nip05", () => ({ getNip05States: async () => ({ data: [] }) }));

const PK = "a".repeat(64);
beforeAll(() => Nip05Handle.preload());
beforeEach(resetNip05States);

async function draw(
  nip05: string | null,
  state?: Nip05State,
  props?: Partial<ComponentProps<typeof Nip05Handle>>,
) {
  if (nip05 && state) noteNip05States([{ pubkey: PK, nip05, state }]);
  // The first one is suspended for a moment even when its chunk is there.
  const { container } = await act(async () =>
    render(<Nip05Handle pubkey={PK} nip05={nip05} className="text-xs" {...props} />),
  );
  return container;
}

describe("Nip05Handle", () => {
  it("marks a confirmed address, for the eye and for a screen reader", async () => {
    const root = await draw("luna@example.com", "confirmed");
    expect(root.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(root).toHaveTextContent(/^luna@example\.com, confirmed$/);
    expect(screen.getByText(", confirmed")).toHaveClass("sr-only");
    expect(root.firstElementChild).toHaveAttribute("title", "luna@example.com, confirmed by its domain");
  });

  it("prints an unconfirmed one plain and muted", async () => {
    const root = await draw("support@some-bank.com", "unknown");
    expect(root).toHaveTextContent(/^support@some-bank\.com$/);
    expect(root.querySelector("svg")).toBeNull();
    expect(root.firstElementChild).toHaveClass("text-muted", "text-xs");
    expect(root.innerHTML).not.toContain("primary");
    expect(root.firstElementChild).toHaveAttribute("title", "support@some-bank.com, not confirmed");
  });

  it("does not show one that belongs to somebody else, only what stands in for it", async () => {
    expect(await draw("support@some-bank.com", "mismatch")).toBeEmptyDOMElement();
    expect(await draw("support@some-bank.com", "mismatch", { orKey: true })).toHaveTextContent(/^a{12}\.\.\.$/);
    expect(await draw("support@some-bank.com", "mismatch", { fallback: "Not confirmed" })).toHaveTextContent(/^Not confirmed$/);
  });

  it("shows the stand-in when there is no address, or it is none", async () => {
    for (const none of [null, "", "bob", `${String.fromCodePoint(0x202e)}moc.knab@troppus`]) {
      expect(await draw(none, undefined, { orKey: true })).toHaveTextContent(/^a{12}\.\.\.$/);
    }
  });

  it("never lets the place cut the end of the domain off", async () => {
    const root = await draw(`support@some-bank.com.${"a".repeat(45)}.evil.example`, "unknown");
    expect(root).toHaveTextContent(/\.evil\.example$/);
    expect(root.innerHTML).not.toMatch(/truncate|line-clamp|text-ellipsis|whitespace-nowrap/);
    // The whole address is one hover away.
    expect(root.firstElementChild?.getAttribute("title")).toContain("support@some-bank.com.aaa");
  });
});

describe("when its chunk cannot be loaded", () => {
  it("shows the stand-in, and the place around it stands", async () => {
    vi.resetModules();
    vi.doMock("../Nip05HandleView", () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });
    const { Nip05Handle: Broken } = await import("../Nip05Handle");
    const { container } = await act(async () =>
      render(
        <p>
          Luna <Broken pubkey={PK} nip05="luna@example.com" fallback="(no address)" />
        </p>,
      ),
    );
    vi.doUnmock("../Nip05HandleView");
    expect(container).toHaveTextContent(/^Luna \(no address\)$/);
  });
});

describe("a short one, for a list where most people have an address of ours", () => {
  it("leaves out our own domains, and no others", async () => {
    expect(await draw("Luna@thewired.app", "confirmed", { short: true })).toHaveTextContent(/^luna, confirmed$/);
    expect(await draw("luna@soot.win", "unknown", { short: true })).toHaveTextContent(/^luna$/);
    for (const foreign of ["luna@example.com", "luna@thewired.app.evil.example", "luna@xthewired.app", "example.com"]) {
      expect(await draw(foreign, "confirmed", { short: true })).toHaveTextContent(`${foreign}, confirmed`);
    }
    // The hidden part is one hover away.
    const root = await draw("luna@thewired.app", "confirmed", { short: true });
    expect(root.firstElementChild).toHaveAttribute("title", "luna@thewired.app, confirmed by its domain");
  });
});

// Every source file as text (tests and type declarations excluded).
const RAW = import.meta.glob<string>(["../../../**/*.{ts,tsx}", "!../../../**/__tests__/**", "!../../../**/*.test.{ts,tsx}"], {
  query: "?raw",
  import: "default",
  eager: true,
});

describe("the places that show an address", () => {
  /** The person's own editor, which shows what is being typed. */
  const EDITOR = /\/(ProfileWizard|ProfileSettingsTab|ProfileEditModal|Nip05DomainChoice)\.tsx$/;

  it("print it through Nip05Handle, never by themselves", () => {
    const printed: string[] = [];
    for (const [file, text] of Object.entries(RAW)) {
      if (!file.endsWith(".tsx") || EDITOR.test(file)) continue;
      const rest = text
        .replace(/\bnip05=\{[^}]*\}/g, "") // handed to the component
        .replace(/\.nip05 &&/g, "") // whether there is one
        .replace(/\.nip05\?*\.toLowerCase\(\)\.includes/g, "") // found by what was typed
        .replace(/(useNip05Handle|verifierFor)\([^)]*\)/g, ""); // whether it may be shown
      if (/\.nip05\b/.test(rest)) printed.push(file);
    }
    expect(printed).toEqual([]);
  });

  it("are all of these", () => {
    const users = Object.entries(RAW)
      .filter(([, text]) => /<Nip05Handle\b/.test(text))
      .map(([file]) => file.split("/").pop());
    expect(users.sort()).toEqual([
      "AlbumDetail.tsx",
      "ArtistDetail.tsx",
      "CreateSpaceModal.tsx",
      "DMContactPanel.tsx",
      "DMConversation.tsx",
      "DMSidebar.tsx",
      "FeaturedArtistsInput.tsx",
      "InviteGenerateModal.tsx",
      "MembersTab.tsx",
      "MentionAutocomplete.tsx",
      "NewDMModal.tsx",
      "NoteThreadPage.tsx",
      "PersonRow.tsx",
      "ProfilePage.tsx",
      "UserPopoverCard.tsx",
      "UserSearchResultItem.tsx",
    ]);
  });
});
