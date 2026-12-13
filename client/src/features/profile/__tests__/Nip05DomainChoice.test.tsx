import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Nip05DomainChoice } from "../Nip05DomainChoice";

const BOTH = ["thewired.app", "soot.win"] as const;

describe("Nip05DomainChoice", () => {
  it("renders nothing when the server serves one domain", () => {
    const { container } = render(
      <Nip05DomainChoice value="alice@thewired.app" domains={["thewired.app"]} onChange={() => {}} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("offers each served domain and marks the one the address is on", () => {
    render(<Nip05DomainChoice value="alice@soot.win" domains={BOTH} onChange={() => {}} />);
    const group = screen.getByRole("radiogroup", { name: "Address domain" });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "@thewired.app" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("radio", { name: "@soot.win" })).toHaveAttribute("aria-checked", "true");
  });

  it("marks neither for an address on another domain", () => {
    render(<Nip05DomainChoice value="alice@example.com" domains={BOTH} onChange={() => {}} />);
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio).toHaveAttribute("aria-checked", "false");
    }
  });

  it("a pick rewrites the domain and keeps the name", () => {
    const onChange = vi.fn();
    render(<Nip05DomainChoice value="alice@thewired.app" domains={BOTH} onChange={onChange} />);
    fireEvent.click(screen.getByRole("radio", { name: "@soot.win" }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("alice@soot.win");
  });

  it("takes a bare name typed in the field as the name", () => {
    const onChange = vi.fn();
    render(<Nip05DomainChoice value="alice" domains={BOTH} onChange={onChange} />);
    fireEvent.click(screen.getByRole("radio", { name: "@soot.win" }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("alice@soot.win");
  });

  it("uses the fallback name for an empty field, and is disabled without one", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <Nip05DomainChoice value="" domains={BOTH} fallbackName="alice" onChange={onChange} />,
    );
    fireEvent.click(screen.getByRole("radio", { name: "@soot.win" }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("alice@soot.win");

    rerender(<Nip05DomainChoice value="" domains={BOTH} onChange={onChange} />);
    for (const radio of screen.getAllByRole("radio")) expect(radio).toBeDisabled();
  });
});
