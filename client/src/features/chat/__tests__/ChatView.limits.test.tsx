/**
 * The limits a space's admins set on a channel or a role, as the chat shows
 * them: the composer says why nothing can be sent and until when, what can be
 * written is kept, and a message the space's relay refused comes back with the
 * reason. The relay holds the limits; see docs/MODERATION.md.
 */
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NostrEvent } from "@/types/nostr";
import type { Space, SpaceChannel } from "@/types/space";
import type { MyRights } from "@/features/spaces/postingLimits";
import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { createTestStore } from "@/__tests__/helpers/createTestStore";
import { VirtualViewport, virtualListSettled } from "@/__tests__/helpers/virtualList";
import { resetRetainedStateForTests } from "@/hooks/useRetainedState";

const ME = "aa".repeat(32);
const NOW = 1_800_000_000;

const t = vi.hoisted(() => ({
  rights: null as MyRights | null,
  messages: [] as { event: NostrEvent; isEdited: boolean; displayContent: string }[],
  refused: [] as { event: NostrEvent; message: string }[],
  editing: null as { event: NostrEvent; displayContent: string } | null,
  hasAttachments: false,
  divert: undefined as ((file: File) => boolean) | undefined,
  send: vi.fn(async () => {}),
  resend: vi.fn(),
  discard: vi.fn(),
}));

vi.mock("../useChat", () => ({
  useChat: () => ({
    messages: t.messages,
    pendingMessages: [],
    refusedPosts: t.refused,
    resendRefused: t.resend,
    discardRefused: t.discard,
    replyTo: null,
    setReplyTo: () => {},
    sendMessage: t.send,
    sendPoll: () => {},
    relayTargets: [],
    retryMessage: () => {},
    editingMessage: t.editing,
    setEditingMessage: () => {},
    deleteMessageForMe: () => {},
    deleteMessageForEveryone: () => {},
    modDeleteMessage: () => Promise.resolve(),
    editMessage: () => {},
    canEdit: () => true,
  }),
}));
vi.mock("../ChatMessage", () => ({
  ChatMessage: ({ event, onReply, canEdit, reactionsBlocked }: {
    event: NostrEvent;
    onReply?: unknown;
    canEdit: boolean;
    reactionsBlocked?: string | null;
  }) => (
    <div data-testid="chat-row">
      {event.content} {onReply ? "[reply]" : ""} {canEdit ? "[edit]" : ""} {reactionsBlocked ?? "[react]"}
    </div>
  ),
}));
vi.mock("@/hooks/useFileUpload", () => ({
  useFileUpload: (opts: { divert?: (file: File) => boolean }) => {
    t.divert = opts.divert;
    return {
      attachments: [],
      addFiles: vi.fn(),
      removeAttachment: vi.fn(),
      retryAttachment: vi.fn(),
      clearAttachments: vi.fn(),
      openFilePicker: vi.fn(),
      handleFileInputChange: vi.fn(),
      fileInputRef: { current: null },
      dropZoneRef: { current: null },
      dragOver: false,
      isUploading: false,
      hasAttachments: t.hasAttachments,
    };
  },
}));
vi.mock("@/hooks/usePlaybackBarSpacing", () => ({
  usePlaybackBarSpacing: () => ({ scrollPaddingClass: "", scrollPaddingPx: 0, inputMarginClass: "" }),
}));
vi.mock("@/features/profile/UserPopoverContext", () => ({
  useUserPopover: () => ({ openUserPopover: () => {}, closeUserPopover: () => {} }),
}));
vi.mock("@/features/spaces/usePermissions", () => ({
  usePermissions: () => ({ can: () => false, permissions: [], rights: t.rights }),
}));
vi.mock("@/features/polls/usePollVotesSub", () => ({ usePollVotesSub: () => {} }));
vi.mock("@/lib/nostr/profileCache", () => ({ profileCache: { warmPubkeys: () => {} } }));
vi.mock("@/components/content/RichContent", () => ({
  RichContent: ({ content }: { content: string }) => <span>{content}</span>,
}));

import { ChatView } from "../ChatView";

const event = (id: string, pubkey = ME, created_at = NOW - 600, tags: string[][] = []): NostrEvent => ({
  id,
  pubkey,
  created_at,
  kind: 9,
  tags,
  content: `text of ${id}`,
  sig: "",
});
const view = (e: NostrEvent) => ({ event: e, isEdited: false, displayContent: e.content });

function renderChat(channel: Partial<SpaceChannel> = {}) {
  const base = createTestStore().getState();
  const store = createTestStore({
    ...base,
    identity: { ...base.identity, pubkey: ME },
    spaces: {
      ...base.spaces,
      activeSpaceId: "s1",
      activeChannelId: "s1:general",
      list: [{
        id: "s1", name: "Night School", hostRelay: "wss://relay.example", mode: "read-write",
        memberPubkeys: [], adminPubkeys: [], feedPubkeys: [],
      } as unknown as Space],
      channels: {
        s1: [{ id: "general", spaceId: "s1", type: "chat", label: "general", isDefault: true, adminOnly: false, slowModeSeconds: 0, ...channel } as SpaceChannel],
      },
    },
  });
  return renderWithProviders(
    <VirtualViewport height={600} rowHeight={50}>
      <ChatView />
    </VirtualViewport>,
    { store },
  );
}

/** Rendered, and the list has its rows on screen. */
async function openChat(channel?: Partial<SpaceChannel>) {
  const result = renderChat(channel);
  await virtualListSettled(result.container);
  return result;
}

const box = () => screen.getByPlaceholderText("Send a message...");
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const pressEnter = () => fireEvent.keyDown(box(), { key: "Enter" });

beforeEach(() => {
  resetRetainedStateForTests();
  // The clock only: the list needs its timers to settle.
  vi.useFakeTimers({ now: NOW * 1000, toFake: ["Date"], shouldAdvanceTime: true });
  t.rights = { isAdmin: false, space: ["SEND_MESSAGES", "ATTACH_FILES", "ADD_REACTIONS"], channels: {} };
  t.messages = [view(event("a"))];
  t.refused = [];
  t.editing = null;
  t.hasAttachments = false;
  for (const f of [t.send, t.discard]) f.mockClear();
  t.resend.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.useRealTimers());

describe("where I may post", () => {
  it("says nothing and sends", async () => {
    await openChat();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("timer")).toBeNull();
    type("hello");
    pressEnter();
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("chat-row")).toHaveTextContent("[reply] [edit] [react]");
  });
});

describe("where only admins post", () => {
  it("says so, takes no text, and offers no reply or edit", async () => {
    await openChat({ adminOnly: true });
    expect(screen.getByRole("status")).toHaveTextContent("Only admins can post in this channel.");
    expect(box()).toBeDisabled();
    expect(screen.getByTestId("chat-row")).not.toHaveTextContent("[reply]");
    expect(screen.getByTestId("chat-row")).not.toHaveTextContent("[edit]");
    // Reactions stay.
    expect(screen.getByTestId("chat-row")).toHaveTextContent("[react]");
  });

  it("is open to an admin", () => {
    t.rights = { isAdmin: true, space: [], channels: {} };
    renderChat({ adminOnly: true, slowModeSeconds: 60 });
    expect(screen.queryByRole("status")).toBeNull();
    expect(box()).toBeEnabled();
  });

  it("doesn't invite anyone to start the conversation", () => {
    t.messages = [];
    renderChat({ adminOnly: true });
    expect(screen.getByText("No messages yet.")).toBeInTheDocument();
  });
});

describe("a right my role lacks", () => {
  it("to send messages closes the composer", () => {
    t.rights = { isAdmin: false, space: ["ADD_REACTIONS"], channels: {} };
    renderChat();
    expect(screen.getByRole("status")).toHaveTextContent("Your role can't send messages here.");
    expect(box()).toBeDisabled();
  });

  it("to attach files refuses a pasted file and says why", () => {
    t.rights = { isAdmin: false, space: ["SEND_MESSAGES"], channels: {} };
    renderChat();
    let refused: boolean | undefined;
    act(() => void (refused = t.divert?.(new File(["x"], "a.png"))));
    expect(refused).toBe(true);
    expect(screen.getByText("Your role can't attach files here.")).toBeInTheDocument();
    expect(box()).toBeEnabled();
  });

  it("to attach files holds back a message that has one already", () => {
    t.rights = { isAdmin: false, space: ["SEND_MESSAGES"], channels: {} };
    t.hasAttachments = true;
    renderChat();
    expect(screen.getByRole("status")).toHaveTextContent("Your role can't attach files here. Remove them to send.");
    type("with a file");
    pressEnter();
    expect(t.send).not.toHaveBeenCalled();
  });

  it("to add reactions is told to the messages", async () => {
    t.rights = { isAdmin: false, space: ["SEND_MESSAGES"], channels: {} };
    await openChat();
    expect(screen.getByTestId("chat-row")).toHaveTextContent("Your role can't add reactions here.");
  });
});

describe("slow mode", () => {
  beforeEach(() => {
    // Animation frames too: jsdom runs them on an interval, and would start one
    // here that never ticks for the tests after these.
    const toFake = ["Date", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"] as const;
    vi.useFakeTimers({ now: NOW * 1000, toFake: [...toFake] });
    t.messages = [view(event("mine", ME, NOW - 21))];
  });

  it("counts down, keeps what I write, and sends once it is over", () => {
    renderChat({ slowModeSeconds: 30 });
    expect(screen.getByRole("timer")).toHaveTextContent("Slow mode is on. You can post again in 10 seconds.");
    type("the next one");
    pressEnter();
    expect(t.send).not.toHaveBeenCalled();

    act(() => void vi.advanceTimersByTime(3_000));
    expect(screen.getByRole("timer")).toHaveTextContent("in 7 seconds");

    act(() => void vi.advanceTimersByTime(8_000));
    expect(screen.queryByRole("timer")).toBeNull();
    expect(box()).toHaveValue("the next one");
    pressEnter();
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("doesn't hold up an edit", () => {
    t.editing = { event: t.messages[0].event, displayContent: "text of mine" };
    renderChat({ slowModeSeconds: 30 });
    expect(screen.queryByRole("timer")).toBeNull();
  });

  it("spares whoever may delete messages there", () => {
    t.rights = { isAdmin: false, space: ["SEND_MESSAGES", "MANAGE_MESSAGES"], channels: {} };
    renderChat({ slowModeSeconds: 30 });
    expect(screen.queryByRole("timer")).toBeNull();
  });
});

describe("a message the relay refused", () => {
  const refusal = "restricted: only admins can post in this channel";

  it("stays in the channel with the reason, to send again or let go", async () => {
    t.refused = [{ event: event("lost"), message: refusal }];
    await openChat();
    expect(screen.getByText("text of lost")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Not sent. Only admins can post in this channel.");
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    expect(t.resend).toHaveBeenCalledWith(t.refused[0]);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(t.discard).toHaveBeenCalledWith("lost");
  });

  it("says so when it can't be sent again either", async () => {
    t.refused = [{ event: event("lost"), message: refusal }];
    t.resend.mockRejectedValue(new Error("No signer available"));
    await openChat();
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    expect(screen.getByText("No signer available")).toBeInTheDocument();
  });

  it("can't be sent again where I can't post, or before my turn", async () => {
    t.refused = [{ event: event("lost"), message: refusal }];
    const closed = await openChat({ adminOnly: true });
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Discard" })).toBeInTheDocument();
    closed.unmount();

    t.messages = [view(event("mine", ME, NOW - 5))];
    await openChat({ slowModeSeconds: 30 });
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("leaves the end of slow mode to the composer, which counts down to it", async () => {
    t.messages = [view(event("mine", ME, NOW - 5))];
    const early = `restricted: slow mode is on in this channel, you can post again in 25 seconds, at ${NOW + 25}`;
    t.refused = [{ event: event("lost"), message: early }];
    await openChat({ slowModeSeconds: 30 });
    expect(screen.getByRole("alert")).toHaveTextContent(/^Not sent\. Slow mode is on\.Discard$/);
    expect(screen.getByRole("timer")).toHaveTextContent("You can post again in");
  });

  it("names an edit an edit", async () => {
    t.refused = [{ event: event("lost", ME, NOW, [["e", "a", "", "edit"]]), message: refusal }];
    await openChat();
    expect(screen.getByRole("alert")).toHaveTextContent("Edit not saved. Only admins can post in this channel.");
  });
});
