import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { PROJECT_NOTICE_LINKS, type ProjectNotice, type ProjectNoticeLinks } from "@ishtarservices/shared-types/notices";
import { expectNoAxeViolations } from "@/__tests__/helpers/axe";
import { APP_LINK_ATTR } from "@/hooks/useExternalLinkHandler";
import { UpdateOverlay } from "@/components/UpdateOverlay";
import { NOTICE_STRIP_MS, NoticeStrip } from "../ProjectNoticeBar";

const RELEASES = "https://github.com/ummilabs/TheWired/releases/latest";
const LINKS: ProjectNoticeLinks = {
  ...PROJECT_NOTICE_LINKS,
  spaces: { host: "thewired.app", ids: ["wired-hq"] },
};

function notice(id: string, overrides: Partial<ProjectNotice> = {}): ProjectNotice {
  return { id, severity: "info", text: `Text of ${id}.`, expires_at: 2_000_000_000, ...overrides };
}

const ALL: ProjectNotice[] = [
  notice("crit", {
    severity: "critical",
    text: "The in-app update does not work in this version.",
    action: { url: RELEASES, label: "update" },
  }),
  notice("warn", { severity: "warning", text: "Voice calls are unreliable today.", action: { url: "https://thewired.app/support" } }),
  notice("info", { text: "The relay restarts tonight at 02:00 UTC." }),
];

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

function mount(notices: ProjectNotice[], props: { floating?: boolean; onDismiss?: (id: string) => void } = {}) {
  const onDismiss = props.onDismiss ?? vi.fn();
  const view = render(
    <MemoryRouter initialEntries={["/start"]}>
      <NoticeStrip notices={notices} links={LINKS} floating={props.floating} onDismiss={onDismiss} />
      <Where />
    </MemoryRouter>,
  );
  return { ...view, onDismiss };
}

function row(id: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-notice="${id}"]`);
  if (!found) throw new Error(`no row for ${id}`);
  return found;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

describe("what a notice looks like", () => {
  it("names its severity in words, not only in colour, and picks the live-region role by it", () => {
    mount(ALL);
    const expected = [
      ["crit", "critical", "Urgent", "alert"],
      ["warn", "warning", "Warning", "status"],
      ["info", "info", "Notice", "status"],
    ] as const;
    for (const [id, severity, label, role] of expected) {
      const el = row(id);
      expect(el.dataset.severity).toBe(severity);
      const message = within(el).getByRole(role);
      expect(message).toHaveTextContent(new RegExp(`^${label}:`));
      // The icon is decoration: the label carries the meaning.
      expect(el.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    }
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("is a labelled region", () => {
    mount(ALL);
    expect(screen.getByRole("region", { name: "Notices from The Wired" })).toBeInTheDocument();
  });

  it("renders the text as text: markup in a notice is shown, never interpreted", () => {
    const text = '<img src=x onerror=alert(1)> **bold** [link](https://evil.example) <a href="https://evil.example">x</a>';
    const { container } = mount([notice("raw", { text })]);
    expect(within(row("raw")).getByRole("status")).toHaveTextContent(text);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("strong, em, b")).toBeNull();
  });

  it("the action's words are the app's own", () => {
    mount([
      notice("a", { action: { url: RELEASES, label: "update" } }),
      notice("b", { action: { url: RELEASES, label: "read" } }),
      notice("c", { action: { url: RELEASES } }),
      notice("d", { action: { url: RELEASES, label: "Click here to win" } }),
    ]);
    expect(within(row("a")).getByRole("link")).toHaveTextContent(/^Get the update/);
    for (const id of ["b", "c", "d"]) expect(within(row(id)).getByRole("link")).toHaveTextContent(/^Read more/);
    expect(document.body).not.toHaveTextContent("Click here to win");
  });

  it("an outside link opens in a new context, with no opener and no referrer", () => {
    mount([notice("a", { action: { url: RELEASES, label: "update" } })]);
    const link = within(row("a")).getByRole("link");
    expect(link).toHaveAttribute("href", RELEASES);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveAccessibleName("Get the update, opens in your browser");
  });

  it("never renders a link the allowlist does not return, even if one reached the row", () => {
    mount([
      notice("a", { action: { url: "https://evil.example/update" } }),
      notice("b", { action: { url: "javascript:alert(1)" } }),
      notice("c", { action: { url: "https://thewired.app/space/someone-elses" } }),
      notice("d", { action: { url: "https://github.com/ummilabs/TheWired/releases/../../../evil" } }),
    ]);
    expect(screen.queryAllByRole("link")).toEqual([]);
  });

  it("has no accessibility violations, in the shell and outside it", async () => {
    const shell = mount(ALL);
    await expectNoAxeViolations(shell.container);
    shell.unmount();
    const outside = mount(ALL, { floating: true });
    await expectNoAxeViolations(outside.container);
  });

  it("one broken notice does not take the others down", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mount([notice("bad", { severity: "bogus" as never }), notice("good")]);
    expect(document.querySelector('[data-notice="bad"]')).toBeNull();
    expect(within(row("good")).getByRole("status")).toHaveTextContent("Text of good.");
  });
});

describe("dismissing", () => {
  it("by mouse", async () => {
    const { onDismiss } = mount(ALL);
    await userEvent.click(within(row("warn")).getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledWith("warn");
  });

  it("by keyboard: every control is reached with Tab and worked with Enter or Space", async () => {
    const user = userEvent.setup();
    const { onDismiss } = mount(ALL);
    await user.tab();
    expect(document.activeElement).toBe(within(row("crit")).getByRole("link"));
    await user.tab();
    expect(document.activeElement).toBe(within(row("crit")).getByRole("button", { name: "Hide for now" }));
    await user.keyboard("{Enter}");
    expect(onDismiss).toHaveBeenLastCalledWith("crit");
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(within(row("warn")).getByRole("button", { name: "Dismiss" }));
    await user.keyboard(" ");
    expect(onDismiss).toHaveBeenLastCalledWith("warn");
  });

  it("a critical notice says it is only put away; the others say dismiss", () => {
    mount(ALL);
    const hide = within(row("crit")).getByRole("button", { name: "Hide for now" });
    expect(hide).toHaveAccessibleDescription(/The in-app update does not work/);
    expect(within(row("crit")).queryByRole("button", { name: "Dismiss" })).toBeNull();
    const dismiss = within(row("info")).getByRole("button", { name: "Dismiss" });
    expect(dismiss).toHaveAccessibleDescription(/The relay restarts tonight/);
  });

  it("hands the keyboard focus to the next notice", async () => {
    const user = userEvent.setup();
    function Host() {
      const [list, setList] = useState([ALL[1], ALL[2]]);
      return (
        <NoticeStrip notices={list} links={LINKS} onDismiss={(id) => setList((now) => now.filter((n) => n.id !== id))} />
      );
    }
    render(
      <MemoryRouter>
        <Host />
      </MemoryRouter>,
    );
    within(row("warn")).getByRole("button", { name: "Dismiss" }).focus();
    await user.keyboard("{Enter}");
    expect(document.querySelector('[data-notice="warn"]')).toBeNull();
    expect(document.activeElement).toBe(within(row("info")).getByRole("button", { name: "Dismiss" }));
  });
});

describe("the strip in the shell", () => {
  it("draws nothing when there is nothing to show", () => {
    const { container } = mount([]);
    expect(container.querySelector("section")).toBeNull();
  });

  it("is part of the layout, opens from nothing and never covers the app", () => {
    mount([ALL[2]]);
    const strip = screen.getByRole("region");
    expect(strip.className).toContain("grid-rows-[1fr]");
    expect(strip.className).toContain("transition-[grid-template-rows]");
    expect(strip.className).toContain("motion-reduce:transition-none");
    expect(strip.className).not.toContain("fixed");
  });

  it("closes before it goes: the last rows stay until it has shut", () => {
    vi.useFakeTimers();
    const view = mount([ALL[2]]);
    view.rerender(
      <MemoryRouter>
        <NoticeStrip notices={[]} links={LINKS} onDismiss={() => {}} />
      </MemoryRouter>,
    );
    const strip = screen.getByRole("region");
    expect(strip.className).toContain("grid-rows-[0fr]");
    expect(row("info")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(NOTICE_STRIP_MS);
    });
    expect(screen.queryByRole("region")).toBeNull();
  });
});

describe("outside the shell", () => {
  it("is pinned over the screen and goes at once", () => {
    const view = mount([ALL[0]], { floating: true });
    expect(screen.getByRole("region").className).toContain("fixed");
    view.rerender(
      <MemoryRouter>
        <NoticeStrip notices={[]} links={LINKS} floating onDismiss={() => {}} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("region")).toBeNull();
  });
});

describe("on the update screen", () => {
  // jsdom has no layers to look at, so the two are compared by the z-index they ask for.
  const layer = (el: Element | null) => Number(/z-\[(\d+)\]/.exec(el?.className ?? "")?.[1]);

  it("is above it: both are fixed to the window, and that screen is opaque", () => {
    render(
      <MemoryRouter>
        <UpdateOverlay status="error" version="9.9.9" progress={null} error="It did not install." onSkip={() => {}} />
        <NoticeStrip notices={[ALL[0]]} links={LINKS} floating onDismiss={() => {}} />
      </MemoryRouter>,
    );
    const overlay = screen.getByText("Version 9.9.9 could not be installed").closest(".fixed");
    expect(overlay?.className).toContain("inset-0");
    expect(layer(screen.getByRole("region"))).toBeGreaterThan(layer(overlay));
  });
});

describe("a link to one of the project's spaces", () => {
  const SPACE = "https://thewired.app/space/wired-hq/channel/announcements";
  const spaceNotice = notice("s", { action: { url: SPACE } });

  it("opens inside the app when the shell is there", async () => {
    mount([spaceNotice]);
    const link = within(row("s")).getByRole("link", { name: "Read more" });
    expect(link).toHaveAttribute("href", SPACE);
    expect(link).toHaveAttribute(APP_LINK_ATTR);
    expect(link).not.toHaveAttribute("target");
    await userEvent.click(link);
    expect(screen.getByTestId("where")).toHaveTextContent("/space/wired-hq/channel/announcements");
  });

  it("a click with a modifier key is left alone: the person asked for the web page", () => {
    mount([spaceNotice]);
    fireEvent.click(within(row("s")).getByRole("link"), { metaKey: true });
    expect(screen.getByTestId("where")).toHaveTextContent("/start");
  });

  it("is the web page where there is no shell to open it in", () => {
    mount([spaceNotice], { floating: true });
    const link = within(row("s")).getByRole("link");
    expect(link).toHaveAttribute("href", SPACE);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).not.toHaveAttribute(APP_LINK_ATTR);
  });
});

describe("in the desktop app, on a screen with no shell", () => {
  // The shell's link handler is not mounted on the login or update screen, so
  // the banner sends its own link to the system browser.
  it("opens an outside link in the system browser and never navigates the window", async () => {
    vi.resetModules();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const opener = await import("@tauri-apps/plugin-opener");
    const openUrl = vi.mocked(opener.openUrl);
    openUrl.mockClear();
    const { NoticeStrip: DesktopStrip } = await import("../ProjectNoticeBar");
    render(
      <MemoryRouter>
        <DesktopStrip notices={[ALL[0]]} links={LINKS} floating onDismiss={() => {}} />
      </MemoryRouter>,
    );
    const link = within(row("crit")).getByRole("link");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => {
      link.dispatchEvent(click);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(click.defaultPrevented).toBe(true);
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(RELEASES);
  });
});
