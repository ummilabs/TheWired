/**
 * The two mounts of the banner against one store: the shell's strip, and the
 * one at the app root for screens with no shell. Only one of them ever draws.
 */
import { describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { ProjectNotice } from "@ishtarservices/shared-types/notices";
import type { NoticeSnapshot, NoticeStore } from "@/features/notices/noticeStore";

const NOTICE: ProjectNotice = { id: "a", severity: "warning", text: "Voice calls are unreliable today.", expires_at: 2_000_000_000 };

const fake = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { snapshot: { notices: [], inShell: false } as unknown, shells: 0, dismissed: [] as string[] };
  return { listeners, state };
});

function set(notices: ProjectNotice[]) {
  fake.state.snapshot = { notices, inShell: fake.state.shells > 0 } satisfies NoticeSnapshot;
  for (const listener of fake.listeners) listener();
}

vi.mock("@/features/notices/noticeStore", () => {
  const store: NoticeStore = {
    subscribe(listener) {
      fake.listeners.add(listener);
      return () => fake.listeners.delete(listener);
    },
    getSnapshot: () => fake.state.snapshot as NoticeSnapshot,
    dismiss: (id) => {
      fake.state.dismissed.push(id);
    },
    enterShell() {
      fake.state.shells += 1;
      const now = fake.state.snapshot as NoticeSnapshot;
      fake.state.snapshot = { notices: now.notices, inShell: true };
      for (const listener of fake.listeners) listener();
      return () => {
        fake.state.shells -= 1;
        const then = fake.state.snapshot as NoticeSnapshot;
        fake.state.snapshot = { notices: then.notices, inShell: fake.state.shells > 0 };
        for (const listener of fake.listeners) listener();
      };
    },
    check: async () => {},
    describe: () => ({}),
  };
  return { noticeStore: () => store };
});

import { ProjectNoticeBar } from "../ProjectNoticeBar";

function App({ shell }: { shell: boolean }) {
  return (
    <MemoryRouter>
      {shell && (
        <div data-testid="shell">
          <ProjectNoticeBar />
        </div>
      )}
      <div data-testid="root">
        <ProjectNoticeBar floating />
      </div>
    </MemoryRouter>
  );
}

describe("the banner's two mounts", () => {
  it("shows the notice over a screen with no shell, and inside the shell once there is one", async () => {
    const view = render(<App shell={false} />);
    act(() => set([NOTICE]));
    expect(screen.getAllByRole("region")).toHaveLength(1);
    expect(screen.getByTestId("root")).toHaveTextContent("Voice calls are unreliable today.");

    // Signing in: the shell arrives, and the root banner is gone in the same commit.
    view.rerender(<App shell />);
    expect(screen.getAllByRole("region")).toHaveLength(1);
    expect(screen.getByTestId("shell")).toHaveTextContent("Voice calls are unreliable today.");
    expect(screen.getByTestId("root")).toBeEmptyDOMElement();

    // Signing out: back over the login screen.
    view.rerender(<App shell={false} />);
    expect(screen.getAllByRole("region")).toHaveLength(1);
    expect(screen.getByTestId("root")).toHaveTextContent("Voice calls are unreliable today.");
    expect(fake.state.shells).toBe(0);
    view.unmount();
    expect(fake.listeners.size).toBe(0);
  });

  it("dismisses through the store", async () => {
    render(<App shell />);
    act(() => set([NOTICE]));
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(fake.state.dismissed).toEqual(["a"]);
  });
});
