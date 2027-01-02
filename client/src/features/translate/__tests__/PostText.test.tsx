/**
 * Which posts can be translated, and that it stays on the screen.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { NostrEvent } from "@/types/nostr";

const platform = vi.hoisted(() => ({ isTauri: true }));
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  get isTauri() {
    return platform.isTauri;
  },
}));
vi.mock("../engine/bergamot", () => ({
  bergamot: {
    info: async () => ({ locales: ["en"], host: "models.example" }),
    missing: () => 0,
    packs: () => [],
    translate: async (texts: string[]) => texts.map((text) => text.replace(/^.*?(@user0).*$/, "Hello $1, in English")),
  },
}));

// jsdom's WebAssembly is Node's, which has SIMD.
import { PostText } from "../PostText";

const LINK = "https://example.com/una/pagina";
const CONTENT = `Buenos días a todos, mirad ${LINK} porque vamos a hablar de música`;
const post = (tags: string[][] = []): NostrEvent => ({
  id: `${tags.flat().join("")}id`, pubkey: "ab".repeat(32), created_at: 1, kind: 1, tags, content: CONTENT, sig: "",
});

beforeEach(() => {
  platform.isTauri = true;
});

describe("PostText", () => {
  it("draws the translation in place of the text, links included, and leaves the event alone", async () => {
    const event = Object.freeze(post());
    render(<PostText event={event} content={event.content} className="body" />);
    fireEvent.click(await screen.findByRole("button", { name: "Translate from Spanish" }));
    await waitFor(() => expect(document.querySelector(".body")).toHaveTextContent("Hello"));
    expect(document.querySelector(".body")).toHaveAttribute("lang", "en");
    expect(screen.getByRole("link")).toHaveAttribute("href", LINK);
    expect(event.content).toBe(CONTENT);
  });

  it.each([
    ["belongs to a space", [["h", "space"]]],
    ["belongs to an encrypted space", [["h", `e2e1-${"ab".repeat(16)}`]]],
    ["is private", [["visibility", "private"]]],
  ])("makes no offer for one that %s", async (_, tags) => {
    render(<PostText event={post(tags)} content={CONTENT} />);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("makes none in a browser", async () => {
    platform.isTauri = false;
    render(<PostText event={post()} content={CONTENT} />);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("the places that draw a text", () => {
  const files = import.meta.glob<string>(["../../../**/*.tsx", "!../../../**/__tests__/**"], {
    query: "?raw",
    import: "default",
    eager: true,
  });
  const using = (tag: string) =>
    Object.entries(files)
      .filter(([, text]) => new RegExp(`<${tag}\\b`).test(text))
      .map(([path]) => path.split("/").pop())
      .sort();

  it("offer it for public posts, and not for messages and profiles", () => {
    expect(using("PostText")).toEqual(["EmbeddedNote.tsx", "MediaFeed.tsx", "NoteCard.tsx", "NoteThreadPage.tsx", "NotesFeed.tsx", "ThreadView.tsx"]);
    // A new view of public posts belongs in the list above. NoteCard draws a
    // shortened parent post with it, the others are messages and profiles.
    expect(using("RichContent")).toEqual([
      "ChatMessage.tsx", "ChatView.tsx", "DMMessage.tsx", "NoteCard.tsx", "PostText.tsx", "ProfilePage.tsx", "RefusedPostRow.tsx", "UserPopoverCard.tsx",
    ]);
  });
});
