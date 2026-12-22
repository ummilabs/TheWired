/**
 * The screen an automatic update puts in front of the app at startup. When
 * the install fails it has to say so and let the person through: the app is
 * still the version it was, and nothing else on screen would explain why.
 */
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { UpdateOverlay } from "../UpdateOverlay";

describe("UpdateOverlay", () => {
  it("says which version could not be installed, why, and where to try again", () => {
    const onSkip = vi.fn();
    render(
      <UpdateOverlay
        status="error"
        version="9.9.9"
        progress={100}
        error="Windows did not start the installer: Access is denied. (os error 5)"
        onSkip={onSkip}
      />,
    );

    expect(screen.getByText("Version 9.9.9 could not be installed")).toBeInTheDocument();
    expect(
      screen.getByText("Windows did not start the installer: Access is denied. (os error 5)"),
    ).toBeInTheDocument();
    expect(screen.getByText(/still on the version you had.*Settings → App/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it("shows the download's progress and can be skipped", () => {
    const onSkip = vi.fn();
    render(<UpdateOverlay status="downloading" version="9.9.9" progress={40} error={null} onSkip={onSkip} />);

    expect(screen.getByText("Updating to v9.9.9")).toBeInTheDocument();
    expect(screen.getByText("Downloading... 40%")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(onSkip).toHaveBeenCalledTimes(1);
  });
});
