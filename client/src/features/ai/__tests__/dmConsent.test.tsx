import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";

/**
 * Chats about direct messages, and models that run on another computer. Whatever
 * way the two come together, the person is asked before a word leaves.
 * Everything is real here but the network.
 */
const net = vi.hoisted(() => ({
  /** The questions that went out, in order. */
  sent: [] as { host: string; model: string; body: string }[],
  /** What the Ollama on this computer lists. Null: it does not run. */
  ollama: null as { name: string; remote_host?: string }[] | null,
  /** Answers the next question, instead of "fine". */
  answer: null as null | (() => Promise<string>),
}));
const OLLAMA_HOST = "localhost:11434";
vi.mock("../engine/httpFetch", () => {
  const engineFetch = async (address: string, init?: RequestInit) => {
    const { host, pathname } = new URL(address);
    const own = host === OLLAMA_HOST;
    if (own && !net.ollama) throw new Error("Nothing answers.");
    if (pathname === "/api/tags") {
      return own ? Response.json({ models: net.ollama }) : new Response("", { status: 404 });
    }
    if (pathname.endsWith("/models")) {
      return Response.json({ data: own ? net.ollama!.map((m) => ({ id: m.name })) : [{ id: "big" }] });
    }
    const body = String(init?.body);
    net.sent.push({ host, model: JSON.parse(body).model, body });
    const answer = net.answer;
    net.answer = null;
    const delta = answer ? await answer() : '{"content":"fine"}';
    return new Response(`data: {"choices":[{"delta":${delta}}]}\n\ndata: [DONE]\n\n`);
  };
  return {
    engineFetch,
    engineFetchWithTimeout: (url: string, _ms: number, init?: RequestInit) => engineFetch(url, init),
  };
});
vi.mock("@/features/wallet/WalletProvider", () => ({ useZap: () => ({ openZap: () => {} }) }));

import { renderWithProviders } from "@/__tests__/helpers/renderWithProviders";
import { llmApiKeySecret, llmProvidersKey, setSecret } from "@/lib/nostr/secretStore";
import { DMConversationContextMenu } from "@/features/dm/DMConversationContextMenu";
import { DMMessageContextMenu } from "@/features/dm/DMMessageContextMenu";
import { getMessagesForConversation } from "@/lib/db/aiConversationStore";
import { resetAll, store } from "@/store";
import { evictConversationMessages, patchProviderStatus, setActiveConversation } from "@/store/slices/aiSlice";
import { addDMMessage } from "@/store/slices/dmSlice";
import { FEATURE_AI, setFeatureEnabled } from "@/store/slices/featuresSlice";
import { login } from "@/store/slices/identitySlice";
import type { AIContext, AIProviderConfig } from "@/types/ai";
import { AIProvider } from "../AIProvider";
import { setDefaultModelPref } from "../aiPrefsActions";
import {
  createConversation,
  hydrateConversation,
  regenerateLastTurn,
  resendUserMessage,
  sendUserMessage,
  setConversationModelEverywhere,
} from "../conversationActions";
import { stopTurn } from "../engine/streamRunner";

const ME = "a".repeat(64);
const PARTNER = "c".repeat(64);
const WORDS = "meet me at the old mill";

const provider = (id: string, label: string, baseUrl: string, over: Partial<AIProviderConfig> = {}) =>
  ({ id, label, baseUrl, kind: "openai-compat", keyRequired: false, ...over }) as AIProviderConfig;
const PROVIDERS = [
  provider("ollama", "Ollama (local)", `http://${OLLAMA_HOST}/v1`),
  provider("cloud", "OpenRouter", "https://openrouter.example/v1", { keyRequired: true }),
  provider("cloud2", "OpenAI", "https://openai.example/v1", { keyRequired: true }),
  provider("nas", "My server", "https://192.168.1.20/v1"),
  provider("other", "LM Studio (local)", "http://127.0.0.1:1234/v1"),
  provider("inside", "Built-in engine", "http://built-in.invalid/v1", { kind: "local-llama" }),
];

/** An account with one direct message and all the providers, in the app's shell. */
async function signIn(pubkey = ME) {
  await setSecret(llmProvidersKey(pubkey), JSON.stringify({ providers: PROVIDERS }));
  for (const { id } of PROVIDERS) await setSecret(llmApiKeySecret(pubkey, id), "sk-test");
  store.dispatch(login({ pubkey, signerType: "nip07" }));
  store.dispatch(setFeatureEnabled({ feature: FEATURE_AI, enabled: true }));
  store.dispatch(
    addDMMessage({
      partnerPubkey: PARTNER,
      myPubkey: pubkey,
      message: { id: "r1", wrapId: "w1", senderPubkey: PARTNER, content: WORDS, createdAt: 1_700_000_000 },
    }),
  );
  const shell = renderWithProviders(<AIProvider />, { store: store as never });
  await waitFor(() => {
    const known = store.getState().ai.providerStatus;
    expect(PROVIDERS.every(({ id }) => known[id]?.models || known[id]?.status === "error")).toBe(true);
  });
  return shell;
}

const nothing = () => {};
const at = { x: 0, y: 0 };
const MENUS = {
  "Summarize with AI": <DMConversationContextMenu open onClose={nothing} position={at} partnerPubkey={PARTNER} />,
  "Ask AI": (
    <DMMessageContextMenu
      open
      onClose={nothing}
      position={at}
      partnerPubkey={PARTNER}
      wrapId="w1"
      content={WORDS}
      isOwnMessage={false}
      canEdit={false}
      onEdit={nothing}
      onDeleteForEveryone={nothing}
    />
  ),
};

/** Click it in the menu, and take what is then waiting in the message box. */
async function click(item: keyof typeof MENUS = "Summarize with AI"): Promise<AIContext> {
  const menu = renderWithProviders(MENUS[item], { store: store as never });
  fireEvent.click(screen.getByText(item));
  await waitFor(() => expect(store.getState().ai.pendingContext).not.toBeNull());
  menu.unmount();
  return store.getState().ai.pendingContext!;
}

const messages = (chat: string) => {
  const { ai } = store.getState();
  return (ai.messagesByConversation[chat] ?? []).map((id) => ai.messages.entities[id]!);
};
/** The chat as it reads: the words of each message, or its error. */
const reads = (chat: string) =>
  messages(chat).map((m) => m.error ?? m.parts.map((p) => (p.type === "text" ? p.text : "")).join(""));

const finished = () => waitFor(() => expect(store.getState().ai.streamingByConversation).toEqual({}));

function chatWith(providerId: string, model: string): string {
  const chat = createConversation();
  setConversationModelEverywhere(chat, providerId, model);
  return chat;
}

/** A chat about the message that a model on this computer has answered. */
async function answeredHere(): Promise<string> {
  const chat = chatWith("ollama", "llama3.2:latest");
  await sendUserMessage(chat, "Summarize", await click());
  expect(reads(chat)).toEqual(["Summarize", "fine"]);
  return chat;
}

const question = () => screen.queryByTestId("dm-ai-consent");
async function answer(name: "Allow for this session" | "Cancel"): Promise<void> {
  await screen.findByTestId("dm-ai-consent");
  fireEvent.click(screen.getByRole("button", { name }));
}
/** Requests that carried the message away from this computer. */
const left = () => net.sent.filter((r) => !r.host.startsWith("localhost") && r.body.includes(WORDS));
const NOT_SENT = expect.stringMatching(/^Nothing was sent\. .*big runs on another computer/);

beforeEach(() => {
  store.dispatch(resetAll());
  localStorage.clear();
  net.sent = [];
  net.answer = null;
  net.ollama = [{ name: "llama3.2:latest" }];
});

describe("before direct messages go to a model on another computer", () => {
  /** Each ends with a question on its way to such a model. */
  const WAYS: [string, () => Promise<string>][] = [
    [
      "the model was changed after the click in the menu",
      async () => {
        const context = await click();
        setDefaultModelPref("cloud", "big");
        const chat = createConversation();
        void sendUserMessage(chat, "Summarize", context);
        return chat;
      },
    ],
    [
      "they are sent in an older chat that uses it",
      async () => {
        const chat = chatWith("cloud", "big");
        await sendUserMessage(chat, "hello");
        void sendUserMessage(chat, "Summarize", await click());
        return chat;
      },
    ],
    [
      "nothing else is connected by the time of sending",
      async () => {
        const context = await click();
        for (const { id } of PROVIDERS) {
          if (id !== "cloud") store.dispatch(patchProviderStatus({ providerId: id, patch: { status: "error" } }));
        }
        const chat = createConversation();
        void sendUserMessage(chat, "Summarize", context);
        return chat;
      },
    ],
    [
      "a chat about them is switched to it, and asked something else",
      async () => {
        const chat = await answeredHere();
        setConversationModelEverywhere(chat, "cloud", "big");
        void sendUserMessage(chat, "And in one word?");
        return chat;
      },
    ],
  ];

  it.each(WAYS)("it asks when %s", async (_way, send) => {
    await signIn();
    const chat = await send();
    expect(await screen.findByTestId("dm-ai-consent")).toHaveTextContent(/big from OpenRouter/);
    expect(left()).toEqual([]);
    // A no: nothing leaves, and the chat says so.
    await answer("Cancel");
    await finished();
    expect(left()).toEqual([]);
    expect(reads(chat).slice(-1)).toEqual([NOT_SENT]);

    // Sent again, it asks again. A yes lets the messages go.
    void sendUserMessage(chat, "Please");
    await answer("Allow for this session");
    await waitFor(() => expect(left()).toHaveLength(1));
    await finished();
    expect(reads(chat).slice(-1)).toEqual(["fine"]);
  });

  it("it asks before the last answer is asked for again, and keeps it after a no", async () => {
    await signIn();
    const chat = await answeredHere();
    setConversationModelEverywhere(chat, "cloud", "big");

    const refused = regenerateLastTurn(chat);
    await answer("Cancel");
    expect(await refused).toEqual(NOT_SENT);
    expect(reads(chat)).toEqual(["Summarize", "fine"]);
    expect(left()).toEqual([]);

    const old = messages(chat)[1].id;
    const allowed = regenerateLastTurn(chat);
    await answer("Allow for this session");
    expect(await allowed).toBeNull();
    await finished();
    expect(reads(chat)).toEqual(["Summarize", "fine"]);
    expect(messages(chat)[1].id).not.toBe(old);
    expect(left()).toHaveLength(1);
  });

  it("it asks before an edited question is sent, and keeps the chat as it was after a no", async () => {
    await signIn();
    const chat = await answeredHere();
    setConversationModelEverywhere(chat, "cloud", "big");

    const refused = resendUserMessage(messages(chat)[0], "Shorter");
    await answer("Cancel");
    expect(await refused).toEqual(NOT_SENT);
    expect(reads(chat)).toEqual(["Summarize", "fine"]);
    expect(left()).toEqual([]);

    void resendUserMessage(messages(chat)[0], "Shorter");
    await answer("Allow for this session");
    await waitFor(() => expect(left()).toHaveLength(1));
    await finished();
    expect(reads(chat)).toEqual(["Shorter", "fine"]);
  });

  it("it looks at each request of an answer: older messages can be loaded in between", async () => {
    await signIn();
    const chat = await answeredHere();
    await waitFor(async () => expect(await getMessagesForConversation(chat)).toHaveLength(2));
    setConversationModelEverywhere(chat, "cloud", "big");
    store.dispatch(setActiveConversation(null));
    store.dispatch(evictConversationMessages(chat));

    // The model wants a tool, so there is a second request. It carries the chat
    // as it is by then.
    net.answer = async () => {
      await hydrateConversation(chat);
      return '{"tool_calls":[{"index":0,"id":"t1","function":{"name":"none","arguments":"{}"}}]}';
    };
    void sendUserMessage(chat, "And now?");
    await answer("Cancel");
    await finished();
    expect(net.sent.map((r) => r.host)).toEqual([OLLAMA_HOST, "openrouter.example"]);
    expect(left()).toEqual([]);
    expect(reads(chat).slice(-1)).toEqual([NOT_SENT]);
  });

  it("it does not ask when the edit takes them out of the chat", async () => {
    await signIn();
    const chat = chatWith("ollama", "llama3.2:latest");
    await sendUserMessage(chat, "hello");
    await sendUserMessage(chat, "Summarize", await click());
    setConversationModelEverywhere(chat, "cloud", "big");
    expect(await resendUserMessage(messages(chat)[0], "hi")).toBeNull();
    await finished();
    expect(reads(chat)).toEqual(["hi", "fine"]);
    expect(question()).toBeNull();
    expect(left()).toEqual([]);
  });

  it("another computer on the same network is another computer", async () => {
    await signIn();
    void sendUserMessage(chatWith("nas", "big"), "Summarize", await click());
    expect(await screen.findByTestId("dm-ai-consent")).toHaveTextContent(/from My server/);
  });

  it("a yes holds for its provider, and for no other", async () => {
    await signIn();
    const context = await click();
    void sendUserMessage(chatWith("cloud", "big"), "Summarize", context);
    await answer("Allow for this session");
    await finished();

    await sendUserMessage(chatWith("cloud", "bigger"), "Summarize", context);
    expect(left().map((r) => r.model)).toEqual(["big", "bigger"]);

    void sendUserMessage(chatWith("cloud2", "big"), "Summarize", context);
    expect(await screen.findByTestId("dm-ai-consent")).toHaveTextContent(/from OpenAI/);
    expect(left()).toHaveLength(2);
  });

  it("two chats that wait share a yes, but not a no", async () => {
    await signIn();
    const context = await click();
    const ask = () => {
      const chat = chatWith("cloud", "big");
      void sendUserMessage(chat, "Summarize", context);
      return chat;
    };
    const chats = [ask(), ask(), ask()];
    await answer("Cancel");
    await waitFor(() => expect(reads(chats[0])[1]).toEqual(NOT_SENT));
    expect(left()).toEqual([]);
    await answer("Allow for this session");
    await finished();
    expect(question()).toBeNull();
    expect(chats.slice(1).map(reads)).toEqual([["Summarize", "fine"], ["Summarize", "fine"]]);
  });

  it("stopping the chat takes the question back", async () => {
    await signIn();
    const chat = chatWith("cloud", "big");
    void sendUserMessage(chat, "Summarize", await click());
    await screen.findByTestId("dm-ai-consent");
    act(() => stopTurn(chat));
    await finished();
    expect(question()).toBeNull();
    expect(reads(chat)).toEqual(["Summarize"]);
    expect(net.sent).toEqual([]);
  });
});

describe("a model on this computer", () => {
  it.each([
    ["ollama", "llama3.2:latest"],
    ["other", "big"],
    ["inside", "big"],
  ])("gets direct messages without a question: %s", async (providerId, model) => {
    await signIn();
    const chat = chatWith(providerId, model);
    await sendUserMessage(chat, "Summarize", await click());
    expect(question()).toBeNull();
    expect(reads(chat)).toEqual(["Summarize", "fine"]);
    expect(net.sent[0].body).toContain(WORDS);
  });

  it.each([
    ["by its name", "gpt-oss:120b-cloud", { name: "gpt-oss:120b-cloud" }],
    ["by its name", "glm-4.6:cloud", { name: "glm-4.6:cloud" }],
    ["by what Ollama says of it", "mine:latest", { name: "mine:latest", remote_host: "https://ollama.com:443" }],
  ])("is not one that Ollama passes on, told %s: %s", async (_told, model, listed) => {
    await signIn();
    const context = await click();
    // It came after the app had read the list.
    net.ollama = [listed];
    void sendUserMessage(chatWith("ollama", model), "Summarize", context);
    expect(await screen.findByTestId("dm-ai-consent")).toHaveTextContent(`${model} from Ollama (local)`);
    expect(net.sent).toEqual([]);
  });

  it("is told by the list when Ollama says nothing just now", async () => {
    net.ollama = [{ name: "mine:latest", remote_host: "https://ollama.com:443" }];
    await signIn();
    const context = await click();
    net.ollama = null;
    void sendUserMessage(chatWith("ollama", "mine:latest"), "Summarize", context);
    expect(await screen.findByTestId("dm-ai-consent")).toBeInTheDocument();
  });
});

describe("the question itself", () => {
  it.each(Object.keys(MENUS) as (keyof typeof MENUS)[])("does not come with the click on %s", async (item) => {
    await signIn();
    setDefaultModelPref("cloud", "big");
    const context = await click(item);
    expect(context.text).toContain(WORDS);
    expect(question()).toBeNull();
  });

  it("does not come in a chat without direct messages", async () => {
    await signIn();
    const chat = chatWith("cloud", "big");
    await sendUserMessage(chat, "hello");
    expect(reads(chat)).toEqual(["hello", "fine"]);
  });

  it("ends with the account, as a no", async () => {
    const shell = await signIn();
    const chat = await answeredHere();
    setConversationModelEverywhere(chat, "cloud", "big");
    const edited = resendUserMessage(messages(chat)[0], "Shorter");
    void sendUserMessage(chatWith("cloud", "big"), "Summarize", await click());
    await screen.findByTestId("dm-ai-consent");
    // Logging out and switching accounts take the shell away.
    shell.unmount();
    expect(await edited).toEqual(NOT_SENT);
    await finished();
    expect(left()).toEqual([]);

    await signIn();
    expect(question()).toBeNull();
  });

  it("is asked again for the next account: a yes ends with the account too", async () => {
    const shell = await signIn();
    void sendUserMessage(chatWith("cloud", "big"), "Summarize", await click());
    await answer("Allow for this session");
    await finished();
    shell.unmount();

    store.dispatch(resetAll());
    await signIn("b".repeat(64));
    void sendUserMessage(chatWith("cloud", "big"), "Summarize", await click());
    expect(await screen.findByTestId("dm-ai-consent")).toBeInTheDocument();
    expect(left()).toHaveLength(1);
  });
});
