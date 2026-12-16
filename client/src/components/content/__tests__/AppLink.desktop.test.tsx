/**
 * In the desktop app every anchor click first meets the global external-link
 * handler (capture phase, on the document), which sends a different-origin
 * href to the system browser and stops the event. A platform link's href is
 * its thewired.app / soot.win URL, so without its marker the handler would
 * take a plain click before AppLink could navigate. These tests run the real
 * handler as the desktop app does.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { nip19 } from "nostr-tools";
import { parsePlatformLink } from "@/lib/content/platformLinks";

const PK = "a".repeat(64);
const PROFILE = `https://soot.win/profile/${nip19.npubEncode(PK)}`;
const SPACE = "https://thewired.app/space/my-space/channel/general";
const MUSIC = `https://thewired.app/music/track/${PK}/my-song`;

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

async function mountDesktop(url: string) {
  vi.resetModules();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  const opener = await import("@tauri-apps/plugin-opener");
  const { useExternalLinkHandler } = await import("@/hooks/useExternalLinkHandler");
  const { AppLink } = await import("../AppLink");
  const link = parsePlatformLink(url);
  if (!link || !("path" in link)) throw new Error(`not an app link: ${url}`);
  function Handler() {
    useExternalLinkHandler();
    return null;
  }
  const view = render(
    <MemoryRouter initialEntries={["/start"]}>
      <Handler />
      <AppLink url={url} path={link.path} />
      <Where />
    </MemoryRouter>,
  );
  const openUrl = vi.mocked(opener.openUrl);
  openUrl.mockClear();
  return { openUrl, path: link.path, unmount: view.unmount };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("AppLink in the desktop app", () => {
  let unmount: () => void = () => {};

  beforeEach(() => {
    unmount = () => {};
  });
  afterEach(() => {
    unmount();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it.each([
    ["profile", PROFILE, `/profile/${PK}`],
    ["space", SPACE, "/space/my-space/channel/general"],
    ["music", MUSIC, `/music/track/${PK}/my-song`],
  ])("opens a %s link in the app, not the browser", async (_name, url, expected) => {
    const m = await mountDesktop(url);
    unmount = m.unmount;
    expect(m.path).toBe(expected);
    const notPrevented = fireEvent.click(screen.getByText(url));
    expect(notPrevented).toBe(false); // the webview never follows the href
    expect(screen.getByTestId("where").textContent).toBe(expected);
    await flush();
    expect(m.openUrl).not.toHaveBeenCalled();
  });

  it("sends a modifier click to the system browser and stays put", async () => {
    const m = await mountDesktop(PROFILE);
    unmount = m.unmount;
    fireEvent.click(screen.getByText(PROFILE), { metaKey: true });
    await vi.waitFor(() => expect(m.openUrl).toHaveBeenCalledWith(PROFILE));
    expect(screen.getByTestId("where").textContent).toBe("/start");
  });

  it("still sends an ordinary external link to the browser", async () => {
    const m = await mountDesktop(PROFILE);
    unmount = m.unmount;
    const a = document.createElement("a");
    a.setAttribute("href", "https://example.com/page");
    a.textContent = "external";
    document.body.appendChild(a);
    fireEvent.click(a);
    a.remove();
    await vi.waitFor(() => expect(m.openUrl).toHaveBeenCalledWith("https://example.com/page"));
    expect(screen.getByTestId("where").textContent).toBe("/start");
  });
});
