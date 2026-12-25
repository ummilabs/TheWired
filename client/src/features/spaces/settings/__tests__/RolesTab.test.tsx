import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { ApiRequestError } from "@/lib/api/client";

const createRole = vi.fn();
const updateRole = vi.fn();
const deleteRole = vi.fn();
const LONG_NAME = "n".repeat(100);
const roles = [
  { id: "r1", name: "Producer", position: 0, permissions: ["SEND_MESSAGES"], isAdmin: false, isDefault: false },
  { id: "r2", name: LONG_NAME, position: 1, permissions: [], isAdmin: false, isDefault: false },
];
vi.mock("../../useRoles", () => ({ useRoles: () => ({ roles, createRole, updateRole, deleteRole }) }));

import { RolesTab } from "../RolesTab";

const REASON = "A space can have at most 200 roles";
const refused = () => new ApiRequestError(400, "ROLE_LIMIT", REASON);
const nameField = () => screen.getByPlaceholderText("New role name...") as HTMLInputElement;

beforeEach(() => {
  vi.resetAllMocks();
  renderWithProviders(<RolesTab spaceId="s1" />);
});

describe("a change the server refuses", () => {
  it("a new role: says why, keeps the name, and can be tried again", async () => {
    createRole.mockRejectedValueOnce(refused());
    fireEvent.change(nameField(), { target: { value: "Mixer" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Role" }));
    expect((await screen.findByRole("alert")).textContent).toBe(REASON);
    expect(nameField().value).toBe("Mixer");

    createRole.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Add Role" }));
    await waitFor(() => expect(nameField().value).toBe(""));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["a copy", () => {
      createRole.mockRejectedValueOnce(refused());
      fireEvent.click(screen.getByRole("button", { name: /Duplicate/ }));
    }],
    ["a permission", () => {
      updateRole.mockRejectedValueOnce(refused());
      fireEvent.click(screen.getByRole("checkbox", { name: /send messages/ }));
    }],
    ["the name", () => {
      updateRole.mockRejectedValueOnce(refused());
      fireEvent.change(screen.getByDisplayValue("Producer"), { target: { value: "Producers" } });
    }],
    ["removing it", () => {
      deleteRole.mockRejectedValueOnce(refused());
      fireEvent.click(screen.getByRole("button", { name: /Delete/ }));
    }],
  ])("%s: says why, in the role it was about", async (_what, change) => {
    const card = screen.getByText("Producer").closest("button")!;
    fireEvent.click(card);
    change();
    expect((await within(card.parentElement!).findByRole("alert")).textContent).toBe(REASON);
  });
});

it("takes no longer name than the server does, also for a copy", async () => {
  expect(nameField().maxLength).toBe(100);
  fireEvent.click(screen.getByText(LONG_NAME));
  expect((screen.getByDisplayValue(LONG_NAME) as HTMLInputElement).maxLength).toBe(100);
  createRole.mockResolvedValueOnce(undefined);
  fireEvent.click(screen.getByRole("button", { name: /Duplicate/ }));
  await waitFor(() => expect(createRole).toHaveBeenCalled());
  const { name } = createRole.mock.calls[0][0];
  expect(name).toMatch(/^n+ \(copy\)$/);
  expect(name).toHaveLength(100);
});
