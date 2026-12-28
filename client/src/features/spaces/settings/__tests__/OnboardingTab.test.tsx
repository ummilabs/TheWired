import { describe, it, expect, beforeEach, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { ApiRequestError } from "@/lib/api/client";

vi.mock("@/lib/api/onboarding");
vi.mock("../../useRoles", () => ({ useRoles: () => ({ roles: [{ id: "r1", name: "Producer", position: 1, permissions: [] }] }) }));
vi.mock("../../useSpaceChannels", () => ({ useSpaceChannels: () => ({ channels: [] }) }));

import * as onboardingApi from "@/lib/api/onboarding";
import { OnboardingTab } from "../OnboardingTab";

const api = vi.mocked(onboardingApi);
const REASON = "At most 200 of these in a space";
const refused = () => new ApiRequestError(400, "BAD_REQUEST", REASON);

const answer = { id: "a1", questionId: "q1", label: "Jazz", emoji: null, position: 0, mappings: [] };
const question = {
  id: "q1", spaceId: "s1", title: "Genre?", description: null, position: 0, required: false, multiple: false, answers: [answer],
};
const todo = { id: "t1", spaceId: "s1", title: "Say hello", description: null, linkChannelId: null, position: 0 };

beforeEach(async () => {
  vi.resetAllMocks();
  api.fetchOnboardingConfig.mockResolvedValue({
    data: {
      config: { spaceId: "s1", enabled: true, welcomeMessage: null, welcomeImage: null, requireCompletion: false },
      questions: [question],
      todoItems: [todo],
    },
  } as never);
  renderWithProviders(<OnboardingTab spaceId="s1" />);
  await screen.findByText("Genre?");
});

const field = (placeholder: string | RegExp) => screen.getByPlaceholderText(placeholder) as HTMLInputElement;
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

describe("a change the server refuses", () => {
  it("a new question: says why, keeps the text, and can be tried again", async () => {
    api.createQuestion.mockRejectedValueOnce(refused());
    const input = field(/What are your interests/);
    type(input, "Which instrument?");
    fireEvent.keyDown(input, { key: "Enter" });

    expect((await screen.findByRole("alert")).textContent).toBe(REASON);
    expect(input.value).toBe("Which instrument?");
    const add = screen.getAllByRole("button", { name: "Add" })[0] as HTMLButtonElement;
    expect(add.disabled).toBe(false);

    api.createQuestion.mockResolvedValueOnce({ data: { ...question, id: "q2", title: "Which instrument?", answers: [] } } as never);
    fireEvent.click(add);
    await waitFor(() => expect(input.value).toBe(""));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["an answer", () => {
      api.createAnswer.mockRejectedValueOnce(refused());
      fireEvent.click(screen.getByText("Genre?"));
      const input = field(/Type an answer/);
      type(input, "Techno");
      fireEvent.keyDown(input, { key: "Enter" });
    }],
    ["a question's text", () => {
      api.updateQuestion.mockRejectedValueOnce(refused());
      fireEvent.click(screen.getByText("Genre?"));
      type(screen.getByDisplayValue("Genre?"), "Genres?");
    }],
    ["removing a question", () => {
      api.deleteQuestion.mockRejectedValueOnce(refused());
      fireEvent.click(screen.getByText("Genre?"));
      fireEvent.click(screen.getByRole("button", { name: /Delete Question/ }));
    }],
    ["an answer's text", () => {
      api.updateAnswer.mockRejectedValueOnce(refused());
      fireEvent.click(screen.getByText("Genre?"));
      type(screen.getByDisplayValue("Jazz"), "Jazz!");
    }],
    ["what an answer gives", () => {
      api.setAnswerMappings.mockRejectedValueOnce(refused());
      fireEvent.click(screen.getByText("Genre?"));
      fireEvent.click(screen.getByRole("button", { name: "Map" }));
      fireEvent.click(screen.getByRole("button", { name: "Save Mappings" }));
    }],
    ["a new to-do", () => {
      api.createTodoItem.mockRejectedValueOnce(refused());
      const input = field(/Say hello in #chat/);
      type(input, "Read the rules");
      fireEvent.keyDown(input, { key: "Enter" });
    }],
    ["a to-do's text", () => {
      api.updateTodoItem.mockRejectedValueOnce(refused());
      type(screen.getByDisplayValue("Say hello"), "Say hi");
    }],
    ["the general settings", () => {
      api.updateOnboardingConfig.mockRejectedValueOnce(refused());
      fireEvent.click(screen.getByRole("switch"));
    }],
  ])("%s: says why", async (_what, change) => {
    change();
    expect((await screen.findByRole("alert")).textContent).toBe(REASON);
    // Nothing is left waiting, and nothing claims to be saved.
    await waitFor(() => expect(screen.queryByText("Loading")).toBeNull());
    expect(screen.queryByText("Saved")).toBeNull();
  });
});

it("takes no more text than the server does", () => {
  fireEvent.click(screen.getByText("Genre?"));
  expect(field(/Welcome to our community/).maxLength).toBe(4000);
  expect(field(/What are your interests/).maxLength).toBe(300);
  expect((screen.getByDisplayValue("Genre?") as HTMLInputElement).maxLength).toBe(300);
  expect(field(/Optional description shown below/).maxLength).toBe(2000);
  expect(field(/Type an answer/).maxLength).toBe(300);
  expect((screen.getByDisplayValue("Jazz") as HTMLInputElement).maxLength).toBe(300);
  expect(field(/Say hello in #chat/).maxLength).toBe(300);
  expect((screen.getByDisplayValue("Say hello") as HTMLInputElement).maxLength).toBe(300);
  expect(field("Optional description...").maxLength).toBe(2000);
});
