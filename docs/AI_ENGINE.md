# The Wired — AI Engine: Status & Next Steps

> Living status doc for the toggleable **AI** feature. Master design + phased plan:
> `.claude2/plans/cuddly-inventing-owl.md`. Memory pointer: `project_ai_engine.md`.
> Origin spec: `PACKAGES_DESIGN.md` §8.

## Scope (user-chosen, maximal)
Full engine stack incl. in-process · image **and** audio generation · full **gated-agentic** tool use ·
**local + keychain** storage (no Nostr sync).

## Engine strategy (decided)
Three tiers behind ONE OpenAI-compatible HTTP adapter:
1. **Reuse installed** — detect Ollama (`:11434`) / LM Studio (`:1234`). In the desktop app Rust asks them, not the webview: see "Local engines over IPC".
2. **Managed** — `llama-server` download-on-enable (**shipped, Phase 2** — macOS + Linux). **mistral.rs is the deferred in-process tier (Phase 4)**, the Tauri-native fit; recommended upgrade = mac-Metal default-on / llama-server elsewhere.
3. **Cloud** — Claude / OpenAI / OpenRouter / DeepSeek / Kimi (BYO key).

Hardware "will it run?" is a TS heuristic we compute (sysinfo/wgpu/nvidia-smi give raw specs only); only relevant on the managed-engine path.

A new chat with no saved default picks the best tier available: a connected tier-1 engine, else the running built-in engine, else a connected cloud provider (`engine/tiers.ts`). The user's saved default always wins. A chat keeps the provider it was started with; if that one was removed, the chat says so instead of moving to the default, which could send a conversation with a local model to the cloud.

---

## ✅ DONE — Phase 0 (frontend-only, 1 capability line, no new Rust) + polish
Verified: `pnpm --filter @thewired/client typecheck` clean · 654 client tests pass · `vite build` clean.

### Architecture (mirror of the wallet triad)
```
AISettingsTab ──keys──▶ OS keychain (secretStore)
      ▼
llmManager.ts (singleton; Map<id,LLMProvider> + apiKeys in memory/keychain, NEVER Redux)
   loadProvidersForAccount(pubkey) / resetLLMManager()
      │ dispatch status                 │ chat() → AsyncIterable<ChatChunk>
      ▼                                 ▼
aiSlice (display+persisted state)   providers/* (openaiCompat · anthropic): Tauri plugin-http for the
                                    cloud, IPC for engines on this computer
      │ write-through
      ▼
aiConversationStore.ts (IndexedDB v2: aiConversations + aiMessages, per-account)
```
Single streaming contract: every backend reduces to `ChatChunk`
(`text | reasoning | tool_call | image | audio | usage | error | done`). `streamRunner` throttles
deltas (~70ms), owns AbortControllers, writes the final message through to IDB.

### Files — NEW
- **Types/state:** `client/src/types/ai.ts`, `client/src/store/slices/aiSlice.ts`
- **DB:** `client/src/lib/db/aiConversationStore.ts`
- **Engine:** `client/src/features/ai/engine/{types,httpFetch,sse,thinkSplitter,providerCatalog,detectLocal,llmManager,streamRunner}.ts`, `engine/providers/{openaiCompat,anthropic}.ts`
- **Actions/prefs:** `client/src/features/ai/{conversationActions,aiPrefs,aiPrefsActions}.ts`
- **UI:** `client/src/features/ai/{AIRoot,AIProvider,AISidebar,AIChatView,AIMessageList,AIMessageBubble,AIComposer,AIModelPicker}.tsx`
- **Markdown:** `client/src/features/ai/markdown/{AIMarkdown,CodeBlock,safeUrl,repairMarkdown}.{tsx,ts}`
- **Settings:** `client/src/features/settings/AISettingsTab.tsx`
- **Tests:** `client/src/features/ai/__tests__/{aiSlice,sse,safeUrl,thinkSplitter,repairMarkdown}.test.ts`

### Files — MODIFIED
- Toggle: `store/slices/featuresSlice.ts` (`FEATURE_AI`), `features/settings/FeaturesSettingsTab.tsx`
- Store: `store/index.ts`, `__tests__/helpers/createTestStore.ts`
- DB: `lib/db/database.ts` (DB_VERSION 1→2, oldVersion-guarded upgrade)
- Secrets: `lib/nostr/secretStore.ts` (`llmApiKeySecret`, `llmProvidersKey`)
- Shell: `store/slices/uiSlice.ts` (`SidebarMode` += `"ai"`, exported), `components/layout/Sidebar.tsx` (gated tab + `AISidebar`), `app/App.tsx` (`MainContent` keep-alive `AIChatView`), `app/Layout.tsx` (`AIRoot`, which loads `AIProvider` once AI is on), `features/settings/SettingsPage.tsx` (gated `ai` tab), `hooks/useNavigationHistory.ts`
- Markdown theme: `index.css` (`.hljs` transparent override)
- Native: `src-tauri/capabilities/default.json` (added `http://localhost:*` + `127.0.0.1:*`; that file covers `tauri dev` only, which is why packaged apps never reached a local engine until "Local engines over IPC")
- Deps added: `marked`, `remark-breaks`, `highlight.js`, `recharts` (lazy-loaded, code-split — chart artifacts only)

### Feature behavior shipped
- Toggleable **AI** tab (Settings → Features, default off), conversation list sidebar + chat center.
- Providers: **Detect local** + presets (Claude/OpenAI/OpenRouter/DeepSeek/Kimi/Ollama/LM Studio/Custom); keys in keychain; per-provider Test/Default-model; **Set as default** provider + "Default" badge.
- Model picker in **chat header** (always visible), grouped/sorted (default→connected→rest), works with no conversation (sets persisted default via `aiPrefsActions.setDefaultModelPref`).
- Streaming chat: **live block-memoized markdown** (marked Lexer split + per-block `memo`), `repairMarkdown` for incomplete tokens, `remark-breaks`, chat-tuned typography, code cards (language + copy, github-dark highlight).
- **Reasoning models**: `<think>` splitter + `reasoning_content`/Anthropic-thinking → collapsible "Thought for Ns" panel; gated by **Show reasoning** pref.
- **Token usage**: captured (OpenAI `stream_options.include_usage`, Anthropic usage) → optional per-message footer + tok/s (**Show token usage** pref).
- Per-message **copy** + **regenerate**; chats are kept per account in IndexedDB. Logging out takes them out of memory only: they are there again at the next login.
- **Edit and send again** on the person's own messages (`AIUserMessage.tsx` → `resendUserMessage`): the message and everything after it are replaced, with the drafts that were proposed there. A draft that is out, or on its way, stays listed. Not while a turn runs, because that turn still writes into those messages.
- **Model picker by keyboard**: it opens on the model in use; arrow keys, Home, End, Enter and Escape come from `PopoverMenu`.

### Contracts to preserve (don't break these)
- **Keys never in Redux** — only `llmManager` memory + keychain (`secretStore`). Slice holds non-secret config only. On the **web build**, `secretStore` keeps secrets in session memory by default (purged on logout); plaintext-localStorage persistence is an explicit risk-acknowledged opt-in (Settings → Security) — audit #95.
- All backends normalize to `ChatChunk`; UI/`streamRunner` never see provider-specific framing. An error an engine sends once its answer has begun (`data: {"error": …}`, status 200) is an `error` chunk too, and the words before it stay.
- AbortControllers + delta buffers live in `streamRunner` (module state), not Redux. The turn's AbortSignal threads through `ToolContext` into long-running tools (web-search fetches) — Stop/logout actually cancels the tool phase, and skipped calls get **cancelled stub results** so history stays provider-valid (audit #94).
- Streaming deltas are Redux-only; only the FINAL assistant message is persisted (`putMessage`). Zero-output error bubbles are NEVER persisted, and `buildEngineMessages` filters empty-text/no-toolCalls assistant messages + stubs orphan tool_calls — one empty message otherwise 400-bricks the whole conversation (audit #11/#12).
- `streamingByConversation` is **TURN-scoped** (set at the first `startAssistantMessage`, cleared only by `endTurn` in `runTurn`'s finally) — it must stay set through tool execution so `evictConversationMessages` can't wipe a conversation mid-turn (audit #12).
- `llmManager`/`webSearch` async paths re-check their **generation counter after every await**; `resetLLMManager` is called on logout, on an account switch AND on feature-flag-off (audit #49/#96). The cleanup of `AIProvider`'s effect calls it, with `abortAllTurns`, `resetWebSearch` and `teardownManagedEngine`. It has to be the cleanup: logging out and switching accounts unmount the whole shell, so a branch for "nobody is signed in" never runs.
- Untrusted model output: `AIMarkdown` scheme-allowlists URLs (`safeUrl`), no `rehype-raw`/raw HTML.

---

## ✅ DONE — Phase 1 (Interop + Artifacts + Agentic; all frontend) + research pass
Verified: `pnpm --filter @thewired/client typecheck` clean · **754 client tests pass** (+100) ·
`vite build` clean (recharts code-split into its own lazy `ChartArtifact` chunk — NOT in the main bundle).
A recon workflow mapped every integration surface + ran 5 external best-practice research briefs +
a UX critique; the validated decisions below are baked into the implementation. Briefs are summarized
inline where they changed the design.

### 1a. Context injection ("Ask AI" → INTO the model) — `features/ai/context/`
- `AIContext { kind, label, text(≤8k snapshot), refs{eventIds,pubkeys,naddr,spaceId,channelId}, defaultInstruction, trust:"untrusted" }` in `types/ai.ts`; `aiSlice.pendingContext` + `setPendingContext` + `selectPendingContext`.
- `context/aiContext.ts` — builders (`buildNote/Thread/DMConversation/DMMessage/Space/Channel/SelectionContext`; `buildProfileContext` is in `context/profileContext.ts`, outside the startup bundle) read live Redux, drop muted authors, clamp; `frameUntrustedBlock`/`frameUntrustedContext` wrap snapshots as data (used by `streamRunner.buildEngineMessages` before the user's text). `context/sendToAI.ts` (sidebarMode "ai" + clear active conv + stage context, no premature empty chats) + `context/useAskAI.ts` (+ navigate). `context/AIContextChip.tsx`.
- Composer seeds the instruction + shows a dismissible chip; the user bubble shows the chip in history (`AIMessageBubble`). `sendUserMessage(id, text, context?)` attaches it; only the final assistant message yields artifacts.
- **Surfaces wired:** `dm/DMMessageContextMenu`, `dm/DMConversationContextMenu`, `chat/ChatMessageContextMenu`, `spaces/notes/NoteActionBar` (+ parents `spaces/NotesFeed`, `profile/NoteCard`), `profile/UserPopoverCard`, `profile/ProfilePage` (overflow), `spaces/SpaceContextMenu` ("Catch me up"), `spaces/ChannelContextMenu` ("Summarize channel"), `profile/NoteThreadPage` (the whole thread, on the root note's action bar).
- **Not offered in an encrypted space.** Every context builder takes the event or the space id, so that it can refuse. Never give one bare text: a decrypted message looks like any other. A control is shown only where the builder would not refuse, through `useCanAskAI(event or space id)`.
- **Direct messages go to a model on another computer only after a yes.** The question belongs to the sending: `clearToSend` (`engine/sendCheck.ts`) looks at the messages that each request of a turn carries, at the provider and at the model. So it does not matter how a chat about them came to that model: picked in the composer, an old chat, a chat that was switched. It is asked once per provider while the account is signed in (`context/dmConsent.ts`). After a no nothing leaves, and the chat says how to go on. "Regenerate" and "Edit and send again" ask before they take messages away. The dialog is mounted in `AIProvider`; logging out ends an open question as a no.
- **Where a model runs is decided by provider and model**, not by the address alone (`runsHere` in `engine/tiers.ts`). An address on the same network is another computer. So is a model that Ollama passes on to its servers: `/api/tags` gives it a `remote_host`, or its name ends in `:cloud` or `-cloud`. The app does not choose such a model by itself while one that runs here is listed. It knows only what an engine tells: LM Studio can list models that run on the person's other devices (LM Link), and its API does not say which.
- **Chip preview:** `AIContext.preview` shows the actual content (truncated; image-only URLs → `🖼 image`) with the category as a caption; chips render content, not just a category label.

### 1b. Artifacts panel (OUT / rich rendering) — `features/ai/artifacts/` + right-panel wiring
- Right panel wired: `uiSlice` `PanelContext += "ai"` + defaults; `useRightPanelContext` `AI_TABS` + `sidebarMode==="ai"→"ai"`; `RightPanel` title/icon + `<ArtifactsPanel/>` mount.
- **Convention (research: artifacts-canvas brief → LibreChat/Claude in-band directive + fenced fallback):** `parseArtifacts.ts` recognizes fenced ` ```chart `/` ```table `/` ```document `, large code fences (≥15 lines), AND a `:::artifact{type title}` directive — model-agnostic (works for dumb local models). Returns ordered prose/artifact **segments**; the bubble renders prose as markdown and artifacts as inline **chips** (`ArtifactChip`) that open the canvas.
- Artifacts are a **deterministic projection of message text** (`artifactSync.ts`, id=`${messageId}#${i}`) — extracted on stream completion AND on hydration, so they survive reload with NO new IDB store (message text stays canonical).
- Renderers (`ArtifactRenderer`): document/code → `AIMarkdown`; **chart → lazy `ChartArtifact` (recharts)** from a hand-rolled, bounded, **palette-index-only** `chartSpec.ts` (no zod; clamps series/points/labels, rejects raw colors/CSS — research: recharts-safety brief); table → `TableArtifact` (GFM/JSON→table); image → `MediaLightbox`. `--chart-1…5` tokens added to `index.css`.
- `ArtifactActions` (copy/download) + `AIPublishMenu` (publish-out, below) in the panel header.

### 1c. Publish-out (manual; user is the actor — NOT gated) — `features/ai/publish/`
- `AIPublishMenu.tsx` ("…" on assistant messages + artifacts; hidden for read-only logins): Publish as note (`buildRootNote`), Publish as article (`ArticleComposeModal` → **new `buildArticle` kind:30023** in `eventBuilder.ts`), Post to space (`SpacePickerModal`+`buildChatMessage`/kind:1 + host-relay connect), Send as DM (`RecipientPickerModal`+`sendDM`). Modeled on `music/TrackActionPanel`.

### 1d. Agentic tool-use (gated) — `features/ai/tools/` + `gate/`
- `tools/{types,registry,readTools,writeTools,validate}.ts`. Tools → OpenAI/Anthropic schemas (already plumbed in the providers); **write tools omitted entirely when `signerType===null`** + re-checked at run time.
- READ (auto-run, results framed UNTRUSTED): `get_profile`, `read_thread`, `read_space_feed`, `list_my_spaces`, `search_notes` — reuse the `aiContext` builders, drop muted.
- WRITE (gated): `publish_note`/`reply_to`/`send_dm`/`post_to_space`/`publish_article`. `run()` builds NOTHING signed — it registers a `PendingWrite` (internal nanoid `id`; the provider `toolCallId` is kept as a field, never as identity — id-reusing OpenAI-compat servers must not collide/overwrite drafts, audit #48; the reducer also refuses id reuse) and returns an "awaiting approval" tool result using **neutral identifiers** ("a DM to the resolved recipient", "a message to the selected space") — space names / contact display names are attacker-authorable and stay on the approval card only (audit #93). Pending writes persist per-account in the `aiPendingWrites` IDB store (24h TTL → `expired`, unsignable; `publishing` interrupted by reload → `error`) — audit #98. `gate/PendingWriteCard.tsx` shows the exact draft + target (Intent Preview) with **Approve / Edit / Cancel**; `gate/approveWrite.ts` resolves relays/recipients app-side and signs via `signAndPublish`/`sendDM` ONLY on Approve (no optimistic publish; "Waiting for signer…" pending state for NIP-46; reports relay count). Max 3 open pending per conversation.
- **Tool loop** lives in `streamRunner` (depth ≤5): stream → run tools → re-feed results (providers now serialize assistant `tool_calls` + `tool`/`tool_result` messages — OpenAI `tool_calls`, Anthropic `tool_use`/`tool_result` blocks merged) → continue. `enableTools` pref (default on). Bubble shows a "Used …" tool indicator.
- **A call always ends** (`runTool` in `tools/registry.ts`): after 30 seconds (`TOOL_TIMEOUT_MS`), or when the person presses Stop. The tool's own signal fires, the call gets an error result that says what happened, and what the tool answers later goes nowhere. A write tool drafts nothing once its call is over (`register` in `writeTools.ts`). A new tool hands `ctx.signal` to whatever it waits for.
- **Models that cannot use tools** (`engine/toolSupport.ts`) are found out by trying. If the first thing a model answers is an error about tools, the same question goes out again without them. The model is remembered only if that error says tools are not supported and the second try is answered in words: engines also send errors about one call or one long chat, and those pass. A model also counts as unable after two rounds in a row in which no call made sense (unknown tool, unreadable arguments, a required one missing; after the first round it is told what was wrong). It is remembered per provider and model in `localStorage` (`thewired_ai_models_without_tools`), asked without tools from then on, and the chat says so once, under the answer where it was found out (`AIMessage.withoutTools`). Turning "Let the AI use tools" off and on forgets what was remembered.
- **Security (research: agentic-safety brief — OWASP LLM01/06, lethal trifecta, EchoLeak):** agent NEVER touches the signer; reads auto-run but every write is a human-gated proposal; untrusted content is data-framed; a turn can read untrusted content but cannot auto-act (the gate is the backstop); relays/recipients are resolved app-side, never model-chosen; recipients must be an npub/hex or an existing contact. `nostr-security` skill consulted.

### Web search (BYO key) — `features/ai/tools/webSearch.ts`
- A `web_search` READ tool (Tavily / Brave / Exa). Key in **keychain + in-memory cache** (`webSearchKeySecret`, loaded in `AIProvider`, never Redux); pref `webSearchEnabled` + `webSearchProvider` (non-secret). Settings: a "Web search" section (toggle + provider select + key input). Advertised only when enabled **and** a key is loaded (`getActiveTools` → `isWebSearchConfigured`). Results are framed UNTRUSTED (web = injection vector) and flow through the same gate — the agent can read the web but can't auto-act on it. **This is the template for adding more tools (MCP/RAG): just more `ToolDef`s.**

### Safe inline-HTML rendering — `markdown/remarkInlineTags.ts`
- Markdown has no underline syntax, so models emit `<u>` (and `<mark>`/`<sub>`/`<sup>`/`<b>`/`<i>`/`<del>`/`<br>`). We render a STRICT allowlist of bare, attribute-free inline tags by pairing CommonMark's `html` open/close nodes into mdast nodes carrying `data.hName` — **no `rehype-raw`** (nostr-security skill). Any attributes, other tags, scripts, or URLs never match and stay literal escaped text.

### Streaming/UX wins shipped alongside (research: streaming-md brief + UX critique)
- Scroll-to-bottom button + `aria-live="polite"` status region in `AIMessageList`; footer actions visible (opacity-60, not hidden); `AIPublishMenu` in the assistant footer.
- **Last-used model is cached** (`AIModelPicker` always writes the persisted default → new chats / "Ask AI" / restarts reuse it); model-groups selector memoized (no rebuild per streaming delta); list selectors return a shared frozen empty array.
- **Token stats labeled** (`↑ N in` / `↓ N out` / tok/s, each with a tooltip).
- **Personalization** (`AISettingsTab`): global system-prompt + temperature (per-conversation `systemPrompt` overrides), wired into every turn. Of the Claude models only 4.5 and 4.6 take a temperature, from 0 to 1; later ones answer any value but 1 with an error. So it goes to the models listed in `TAKES_TEMPERATURE` (`providers/anthropic.ts`) and to no other: a model the list does not know gets none.
- **Streaming markdown** (`AIMarkdown`): incremental tail re-lex (O(n²)→~O(n)), `repairMarkdown` applied to the last block only, and a CSS streaming caret (`.ai-streaming`).

### Contracts added in Phase 1 (don't break)
- **Agent never signs.** Tools only produce unsigned drafts; `gate/approveWrite.ts` is the ONLY place a tool-originated event is signed, and only on human Approve.
- **Artifacts are derived, idempotent:** id=`${messageId}#${index}`; re-extraction (completion + hydration) upserts. Don't give artifacts random ids or a separate IDB store without rethinking this.
- **Tool round-trip:** an assistant message with `toolCalls` MUST be followed by a `tool` result per call in `buildEngineMessages` (OpenAI rejects orphan tool messages). `executeToolCalls` always produces a result for every call.
- **Untrusted framing:** all injected context + all read-tool output go through `frameUntrustedBlock`.

---

## ✅ DONE — Phase 2 (managed local engine: `llama-server`)
Local AI with nothing else installed. Settings → AI → **Built-in engine**: download the runtime and a
model, Start, chat. Verified: `cargo test` in `client/src-tauri` (`cargo test llm::` for this
feature; CI runs it too), `cargo check --features tauri/custom-protocol`,
`pnpm --filter @thewired/client typecheck`, the full client suite, and live passes on Apple Silicon in
`tauri dev` and in a non-dev (production-origin) build (see "Live QA" below).

### Native — `client/src-tauri/src/llm.rs` + `llm/`
- **`llm/engine.rs` — the runtime.** Download-on-enable, NOT bundled (same reasoning as
  `cloudflared.rs`: the app bundle and its signature stay untouched, and only people who use local AI
  pay the download). One upstream llama.cpp build is pinned (`PINNED_BUILD`), with the exact size and
  SHA-256 of every archive we can select (macOS arm64/x64, Linux x64/arm64; CPU/Metal builds). The
  archive is verified BEFORE unpacking, unpacked into a staging directory through a strict entry filter
  (regular files, directories and sibling symlinks only; no `..`, absolute paths, hard links or
  out-of-tree links), checked with `codesign --verify --strict` on macOS, then renamed into place with
  an `.installed` marker. Lives in `<app_local_data_dir>/llm/engine/<build>/`.
  - *Deviation from the original plan:* the plan assumed a binary **we** sign. Upstream macOS builds
    are ad-hoc signed (no Developer ID), so there is no team to pin; the pinned SHA-256 is the trust
    anchor and `codesign` only proves the binary unpacked intact. Re-signing and hosting our own copy
    is a release-engineering follow-up (below).
- **`llm/catalog.rs` — vetted models.** Three GGUFs from the publisher's own repositories
  (Qwen2.5 1.5B, Qwen3 4B, Qwen3 8B; Apache-2.0), each pinned to a Hugging Face **commit**, byte size
  and SHA-256, with minimum/recommended memory. The webview names a model by id only; URLs and
  digests never cross IPC.
- **`llm/download.rs` — resumable verified downloads.** `<file>.part` + HTTP `Range` resume (append
  only when the server returns the exact range asked for; `200` restarts; `416` restarts once),
  free-disk check before any request (remaining bytes + 256 MB), progress over a
  `tauri::ipc::Channel`, cancel that keeps the partial. The file is hashed in full and renamed into
  place only when size and SHA-256 match; a mismatch deletes it. A `<file>.ok` fingerprint
  (size + mtime at verification) makes later launches skip re-hashing unless the file changed, in
  which case it is re-hashed and **removed** if wrong.
- **`llm/supervisor.rs` — lifecycle as a pure state machine** (`Stopped → Starting → Running ⇄
  Restarting → Failed`, plus `Stopping`). Every start/stop bumps a generation; background tasks carry
  theirs and stale transitions are ignored. Crash policy: 3 automatic restarts per 10 minutes with
  1 s / 2 s / 4 s backoff, then `Failed` with the reason.
- **`llm.rs` — the process.** `llama-server --host 127.0.0.1 --port <OS-picked> --model … --alias
  <id> --ctx-size 8192 --parallel 1 --jinja --no-webui`. A fresh 256-bit key per launch goes to the
  child via `LLAMA_API_KEY` in its **environment** (argv is world-readable). Readiness = `/health`
  is 200 **and** a request without the key is refused **and** one with it succeeds; otherwise the
  process is killed, not used. Killed on app exit (`RunEvent::Exit`), by a watchdog helper if the app
  dies without running its exit hook (macOS has no parent-death signal), and a stale pid record is
  reaped at next launch (only if it still points at our own binary).
- **Requests go through Rust, not the webview's HTTP stack.** `llm_request` takes a method + path
  from a fixed two-entry table (`POST /v1/chat/completions`, `GET /v1/models`), a JSON body and the
  model the chat expects; Rust adds the address and the key, makes the call, and streams the answer
  back over an IPC channel as text (never splitting a UTF-8 character). A request for a model other
  than the loaded one is refused, so an answer can never carry the wrong model's label.
  `llm_request_cancel` stops a stream.
  - *Why not let the webview fetch `127.0.0.1:<port>` itself?* That needs a loopback HTTP scope. The
    production origin's scope is HTTPS-only, the port changes per launch, and a capability added at
    runtime can never be removed, so every port the engine had ever used would stay reachable. It
    would also be a path that only exists in packaged builds. Over IPC there is nothing to grant and
    dev and packaged builds run the same code.
- **Downloads refuse anything that is not the file.** A response whose declared length (or
  `Content-Range` total) differs from the pinned size is rejected before a byte is written, so a
  captive portal's sign-in page answered with `200` can never become the prefix of a later resume.
  A response that declares nothing and stops short is rolled back to where it started.
- **Old builds are pruned.** After a new pinned build verifies and installs, every other entry in
  the engine folder (earlier builds, staging debris, leftover archives) is removed.

### IPC (all in `app_commands.rs` + `capabilities/app-commands.json`, main window only)
`llm_hardware_info`, `llm_models_list`, `llm_model_download`, `llm_download_cancel`,
`llm_model_delete`, `llm_engine_ensure`, `llm_server_start`, `llm_server_stop`, `llm_server_status`,
`llm_request`, `llm_request_cancel` (and `llm_local_request`, next section). Status changes are also emitted as the `llm-engine-status` event.
Failures are typed (`ErrorCode`: `insufficient_disk`, `hash_mismatch`, `unexpected_response`,
`startup_failed`, `port_unavailable`, `insufficient_memory`, `unsupported_platform`, `crashed`,
`model_mismatch`, …) so the UI can say what went wrong. No HTTP permission is involved: the engine
needs no entry in any capability file beyond its commands.

### Client
- `engine/managedEngine.ts` — the only caller of `llm_*`. Mirrors native state into
  `aiSlice.managed` (hardware, status, catalogue, download progress, last error per target) and
  registers the engine with `llmManager` as provider `managed-llama` (kind `local-llama`) once the
  runtime and a verified model are present. The provider is a thin facade: it starts the engine on
  first use (or switches model, or waits out an automatic restart), checks WHICH model ended up
  loaded, and then delegates to the shared **OpenAI-compatible adapter** with an IPC transport
  (`makeOpenAICompatProvider(config, getKey, fetchImpl)`), so `ChatChunk`s, tool calls and the write
  gate are identical to every other tier.
- `engine/tiers.ts` — tier ranking + default selection (pure).
- `ManagedEngineSection.tsx` (rendered at the top of `AISettingsTab`) + `managedFormat.ts` — status
  badge, machine summary, runtime row, model list with size and memory guidance, progress/cancel,
  resume/discard, start/stop/delete, and an error box per failure class.
- `AIProvider` brings the engine module up after the account's providers load, and tears it down
  (stopping the process) on logout, on an account switch or when the AI feature is turned off. The
  next account starts it again with its first question. Teardown is a no-op unless the module was
  brought up in this page, so someone with AI off makes no engine IPC call at all.
- Deleting a model, or discarding a partial download, asks first and names the model and the size.
- **Web build:** `isManagedEngineAvailable()` is false, nothing is invoked and the section renders
  nothing.

### Contracts added in Phase 2 (don't break)
- **The per-launch key and the engine's port never leave the native process.** There is no command
  that returns either, `EngineStatus` (native) and `aiSlice.managed.status` (client) have no field
  for them, and they are in no event. `llmManager` holds no key for the engine.
- **The webview never connects to the engine.** Requests go through `llm_request`'s fixed route
  table. Do not add a loopback HTTP scope or a runtime capability for the engine; a test fails if
  `llm.rs` grows build-specific code or a runtime capability grant.
- **Transport before status.** `applyStatus` settles the IPC client before `running` becomes
  visible in the store, and drops it the moment the engine is not `running`.
- **A chat is answered by the model it asked for.** `ensureManagedRunning` re-checks the loaded
  model after anything it waited for, and the native side refuses a request that names another. It
  looks at the chat's own signal and at the session each time too, so no model is started after Stop
  or after logging out.
- **The engine is never a stored provider.** `persistConfigs` skips `managed-llama`, the id is
  reserved, and the generic provider API refuses to edit or remove it.
- **Nothing unverified is executed or loaded.** No archive or model without a pinned digest is ever
  fetched; a failed check removes the file.
- **Loopback + key, always.** `server_args` binds `127.0.0.1` and never carries the key; a launch
  that would answer without the key is refused.

### Live QA (2026-11-15 `tauri dev`; 2026-11-16 non-dev build; macOS arm64, 36 GB)
Runtime download + verify + install; model download cancelled at 25%, resumed after an app restart
from the exact byte, verified (SHA-256 re-checked by hand against the pin); start; streamed chat; a
read-tool call (`list_my_spaces`) and a gated `publish_note` that was declined (never signed);
start-on-first-use from chat. Failure paths: engine killed → auto-restart on a new port + key and
chat works again; four kills → `Failed` with the reason; model corrupted in place → refused at start
and removed; graceful quit and a signal-terminated app both leave no engine behind; the port
answers 401 without or with a wrong key, binds loopback only, and has no web UI.

Non-dev build (`tauri build --debug --no-bundle`, run directly: UI served by the app on the
production origin `http://localhost:14420`, production CSP and capabilities, no dev server): the
engine commands pass the ACL; a chat sent with the engine stopped starts it and streams the reply
over IPC (usage reported); a read-tool call works; Stop ends the stream and the engine goes idle; a
killed engine restarts and chat works again; quit leaves nothing behind. In the same build the
HTTP plugin is refused on the engine's port ("url not allowed on the configured scope") while an
HTTPS control request succeeds.

### Remaining for Phase 2 (not done)
- **Windows.** Upstream archives are `.zip`; no asset is wired, so the tier reports "not available
  on this system". Needs zip extraction and Windows code signing (SmartScreen).
- **Signed-bundle pass.** A non-dev build (production origin, production CSP and capabilities) was
  exercised unbundled; a signed, notarized bundle on macOS and a Linux package were not.
- **Our own signed runtime.** Re-sign (and notarize) the pinned build and host it ourselves, then
  pin our Developer ID team in the `codesign` requirement like `cloudflared.rs` does.
- **Not exercised live:** Linux and Intel macOS (asset table is unit-tested only), the
  insufficient-disk and port-retry paths (unit/integration tests only).
- `llm_scan_local_models` (reuse GGUFs from LM Studio / Ollama / the HF cache) — deliberately left
  out: those files have no pinned digest. GPU detail (`wgpu`, `nvidia-smi`) and CUDA/Vulkan builds.
- Prune the archive's unused tools after install.

---

## ✅ DONE — Local engines over IPC
Ollama, LM Studio and any other OpenAI-compatible server the person runs on this computer.

The desktop app asked them through the HTTP plugin, and a built app's permission there covers `https`
only (`capabilities/localhost.json`), so `http://localhost:11434` was refused. Tier 1 therefore worked
in `tauri dev` and in a browser, and nowhere else. Now `engineFetch` hands every request for this
computer to the command `llm_local_request`, and Rust makes the HTTP call
(`src-tauri/src/llm/local.rs`). `tauri dev` goes the same way on purpose: what works there works in a
release.

A loopback entry in the HTTP scope would have been one line. It would also have given every script in
the page every port of this computer, with any path, method, header and body, and every answer. With
the command the page names a port and picks one of three questions. `ipc_acl_tests.rs` fails if
anything but `https` enters that scope.

### What Rust decides
- **Where to.** This computer and nowhere else. The command has no host argument, and `localhost` is
  answered inside the app (`127.0.0.1` and `::1`): no DNS, no hosts file, no proxy. A redirect is not
  followed.
- **What is asked.** `GET /api/tags` (how Ollama is recognised, and which of its models run elsewhere),
  `GET /v1/models`, `POST /v1/chat/completions`. The URL is built from this table; the page's own path
  never gets into it.
- **What goes along.** No header from the page, no cookie, no key. A chat's body is one line of JSON,
  at most 8 MiB, with the fields the app sends and no other, text as the content of a message and
  functions as tools. Both sides are tested against one example (`__tests__/chatRequest.json`): a
  field that is added in `openaiCompat.ts` has to be added in `llm/local.rs`.
- **What comes back.** JSON or an event stream. Any other answer is not from an engine, and the page is
  told its status number and nothing else.
- **How much and how long.** A list: 4 MiB, 10 seconds. A chat: 64 MiB, 2 hours, and at most 10 minutes
  without a byte (a large model is loaded before its first word). Stop hangs up on the engine, which
  makes it stop computing.
- **How many.** 16 different ports in one run of the app, and 16 requests open at once, the built-in
  engine's included.
- **The built-in engine** looks like a closed port here. It is asked through `llm_request`, which knows
  its key.

### What a hostile script in the page could do with it
Injected script is a disaster with or without this command: it can ask the signer to sign. What the
command adds to that:

It **could**
- tell whether something listens on 16 ports of its choice, and whether that is an AI engine
- read the engine's list of models, chat with them and read the answers. That costs computing time. It
  costs money if the program on the port passes questions on to a paid service.
- do the same with any other program here that answers these three routes without a key, as every
  program on this computer can.

With the command it **could not**
- reach another computer, by address, name, proxy or redirect
- use another route, such as Ollama's for downloading, copying or deleting models
- send a header, a cookie or a key
- read an answer that is neither JSON nor an event stream: a web page, a file, an error text
- give orders to a program that is no web server and reads line by line, such as a cache or a mail
  server: the only line that is the page's own is a chat request
- look through all ports, or keep a request going for ever
- learn the built-in engine's port or key

Each of these has a test in `llm/local.rs` that fails without it. Keep that file and this list in step.
What the page may reach without this command is decided by the content policy, not by this list.

### Client
- `engine/httpFetch.ts` picks the way by the address: `http` on this computer goes over IPC, `https` to
  the HTTP plugin as before, and anything else gets an error that says which addresses work. (Plain
  `http` to another computer was never in the scope.)
- `engine/ipcFetch.ts` hands the answer back as the `Response` a `fetch` gives, its body filled as the
  pieces arrive, for this command and for `llm_request`. Stop takes effect on this side at once,
  whatever the native side is doing.
- The address is the port and `/v1`, as in the presets; the error for any other path says so.
- Settings have no field for the key of a local engine, so a server that asks for one is not supported.
- **Web build:** there is no native side. The browser asks the engine itself, which must allow the
  page's origin.
- Tests: `llm/local.rs` (against a small server on loopback) and `localEngines.test.ts` (a fake bridge,
  and an HTTP plugin that refuses what a built app's refuses).

### Checked in a built app
A non-dev build on macOS (page served by the app on its own origin, release content policy and
permissions) with a stand-in for Ollama on port 11434. The HTTP plugin is refused, as before. Over IPC:
detect, list, test connection, a streamed chat, Stop (the engine sees the hang-up), an engine that
refuses tools and one that breaks off in the middle of an answer. Another route, a path with a host in
it, two lines of body, a field the app does not send, content that is not text, a tool that is no
function, a program that is no engine, a closed port and a 17th port are refused. **Not exercised:** a
real Ollama or LM Studio in a release build, and the app itself on Linux and Windows. The tests of the
command run on both.

---

## ⏭ REMAINING PHASES

### Phase 3 — Image + audio engines
Remote (DALL·E/Stability/fal/Replicate/ElevenLabs/MusicGen) = pure TS HTTP via `engineFetch`. Local (ComfyUI :8188 / A1111 :7860) = detect + HTTP: the desktop app asks loopback through `llm_local_request`, so each route they need goes into its table first (with its own limits, and a second look at what a hostile script gains); optional download/spawn reuses Phase-2 commands. Implement `imageProvider`/`audioProvider` (same `LLMProvider`, yield `image`/`audio` chunks — already in `ChatChunk`). Pipe into artifacts + publish-out (upload via `lib/api/blossom.ts`; consider kind:20).

### Phase 4 — In-process mistral.rs
`llm_infer_stream(prompt, model, Channel<TokenChunk>)` behind cargo `mistral` feature (default off). Evaluate mac-Metal-default-on hedge. `inProcessRust.ts` provider slot already reserved.

---

## ✅ Hardening pass (post-Phase-1 audit — 28 verified findings)
A `Workflow` audit (`ai-harden-audit`: correctness/security/perf/UX reviewers + adversarial verify) drove these. **Shipped:**
- **Perf:** `selectProviderConfigs` memoized via `createSelector` (was a fresh array each call → re-rendered the always-mounted model picker every streaming delta); picker's fallback scan made lazy; list selectors share a frozen empty array.
- **Security:** **EchoLeak fixed** — AI markdown + artifact images are **click-to-load** (`markdown/SafeImage.tsx`), never auto-fetched (a remote `<img>` was a zero-click exfil channel). `list_my_spaces` output now framed untrusted (+ name clamp). The gate shows the **recipient npub** (not just an attacker-influenceable display name). `approvePendingWrite` reads **live status** before signing (double-publish guard). **Per-turn caps**: ≤8 tool calls/turn + ≤5 web searches/user-message.
- **Correctness/robustness:** user **Stop** finalizes the partial as complete (no red "Cancelled." error; empty → bubble removed); **MAX_TOOL_DEPTH** forces a final tool-free answer + a hard loop bound (no silent tool-only bubble, no runaway); providers **synthesize missing tool-call ids** + drop empty-name fragments (id-less local models); explicit `isError` on `ToolRunResult` (no more `"Error"` string-sniffing); `removeMessage`/regenerate **prune orphaned artifacts**; SSE flushes a final event-framed payload with no trailing newline; Anthropic `max_tokens` 4096→8192; dead `evictConversationMessages` wired (evict prev conversation on switch).
- **UX/design-system:** **sidebar** rebuilt (search filter, relative timestamps, rename [`renameConversationEverywhere` now live], delete via `PopoverMenu`); **model picker → `PopoverMenu`** (+ `aria-haspopup`/`listbox`/`option`, Escape/click-outside/flip); **composer** Escape-to-stop, inline model badge, keyboard hint, suggested-prompt chips when empty; settings default-model controls relabeled ("Model when used" / "Set as default provider"); shared **`components/ui/Toggle`** extracted; `ArticleComposeModal` uses `Button`; field chrome unified; per-message **timestamps**; aria "Generating…" + `ThinkingDots` sr-only.

## Polish backlog (any time)
- **Tools for models without tool calling:** they are asked without tools today; asking for JSON in the text instead is not built. `finish_reason` quirks are not normalized.
- **Claude and tool history:** when the last round offers no tools, or tools were turned off in the middle of a chat, the request still carries earlier `tool_use` blocks but no `tools`. The API may refuse that (not verified). Its documented way to turn tools off for one request is to keep `tools` and send `tool_choice: none`.
- **More tools (registry is the template — `web_search` shipped):** MCP adapter (HTTP/SSE → `ToolDef`s); provider-native Anthropic `web_search`/OpenAI `file_search` toggle. _→ new thread._
- **RAG over the user's own posts (TODO):** opt-in embeddings + vector index over notes/DMs/spaces + a `search_knowledge` tool; `search_notes` is today's keyword stub. _→ new thread._
- **Deferred from the audit:** message-list **avatar grouping** of consecutive turns (timestamps done); artifact **versioning** (single-version per `${messageId}#${i}`). (`pendingWrites` persist/prune shipped in the 2026-06 audit remediation, Phase 5.)
- **Smaller:** math (`remark-math`+`rehype-katex`); mermaid renderer; model search box; conditional `stream_options.include_usage` for strict local servers; adopt the shared `Toggle` in the other settings tabs.

## Test coverage (Phase 1)
- **Logic:** `parseArtifacts` (fenced/directive/large-vs-small/unterminated/nested/MIME-map incl. svg→code), `chartSpec` (coerce/clamp/reject/pie/scatter/color-rejection), `tools/validate`, `aiContext` (framing + **delimiter-injection defense**, builders, muted filtering, preview/image marker), `tools` registry (signer gating, error paths, write→PendingWrite, 3-cap, no-DM-to-strangers), `webSearch` (per-provider request building, parse/cap, run success/error, config gating), `buildArticle`, `buildEngineMessages` (**tool round-trip serialization**), providers (`openaiCompat`/`anthropic` SSE→ChatChunk + tool reassembly + request-body serialization, non-ok→error), `approveWrite` (kind→builder→sign mapping, edits, failure path), `AIMarkdown` (incremental-lex equivalence + repair + **inline-HTML allowlist incl. `<script>`/attribute rejection**).
- **Components (RTL):** `AIContextChip`, `PendingWriteCard` (Intent Preview + Approve/Edit/Cancel), `SafeImage` (click-to-load).
- **Integration:** `streamRunnerLoop` — the tool loop end-to-end (read tool → re-feed → final answer; single-turn; depth cap forces a final answer + bounds the loop) against a scripted mock provider + the real store. Plus SSE final-flush, web-search budget, `list_my_spaces` framing.
- **Since then:** `localEngines` (IPC transport for Ollama / LM Studio), `providers` (what a request holds, errors in a running answer), `toolLimits` (a tool that hangs, Stop, no draft afterwards), `toolSupport` + `AIMessageBubble` (models without tools, said once), `aiEncryptedSpaces` + `askAIOffers` (where "Ask AI" is offered and where not), `dmConsent` (every way a chat about direct messages gets to a model), `AIModelPicker`, `editAndResend`, `lateConversations`, `aiPrefs`, `AIMessageList.virtual`.
- **Remaining gaps:** broader render tests for the chat view (message list / streaming bubble); the abort path is covered in logic but not via a full mid-stream-abort integration test.

## Verify
- `cd client/src-tauri && cargo test` (managed engine: `cargo test llm::`); `cargo check --features tauri/custom-protocol` for the production-only path
- `pnpm --filter @thewired/client typecheck` (clean)
- `pnpm exec vitest run` (in `client/`) — **754 pass**; AI-specific: `pnpm exec vitest run src/features/ai`
- `pnpm exec vite build` (in `client/`) — recharts is code-split into a lazy `ChartArtifact` chunk
- Manual (Phase 1): enable AI → right-click a note/thread/profile/DM → "Ask AI" pre-fills context → reply streams; a ` ```chart ` block opens the Artifacts panel; the assistant "…" publishes a note/article/space-msg/DM; "post a note saying hi" → a PendingWrite card → Approve publishes (reports relays), Cancel doesn't; read-only login shows no write tools / no publish menu.

## Phase 1 recon artifacts (this session)
A background `Workflow` (`ai-phase1-recon`) produced: surface maps (used to wire 1a/1c), and 5 research briefs — **artifacts-canvas** (in-band directive + fenced fallback; AI-SDK id-reconciliation; chip-not-badge), **recharts-safety** (lazy-load; bounded palette-index JSON spec), **agentic-safety** (lethal trifecta; human gate is the backstop; never ingest-and-act; EchoLeak), **streaming-md** (block-memo validated; O(n²) + caret + a11y gaps), **local-toolcalling** (engine/model support matrix + degradation tiers) — plus a UX critique. The actionable remainders are folded into the Polish backlog above.
