import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { loadSettings, saveSettings } from "@/features/settings/appSettingsStore";
import { ContentWarning } from "../ContentWarning";

let n = 0;
/** A new id per test: a reveal is remembered for the session. */
const flagged = (reason?: string) => ({
  id: `cw-${n++}`,
  tags: [reason === undefined ? ["content-warning"] : ["content-warning", reason]],
});

beforeEach(() => localStorage.clear());

describe("ContentWarning", () => {
  it("adds nothing around an event without the tag", () => {
    const { container } = renderWithProviders(
      <ContentWarning event={{ id: "plain", tags: [] }}>
        <p>words</p>
      </ContentWarning>,
    );
    expect(container.innerHTML).toBe("<p>words</p>");
  });

  it("does not mount what it covers until the reader shows it, and covers it again on Hide", () => {
    const mounted = vi.fn();
    const Child = () => {
      mounted();
      return <p>words</p>;
    };
    renderWithProviders(
      <ContentWarning event={flagged("spoilers")}>
        <Child />
      </ContentWarning>,
    );
    expect(screen.getByText("Content warning: spoilers")).toBeTruthy();
    expect(mounted).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(screen.getByText("words")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByText("words")).toBeNull();
  });

  it("works without a reason, and keeps the click to itself", () => {
    const openCard = vi.fn();
    renderWithProviders(
      <div onClick={openCard}>
        <ContentWarning event={flagged()}>
          <p>words</p>
        </ContentWarning>
      </div>,
    );
    expect(screen.getByText("Content warning")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(openCard).not.toHaveBeenCalled();
  });

  it("stays revealed when the row is scrolled out of a list and back", () => {
    const event = flagged("spoilers");
    const row = (
      <ContentWarning event={event}>
        <p>words</p>
      </ContentWarning>
    );
    const first = renderWithProviders(row);
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    first.unmount();
    renderWithProviders(row);
    expect(screen.getByText("words")).toBeTruthy();
  });

  it("covers of one event open and close together, and leave other events alone", () => {
    const event = flagged("spoilers");
    renderWithProviders(
      <>
        <ContentWarning event={event}>one</ContentWarning>
        <ContentWarning event={event}>two</ContentWarning>
        <ContentWarning event={flagged("spoilers")}>other</ContentWarning>
      </>,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Show" })[1]);
    expect(document.body.textContent).toContain("one");
    expect(document.body.textContent).toContain("two");
    expect(document.body.textContent).not.toContain("other");
    fireEvent.click(screen.getAllByRole("button", { name: "Hide" })[0]);
    expect(screen.queryByRole("button", { name: "Hide" })).toBeNull();
  });

  it("follows the always-show setting as it changes", () => {
    renderWithProviders(
      <ContentWarning event={flagged("spoilers")}>
        <p>words</p>
      </ContentWarning>,
    );
    act(() => saveSettings({ ...loadSettings(), alwaysShowSensitive: true }));
    expect(screen.getByText("words")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    act(() => saveSettings({ ...loadSettings(), alwaysShowSensitive: false }));
    expect(screen.queryByText("words")).toBeNull();
  });
});
