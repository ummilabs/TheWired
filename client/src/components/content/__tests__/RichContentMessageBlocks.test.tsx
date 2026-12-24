/**
 * Block-level markdown in chat and DM messages (`layout="message"`): the
 * renderer is a chunk of its own, so a message first draws as it always did
 * and is redrawn with its blocks once the chunk is in.
 */
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { Provider } from "react-redux";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { nip19 } from "nostr-tools";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { RichContent } from "../RichContent";

vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: null }) }));

const PK = "a".repeat(64);
const RELEASE = "https://github.com/ummilabs/TheWired/releases/tag/v0.8.3";

const ANNOUNCEMENT = [
  "# ⚠️ Windows users: install 0.8.3 by hand, once",
  "",
  "Versions of **The Wired** before **0.8.3** can no longer update themselves on Windows.",
  "",
  "## The fix (same for everyone on Windows)",
  "",
  `1. **Download** the 0.8.3 installer: [The Wired v0.8.3](${RELEASE})`,
  "2. **Run it** over your existing copy. You don't need to uninstall first.",
  '3. If it says "The Wired is running! Click OK to kill it", click **OK**.',
  "",
  '> **Your account and key stay.** Leave **"Delete the application data"** unticked.',
  "",
  "## Which version do I have?",
  "",
  "Open **Settings → App**.",
  "",
  "---",
  "",
  "From 0.8.3 on, updates inside the app work again.",
].join("\n");

function Where() {
  const loc = useLocation();
  return <div data-testid="where">{loc.pathname}</div>;
}

function renderContent(content: string, layout?: "message") {
  return render(
    <Provider store={createTestStore()}>
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route
            path="*"
            element={
              <>
                <div data-testid="body">
                  <RichContent content={content} layout={layout} />
                </div>
                <Where />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </Provider>,
  );
}

/** Long enough for the renderer's chunk to arrive, had anything asked for it. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("block markdown in a message", () => {
  // First in the file on purpose: the chunk has not been loaded yet.
  it("draws the message as typed until the renderer is in, then with its blocks", async () => {
    renderContent(ANNOUNCEMENT, "message");
    const body = screen.getByTestId("body");
    expect(body.textContent).toContain("## The fix");
    expect(screen.queryByRole("heading")).toBeNull();

    const title = await screen.findByRole("heading", { name: /Windows users: install 0\.8\.3 by hand, once/ });
    // A message's headings rank below the app's own.
    expect(title.getAttribute("aria-level")).toBe("4");
    expect(screen.getByRole("heading", { name: "The fix (same for everyone on Windows)" }).getAttribute("aria-level")).toBe("5");
    expect(screen.getAllByRole("heading")).toHaveLength(3);

    const rows = screen.getAllByRole("listitem");
    expect(rows.map((row) => row.firstElementChild?.textContent)).toEqual(["1.", "2.", "3."]);
    // Inline marks still apply inside a row.
    expect(within(rows[0]).getByText("Download").tagName).toBe("STRONG");

    const link = within(rows[0]).getByRole("link", { name: "The Wired v0.8.3" });
    expect(link.getAttribute("href")).toBe(RELEASE);
    expect(link.getAttribute("title")).toBe(RELEASE);
    expect(link.getAttribute("target")).toBe("_blank");
    // The host it really leads to is printed next to the label.
    expect(rows[0].textContent).toContain("The Wired v0.8.3 (github.com)");

    expect(body.querySelector("blockquote")?.textContent).toBe(
      'Your account and key stay. Leave "Delete the application data" unticked.',
    );
    expect(screen.getAllByRole("separator")).toHaveLength(1);

    // None of the marks is left as text.
    expect(body.textContent).not.toMatch(/#|\]\(|---|^>|\n>/);
  });

  it("draws a label's mention as a name, not as a second button in the link", async () => {
    renderContent(`[ask nostr:${nip19.npubEncode(PK)}](https://example.com/faq)`, "message");
    const link = await screen.findByRole("link", { name: "ask @aaaaaaaa..." });
    expect(within(link).queryByRole("button")).toBeNull();
    fireEvent.click(link);
    expect(screen.getByTestId("where").textContent).toBe("/");
  });

  it("draws a code block that holds an address and a comment as code", async () => {
    renderContent("```sh\ncurl -O https://example.com/a.sh\n# run it\n- x\n```", "message");
    await settle();
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByTestId("body").querySelector("pre code")?.textContent).toBe(
      "curl -O https://example.com/a.sh\n# run it\n- x\n",
    );
  });

  it("leaves a code block whole", async () => {
    renderContent("run this:\n```\n# not a heading\n- not a row\n```", "message");
    await settle();
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("listitem")).toBeNull();
    expect(screen.getByTestId("body").querySelector("pre")?.textContent).toBe("# not a heading\n- not a row\n");
  });

  it("keeps mentions and plain links working inside a block", async () => {
    renderContent(`> ask nostr:${nip19.npubEncode(PK)} or read https://example.com/faq`, "message");
    await settle();
    const quote = screen.getByTestId("body").querySelector("blockquote") as HTMLElement;
    expect(within(quote).getByRole("link", { name: "https://example.com/faq" })).toBeTruthy();
    expect(quote.textContent).toMatch(/^ask @.+ or read https:\/\/example\.com\/faq$/);
  });

  it("opens a masked link to the platform's own pages in the app", async () => {
    const url = `https://thewired.app/profile/${nip19.npubEncode(PK)}`;
    renderContent(`see [her profile](${url})`, "message");
    const link = await screen.findByRole("link", { name: "her profile" });
    expect(link.getAttribute("href")).toBe(url);
    expect(link.getAttribute("title")).toBe(url);
    fireEvent.click(link);
    expect(screen.getByTestId("where").textContent).toBe(`/profile/${PK}`);
  });

  it("shows a link whose label is itself an address exactly as typed", async () => {
    renderContent("[www.github.com](https://evil.example/x)", "message");
    await settle();
    expect(screen.getByTestId("body").textContent).toBe("[www.github.com](https://evil.example/x)");
    expect(screen.getByRole("link").textContent).toBe("https://evil.example/x");
  });

  it("keeps the printed host out of reach of a direction override in the label", async () => {
    // U+202E, built from its code point so no tool or editor rewrites it.
    const override = String.fromCharCode(0x202e);
    renderContent(`[click here${override}](https://evil.example/x)`, "message");
    const link = await screen.findByRole("link");
    expect(link.getAttribute("href")).toBe("https://evil.example/x");
    // The label is isolated, and so is the host, which reads left to right.
    expect(link.firstElementChild?.tagName).toBe("BDI");
    const host = link.nextElementSibling;
    expect(host?.tagName).toBe("BDI");
    expect(host?.getAttribute("dir")).toBe("ltr");
    expect(host?.textContent).toBe("(evil.example)");
  });

  it("draws a message with no block marks as before", async () => {
    renderContent("just **words**\n\nand a second line", "message");
    await settle();
    const text = screen.getByTestId("body").querySelector(".whitespace-pre-wrap") as HTMLElement;
    expect(text.textContent).toBe("just words\n\nand a second line");
    // The run of segments sits directly in the text container: no block wrapper.
    expect(text.querySelector("div")).toBeNull();
  });
});

describe("block markdown outside messages", () => {
  it("is not applied to notes", async () => {
    renderContent(`# Title\n\n- a\n> b\n[c](${RELEASE})`);
    await settle();
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("listitem")).toBeNull();
    expect(screen.getByTestId("body").querySelector("blockquote")).toBeNull();
    expect(screen.getByRole("link").textContent).toBe(RELEASE);
  });
});
