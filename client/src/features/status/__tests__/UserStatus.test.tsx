/** The part in the startup bundle: it waits, loads the rest, and may fail. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

const h = vi.hoisted(() => ({ loads: 0, fails: false }));

beforeEach(() => {
  vi.resetModules();
  // The clock starts with the test, as `performance` does with the app.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  h.loads = 0;
  h.fails = false;
  vi.doMock("../UserStatusView", () => {
    h.loads += 1;
    if (h.fails) throw new Error("Failed to fetch dynamically imported module");
    return { UserStatusView: ({ pubkey }: { pubkey: string }) => <i>{pubkey}</i> };
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.doUnmock("../UserStatusView");
});

/** Let time pass, and what was imported meanwhile be drawn. */
async function wait(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
  await act(() => vi.dynamicImportSettled());
}

describe("the place for a status", () => {
  it("loads nothing in the first ten seconds of the app, and then once for all places", async () => {
    const { UserStatus } = await import("../UserStatus");
    const { container } = render(
      <>
        <UserStatus pubkey="ana" on="row" />
        <UserStatus pubkey="ben" on="row" />
      </>,
    );
    await wait(9_900);
    expect(h.loads).toBe(0);
    expect(container).toBeEmptyDOMElement();
    await wait(200);
    expect(h.loads).toBe(1);
    expect(container).toHaveTextContent("anaben");
  });

  it("keeps nobody waiting who opens the first one later", async () => {
    const { UserStatus } = await import("../UserStatus");
    await vi.advanceTimersByTimeAsync(60_000);
    const { container } = render(<UserStatus pubkey="ana" on="card" />);
    await wait(10);
    expect(container).toHaveTextContent("ana");
  });

  it("stays empty when that fails, and takes nothing around it along", async () => {
    h.fails = true;
    const { UserStatus } = await import("../UserStatus");
    const { container } = render(
      <p>
        Ana <UserStatus pubkey="ana" on="row" />
      </p>,
    );
    await wait(10_100);
    expect(h.loads).toBeGreaterThan(0);
    expect(container.innerHTML).toBe("<p>Ana </p>");
  });
});
