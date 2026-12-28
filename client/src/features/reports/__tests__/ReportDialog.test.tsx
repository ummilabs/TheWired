import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import type { RootState } from "@/store";
import { login } from "@/store/slices/identitySlice";
import type { NostrEvent } from "@/types/nostr";

const h = vi.hoisted(() => ({
  sendReport: vi.fn(async (..._args: unknown[]) => {}),
  setMuted: vi.fn(async (..._args: unknown[]) => true),
}));
vi.mock("../sendReport", async (original) => ({
  ...(await original<typeof import("../sendReport")>()),
  sendReport: h.sendReport,
}));
vi.mock("@/features/mutes/setMuted", () => ({ setMuted: h.setMuted }));
vi.mock("@/features/profile/useProfile", () => ({ useProfile: () => ({ profile: { name: "Mallory" } }) }));

import { ReportProvider, useReport, type ReportTarget } from "../ReportProvider";

const ME = "a".repeat(64);
const THEM = "b".repeat(64);
const message: NostrEvent = {
  id: "c".repeat(64),
  pubkey: THEM,
  created_at: 1,
  kind: 9,
  tags: [["h", "x7k2m9qp"]],
  content: "hi",
  sig: "d".repeat(128),
};

function Opener({ target }: { target: ReportTarget }) {
  const report = useReport();
  return <button onClick={() => report(target)}>open</button>;
}

async function openDialog(target: ReportTarget = message, muteList: RootState["identity"]["muteList"] = []) {
  const view = renderWithProviders(
    <ReportProvider>
      <Opener target={target} />
    </ReportProvider>,
    { preloadedState: { identity: { pubkey: ME, muteList } } as unknown as Partial<RootState> },
  );
  fireEvent.click(screen.getByText("open"));
  await screen.findByRole("dialog", { name: /^Report/ });
  return view;
}

const sendButton = () => screen.getByRole("button", { name: /Send report/ });
const choose = (reason: string) => fireEvent.click(screen.getByRole("radio", { name: reason }));

// The dialog is a chunk of its own: load it once, outside any waiting time.
beforeAll(async () => {
  await import("../ReportDialog");
}, 30_000);

beforeEach(() => {
  h.sendReport.mockReset();
  h.sendReport.mockResolvedValue(undefined);
  h.setMuted.mockClear();
});

describe("ReportDialog", () => {
  it("says who sees the report, and sends nothing before a reason is chosen", async () => {
    await openDialog();
    expect(screen.getByRole("dialog", { name: "Report message" })).toHaveTextContent(
      "Only the people who run The Wired see your report. Mallory is not told, and neither are the moderators of this space.",
    );
    expect(sendButton()).toBeDisabled();
    fireEvent.submit(sendButton().closest("form")!);
    expect(h.sendReport).not.toHaveBeenCalled();
  });

  it("names the account when an account is reported", async () => {
    await openDialog({ pubkey: THEM });
    expect(screen.getByRole("dialog", { name: "Report Mallory" })).not.toHaveTextContent("moderators");
  });

  it("asks for words about a message nobody else can read", async () => {
    await openDialog({ ...message, tags: [["h", `e2e1-${"0123456789abcdef".repeat(2)}`]] });
    expect(screen.getByRole("dialog")).toHaveTextContent("They cannot read messages of an encrypted space");
  });

  it("sends the reason and the note, says what happens next and offers to mute", async () => {
    await openDialog();
    choose("Harassment or hate");
    fireEvent.change(screen.getByRole("textbox", { name: "Note" }), { target: { value: "since Monday" } });
    fireEvent.click(sendButton());
    expect(h.sendReport).toHaveBeenCalledExactlyOnceWith(ME, message, "harassment", "since Monday");

    expect(await screen.findByText("Report sent")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toHaveTextContent("The people who run The Wired will look at it.");
    expect(screen.getByRole("button", { name: "Done" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Mute" }));
    expect(h.setMuted).toHaveBeenCalledExactlyOnceWith("pubkey", THEM, true);

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not offer to mute an account that is muted", async () => {
    await openDialog(message, [{ type: "pubkey", value: THEM }]);
    choose("Spam");
    fireEvent.click(sendButton());
    expect(await screen.findByText("Report sent")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mute" })).toBeNull();
  });

  it("keeps what was written when the report was not sent", async () => {
    h.sendReport.mockRejectedValueOnce(new Error("The Wired could not be reached. Try again in a moment."));
    await openDialog();
    choose("Spam");
    fireEvent.change(screen.getByRole("textbox", { name: "Note" }), { target: { value: "since Monday" } });
    fireEvent.click(sendButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your report was not sent. The Wired could not be reached. Try again in a moment.",
    );
    expect(screen.queryByText("Report sent")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Note" })).toHaveValue("since Monday");

    fireEvent.click(sendButton());
    expect(await screen.findByText("Report sent")).toBeInTheDocument();
    expect(h.sendReport).toHaveBeenCalledTimes(2);
  });

  /** Sends a report, closes the dialog and gives back what makes it fail. */
  async function closeWhileSending() {
    let fail!: (err: Error) => void;
    h.sendReport.mockReturnValueOnce(new Promise<void>((_, reject) => (fail = reject)));
    const { store } = await openDialog();
    choose("Spam");
    fireEvent.click(sendButton());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    return { store, fail: () => act(async () => fail(new Error("Your signer did not sign the report."))) };
  }

  it("tells the person about a report that fails after the dialog was closed", async () => {
    const { store, fail } = await closeWhileSending();
    await fail();
    await waitFor(() =>
      expect(store.getState().notifications.notifications[0]).toMatchObject({
        title: "Your report was not sent",
        body: "Your signer did not sign the report.",
      }),
    );
  });

  it("does not tell the account that signed in meanwhile", async () => {
    const { store, fail } = await closeWhileSending();
    act(() => void store.dispatch(login({ pubkey: "e".repeat(64), signerType: "nip46" })));
    await fail();
    expect(store.getState().notifications.notifications).toEqual([]);
  });
});
