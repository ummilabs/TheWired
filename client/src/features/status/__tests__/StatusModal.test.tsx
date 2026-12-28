/** The dialog that sets, changes and clears one's own status. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import type { RootState } from "@/store";
import type { Status } from "../status";

const h = vi.hoisted(() => ({
  mine: undefined as Status | undefined,
  changed: undefined as undefined | (() => void),
  write: vi.fn(),
}));

vi.mock("../statusStore", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useStatuses: () => ({
      general: useSyncExternalStore(
        (changed) => {
          h.changed = changed;
          return () => {};
        },
        () => h.mine,
      ),
    }),
    writeStatus: h.write,
  };
});

import { StatusModal } from "../StatusModal";

const NOW = new Date(2026, 5, 15, 14, 0, 0).getTime();
const seconds = NOW / 1000;
const signedIn = { identity: { pubkey: "a".repeat(64) } as unknown as RootState["identity"] };

let onClose: ReturnType<typeof vi.fn<() => void>>;
const open = () => renderWithProviders(<StatusModal onClose={onClose} />, { preloadedState: signedIn });
const text = () => screen.getByLabelText("What are you up to?");
const end = () => screen.getByLabelText("Goes away");
const chosenEnd = () => (end() as HTMLSelectElement).selectedOptions[0].textContent;
const type = (value: string) => fireEvent.change(text(), { target: { value } });
const pick = (name: string) => fireEvent.change(end(), { target: { value: name } });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const arrives = (status: Status | undefined) => act(() => ((h.mine = status), h.changed?.()));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  h.mine = undefined;
  h.write.mockReset().mockResolvedValue(undefined);
  onClose = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("setting a status", () => {
  it.each([
    ["In 30 minutes", seconds + 30 * 60],
    ["In 1 hour", seconds + 60 * 60],
    ["In 4 hours", seconds + 4 * 60 * 60],
    ["At the end of today", new Date(2026, 5, 16).getTime() / 1000],
    ["In a week", seconds + 7 * 24 * 60 * 60],
    ["Never", undefined],
  ])("goes away: %s", async (name, expires) => {
    open();
    type("In the studio");
    pick(name);
    click("Save");
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(h.write).toHaveBeenCalledExactlyOnceWith("In the studio", expires);
  });

  it("goes away at the end of today when nothing else is chosen", () => {
    open();
    expect(chosenEnd()).toBe("At the end of today");
  });

  it("wants something to be written", () => {
    open();
    expect(text()).toHaveAttribute("maxlength", "100");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    type("  \u200B ");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Clear status" })).toBeNull();
  });

  it("stays open with the reason when it could not be saved", async () => {
    h.write.mockRejectedValueOnce(new Error("None of your relays answered. Try again in a moment."));
    open();
    type("Here");
    click("Save");
    expect(await screen.findByRole("alert")).toHaveTextContent("None of your relays answered");
    expect(onClose).not.toHaveBeenCalled();
    expect(text()).toHaveValue("Here");
    click("Save");
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("cannot be sent twice", () => {
    h.write.mockReturnValue(new Promise(() => {}));
    open();
    type("Here");
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.click(save);
    // Enter does not send a form whose submit button is disabled either.
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(h.write).toHaveBeenCalledOnce();
  });
});

describe("changing the one there is", () => {
  const lunch: Status = { id: "1", text: "Lunch", expires: seconds + 1_800 };

  it("starts from its text and its end, which stays the same to the second", async () => {
    h.mine = lunch;
    open();
    expect(text()).toHaveValue("Lunch");
    type("Long lunch");
    click("Save");
    await waitFor(() => expect(h.write).toHaveBeenCalledExactlyOnceWith("Long lunch", lunch.expires));
  });

  it("says that one without an end never goes away", () => {
    h.mine = { id: "1", text: "In the studio" };
    open();
    expect(chosenEnd()).toBe("Never");
  });

  it("shows one that arrives a moment later", () => {
    open();
    arrives({ id: "1", text: "In the studio" });
    expect(text()).toHaveValue("In the studio");
    expect(chosenEnd()).toBe("Never");
  });

  it("changes nothing under the person's hands", () => {
    open();
    type("Lunch");
    arrives({ id: "1", text: "In the studio" });
    expect(text()).toHaveValue("Lunch");
    expect(chosenEnd()).toBe("At the end of today");
  });

  it("does not turn an end that has passed into never", async () => {
    h.mine = lunch;
    open();
    type("Long lunch");
    arrives(undefined);
    expect(chosenEnd()).toBe("At the end of today");
  });

  it("clears it with one click, or with an empty text", async () => {
    h.mine = lunch;
    open();
    click("Clear status");
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(h.write.mock.lastCall?.[0]).toBe("");
    cleanup();

    open();
    type("");
    click("Save");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    expect(h.write.mock.lastCall?.[0]).toBe("");
  });
});
