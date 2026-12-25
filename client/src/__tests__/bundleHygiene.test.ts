/**
 * Import rules that keep heavy code out of the startup bundle.
 *
 * A single static import in the wrong file silently puts hundreds of kilobytes
 * back in the entry chunk: the build still passes and nothing looks broken.
 * These checks read the source and fail on the import itself, naming the file.
 *
 * Type-only imports are fine everywhere (they are erased), and so are dynamic
 * `import()` calls: both are skipped.
 */
import { describe, it, expect } from "vitest";

// Every source file as text (tests and type declarations excluded).
const RAW = import.meta.glob<string>(
  ["../**/*.{ts,tsx}", "!../**/__tests__/**", "!../**/*.test.{ts,tsx}", "!../**/*.d.ts"],
  { query: "?raw", import: "default", eager: true },
);

const FILES = Object.entries(RAW).map(([key, text]) => ({
  rel: key.replace(/^\.\.\//, ""),
  text,
}));

/** Static `import ... from "<spec>"` statements that bring in a runtime value. */
function staticValueImports(text: string): Array<{ spec: string; statement: string }> {
  const found: Array<{ spec: string; statement: string }> = [];
  const re = /^[ \t]*(import|export)\s+(type\s+)?([^;'"]*?)\s*from\s*["']([^"']+)["']/gm;
  for (const m of text.matchAll(re)) {
    const [statement, , typeOnly, clause, spec] = m;
    if (typeOnly) continue;
    // `import { type A, type B } from` brings in no value either.
    const named = clause.match(/^\{([\s\S]*)\}$/);
    if (named) {
      const names = named[1].split(",").map((n) => n.trim()).filter(Boolean);
      if (names.length > 0 && names.every((n) => n.startsWith("type "))) continue;
    }
    found.push({ spec, statement: statement.trim().replace(/\s+/g, " ") });
  }
  // Side-effect imports: `import "x";`
  for (const m of text.matchAll(/^[ \t]*import\s*["']([^"']+)["']/gm)) {
    found.push({ spec: m[1], statement: m[0].trim() });
  }
  return found;
}

/** Dynamic `import("<spec>")` calls. */
function dynamicImports(text: string): string[] {
  return [...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
}

/** Files (outside `allowed`) with a dynamic import of a matching module. */
function dynamicOffenders(matches: (spec: string) => boolean, allowed: (rel: string) => boolean): string[] {
  const out: string[] = [];
  for (const { rel, text } of FILES) {
    if (allowed(rel)) continue;
    for (const spec of dynamicImports(text)) {
      if (matches(spec)) out.push(`${rel}: import("${spec}")`);
    }
  }
  return out;
}

function offenders(matches: (spec: string) => boolean, allowed: (rel: string) => boolean): string[] {
  const out: string[] = [];
  for (const { rel, text } of FILES) {
    if (allowed(rel)) continue;
    for (const imp of staticValueImports(text)) {
      if (matches(imp.spec)) out.push(`${rel}: ${imp.statement}`);
    }
  }
  return out;
}

/** The files the entry reaches by static imports: what the startup bundle holds. */
function startupFiles(): Set<string> {
  const texts = new Map(FILES.map((f) => [f.rel, f.text]));
  const reached = new Set(["main.tsx"]);
  // A Set hands out what is added while it is walked.
  for (const rel of reached) {
    for (const { spec } of staticValueImports(texts.get(rel) ?? "")) {
      if (!/^(@\/|\.)/.test(spec)) continue;
      const path = new URL(spec.replace(/^@\//, "/"), `file:///${rel}`).pathname.slice(1);
      const file = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"].map((end) => path + end).find((f) => texts.has(f));
      if (file) reached.add(file);
    }
  }
  return reached;
}

describe("the import scanner itself", () => {
  it("tells value imports from type-only and dynamic ones", () => {
    const sample = [
      'import Hls from "hls.js";',
      'import type HlsType from "hls.js";',
      'import { type Room, type Track } from "livekit-client";',
      'import { Room, type Track } from "livekit-client";',
      'const mod = await import("hls.js");',
      'export { a } from "./a";',
      'export type { B } from "./b";',
      'import "./side-effect";',
      "import {",
      "  connectToRoom,",
      "  type ConnectOptions,",
      '} from "@/lib/webrtc/livekitClient";',
    ].join("\n");

    expect(staticValueImports(sample).map((i) => i.spec)).toEqual([
      "hls.js",
      "livekit-client",
      "./a",
      "@/lib/webrtc/livekitClient",
      "./side-effect",
    ]);
  });

  it("finds dynamic imports, and only those", () => {
    const sample = [
      'import Hls from "hls.js";',
      'const mod = await import("hls.js");',
      "const other = await import(",
      '  "./livekitClient"',
      ");",
      'const worker = new URL("./w.ts", import.meta.url);',
    ].join("\n");
    expect(dynamicImports(sample)).toEqual(["hls.js", "./livekitClient"]);
  });

  it("sees the app's source", () => {
    expect(FILES.length).toBeGreaterThan(400);
    expect(FILES.some((f) => f.rel === "app/App.tsx")).toBe(true);
  });
});

describe("heavy libraries stay behind dynamic imports", () => {
  it("hls.js is never imported statically (use lib/media/hls.ts)", () => {
    expect(offenders((s) => s === "hls.js", () => false)).toEqual([]);
  });

  // One loader per heavy library means one place that handles a download that
  // failed (and retries it), instead of each caller growing its own.
  it("hls.js is loaded in one place: everything else goes through lib/media/hls.ts", () => {
    expect(dynamicOffenders((s) => s === "hls.js", (rel) => rel === "lib/media/hls.ts")).toEqual([]);
  });

  it("the room module is loaded in one place: the facade (lib/webrtc/livekit.ts)", () => {
    // The call debug dump (a `wiredDebug` command) reads the room directly.
    const allowed = new Set(["lib/webrtc/livekit.ts", "lib/debug/callTracker.ts"]);
    expect(dynamicOffenders((s) => /(^|\/)livekitClient$/.test(s), (rel) => allowed.has(rel))).toEqual([]);
  });

  it("music-metadata is loaded in one place: the track file parser", () => {
    expect(
      dynamicOffenders((s) => s === "music-metadata", (rel) => rel === "features/music/trackFileParser.ts"),
    ).toEqual([]);
  });

  it("livekit-client is value-imported only by the room module and its E2EE helpers", () => {
    const allowed = new Set([
      "lib/webrtc/livekitClient.ts",
      "lib/webrtc/e2ee/NostrKeyProvider.ts",
      "lib/webrtc/e2ee/e2eeWorker.ts",
    ]);
    expect(offenders((s) => s === "livekit-client" || s.startsWith("livekit-client/"), (rel) => allowed.has(rel))).toEqual(
      [],
    );
  });

  it("the room module and E2EE session are reached only through the facade (lib/webrtc/livekit.ts)", () => {
    const heavy = /(^|\/)(livekitClient|e2ee\/session|e2ee\/NostrKeyProvider|e2ee\/e2eeWorker|e2ee\/index|e2ee)$/;
    expect(
      offenders(
        (s) => heavy.test(s) && (s.includes("webrtc") || s.startsWith("./") || s.startsWith("../")),
        (rel) => rel.startsWith("lib/webrtc/"),
      ),
    ).toEqual([]);
  });

  it("music-metadata is never imported statically (parsers load when a file is picked)", () => {
    expect(offenders((s) => s === "music-metadata", () => false)).toEqual([]);
  });

  it("recharts stays inside the chart artifact", () => {
    expect(offenders((s) => s === "recharts", (rel) => rel === "features/ai/artifacts/ChartArtifact.tsx")).toEqual([]);
  });

  it("the markdown pipeline stays inside the two markdown renderers", () => {
    const libs = new Set(["react-markdown", "rehype-highlight", "remark-gfm", "remark-breaks", "highlight.js", "marked"]);
    const allowed = new Set(["features/longform/ArticleMarkdown.tsx", "features/ai/markdown/AIMarkdown.tsx"]);
    expect(
      offenders(
        (s) => libs.has(s) || s.startsWith("highlight.js/"),
        (rel) => allowed.has(rel) || rel.startsWith("features/ai/"),
      ),
    ).toEqual([]);
  });

  it("the article renderer is imported statically only by the rich text editor, which reads articles with its parser", () => {
    expect(
      offenders(
        (s) => /(^|\/)ArticleMarkdown$/.test(s),
        (rel) => rel === "features/longform/articleDocument.ts",
      ),
    ).toEqual([]);
  });

  it("the article stylesheet is loaded only with the lazy article renderer and editor", () => {
    const allowed = new Set(["features/longform/ArticleMarkdown.tsx", "features/longform/RichArticleEditor.tsx"]);
    expect(offenders((s) => s.endsWith("articleBody.css"), (rel) => allowed.has(rel))).toEqual([]);
    for (const rel of allowed) {
      const file = FILES.find((f) => f.rel === rel);
      expect(staticValueImports(file?.text ?? "").map((i) => i.spec), rel).toContain("./articleBody.css");
    }
  });

  it("no file uses the typography plugin's classes: it is not installed, so they style nothing", () => {
    const re = /\bprose-[a-z]+|class(?:Name)?=["'{`][^"'`]*\bprose\b/;
    expect(FILES.filter((f) => re.test(f.text)).map((f) => f.rel)).toEqual([]);
  });

  it("dnd-kit stays inside the drag-and-drop channel tree", () => {
    expect(offenders((s) => s.startsWith("@dnd-kit/"), (rel) => rel === "features/spaces/ChannelTreeDnd.tsx")).toEqual([]);
  });

  it("the rich text editor (tiptap) stays inside its own modules", () => {
    const own = ["RichArticleEditor.tsx", "articleDocument.ts", "articleWriter.ts"].map((name) => `features/longform/${name}`);
    expect(
      offenders(
        (s) =>
          s.startsWith("@tiptap/") ||
          s === "tiptap-markdown" ||
          /(^|\/)(RichArticleEditor|articleDocument|articleWriter)$/.test(s),
        (rel) => own.includes(rel),
      ),
    ).toEqual([]);
  });
});

describe("nostr-tools is imported by subpath", () => {
  // The package root is one built file that the bundler cannot take apart. A
  // single import from it ships all of it, next to the parts that already came
  // in through their subpaths.
  it("nothing imports a value from the package root", () => {
    const isRoot = (s: string) => s === "nostr-tools";
    expect(offenders(isRoot, () => false)).toEqual([]);
    expect(dynamicOffenders(isRoot, () => false)).toEqual([]);
  });
});

describe("the HTTP plugin stays out of the startup bundle", () => {
  // Its callers (uploads, DM attachments, LNURL, the AI engines) each make
  // their first request long after startup, and load it with import() then.
  // One static import anywhere puts it back in the `vendor` chunk.
  it("@tauri-apps/plugin-http is never imported statically", () => {
    expect(offenders((s) => s === "@tauri-apps/plugin-http", () => false)).toEqual([]);
  });
});

describe("a lazy chunk that failed to load can be loaded again", () => {
  // React keeps a rejected import for good: the view behind it stays broken
  // until the app is restarted. `lazyWithRetry`, and `lazyView` / `lazyModal`
  // on top of it, import again when a boundary is retried.
  it("nothing but lazyWithRetry uses React's own lazy()", () => {
    const using = FILES.filter(({ rel, text }) => {
      if (rel === "lib/lazyWithRetry.tsx") return false;
      return (
        /\bReact\.lazy\s*[(<]/.test(text) ||
        staticValueImports(text).some(({ spec, statement }) => spec === "react" && /\blazy\b/.test(statement))
      );
    });
    expect(using.map((file) => file.rel)).toEqual([]);
  });
});

describe("the AI engine stays out of the startup bundle", () => {
  // AIProvider brings the engine, its tools and the key handling with it.
  // AIRoot (in the shell) loads it once AI is on.
  it("nothing imports AIProvider statically", () => {
    expect(offenders((s) => /(^|\/)AIProvider$/.test(s), () => false)).toEqual([]);
  });
});

describe("the OS notification layer stays out of the startup bundle", () => {
  // osNotify.ts and osBadge.ts are reached through the lazy OsIntegration
  // chunk (hooks) and through import() in the store middleware. The settings
  // tab is itself a lazy route.
  const MAY_IMPORT = new Set([
    "features/notifications/osBadge.ts",
    "features/notifications/useOsBadge.ts",
    "features/notifications/useOsNotificationClicks.ts",
    "features/settings/NotificationSettingsTab.tsx",
  ]);

  it("osNotify and osBadge are imported statically only by the lazy pieces", () => {
    expect(offenders((s) => /(^|\/)os(Notify|Badge)$/.test(s), (rel) => MAY_IMPORT.has(rel))).toEqual([]);
  });

  it("the hooks are imported statically only by OsIntegration", () => {
    expect(
      offenders(
        (s) => /(^|\/)use(OsBadge|OsNotificationClicks|OpenedLinks)$/.test(s),
        (rel) => rel === "features/notifications/OsIntegration.tsx",
      ),
    ).toEqual([]);
  });
});

describe("the bell's list and the pop-ups stay out of the startup bundle", () => {
  // The bell (top bar) and the layout load them with lazyView; the startup
  // budget has no room for either.
  it("nothing imports NotificationPanel or NotificationToast statically", () => {
    expect(offenders((s) => /(^|\/)Notification(Panel|Toast)$/.test(s), () => false)).toEqual([]);
  });
});

describe("the report dialog stays out of the startup bundle", () => {
  it("is loaded in one place, on demand", () => {
    const isDialog = (s: string) => s.endsWith("/ReportDialog");
    const provider = "features/reports/ReportProvider.tsx";
    expect(offenders(isDialog, () => false)).toEqual([]);
    expect(dynamicOffenders(isDialog, (rel) => rel === provider)).toEqual([]);
    const file = FILES.find((f) => f.rel === provider);
    expect(file && dynamicImports(file.text)).toContain("./ReportDialog");
  });

  it("is the only one that sends a report", () => {
    const isSender = (s: string) => s.endsWith("/sendReport");
    expect(offenders(isSender, (rel) => rel === "features/reports/ReportDialog.tsx")).toEqual([]);
    expect(dynamicOffenders(isSender, () => false)).toEqual([]);
  });
});

describe("what writes the person's own lists stays out of the startup bundle", () => {
  // `ownListWriters` is loaded with the first change, or for the encrypted half
  // of a list. A writer is named for its list: followListWrite, muteListWrite,
  // pinListWrite, savedListWrite.
  const isInside = (s: string) => /(^|\/)(\w+ListWrite|privateHalf)$/.test(s);
  const isWriter = (s: string) => isInside(s) || /(^|\/)ownListWriters$/.test(s);
  const inChunk = (rel: string) => rel === "lib/nostr/ownListWriters.ts" || rel.endsWith("ListWrite.ts");

  it("the scanner sees them", () => {
    expect(offenders(isInside, () => false).length).toBeGreaterThan(3);
    expect(dynamicOffenders(isWriter, () => false).length).toBeGreaterThan(2);
  });

  it("only they import each other: everything else loads them on demand", () => {
    expect(offenders(isWriter, inChunk)).toEqual([]);
  });

  it("they are one chunk: nothing loads one of them by itself", () => {
    expect(dynamicOffenders(isInside, () => false)).toEqual([]);
  });

  // Following itself is in the startup bundle: profiles, the bell and friend
  // requests do it. The writer shows nothing, and leaves it to its caller to say
  // that a change was refused.
  it("follow.ts is the only way to the one for follows", () => {
    const users = FILES.filter(({ text }) => /\b(writeFollow|followFriend)\b/.test(text)).map(({ rel }) => rel);
    expect(users.sort()).toEqual(["lib/nostr/follow.ts", "lib/nostr/followListWrite.ts", "lib/nostr/ownListWriters.ts"]);
  });
});

describe("bringing a note to the people it names stays out of the startup bundle", () => {
  it("publish.ts loads it on demand, and nothing else does", () => {
    const isInbox = (s: string) => /(^|\/)inboxRelays$/.test(s);
    expect(offenders(isInbox, () => false)).toEqual([]);
    expect(dynamicOffenders(isInbox, (rel) => rel === "lib/nostr/publish.ts")).toEqual([]);
  });
});

describe("block markdown for messages stays out of the startup bundle", () => {
  // Chat is the landing view and most messages have no heading, list, quote
  // or masked link. RichContent tests a message for those marks and loads the
  // parser and its renderer with import() the first time one has them.
  it("nothing imports the block parser or its renderer statically, but each other", () => {
    expect(
      offenders(
        (s) => /(^|\/)(MessageBlocks|messageBlocks)$/.test(s),
        (rel) => rel === "components/content/MessageBlocks.tsx",
      ),
    ).toEqual([]);
  });

  it("the renderer is loaded in one place: RichContent", () => {
    expect(
      dynamicOffenders((s) => /(^|\/)MessageBlocks$/.test(s), (rel) => rel === "components/content/RichContent.tsx"),
    ).toEqual([]);
    const rich = FILES.find((f) => f.rel === "components/content/RichContent.tsx");
    expect(rich && dynamicImports(rich.text)).toContain("./MessageBlocks");
  });
});

describe("the print of a NIP-05 address stays out of the startup bundle", () => {
  // The mention list, the profile card and the search in the top bar show one.
  // They hold only the lazy wrapper, `Nip05Handle`.
  const isView = (s: string) => /(^|\/)Nip05HandleView$/.test(s);

  it("its component is loaded in one place: the wrapper", () => {
    expect(offenders(isView, () => false)).toEqual([]);
    expect(dynamicOffenders(isView, (rel) => rel === "features/profile/Nip05Handle.tsx")).toEqual([]);
  });

  it("what is known about addresses is not reached from the entry", () => {
    const reached = startupFiles();
    // The profile card and what "Ask AI" collects are startup code. The part
    // about a person is not.
    for (const rel of ["features/profile/UserPopoverCard.tsx", "features/ai/context/aiContext.ts"]) {
      expect(reached.has(rel), rel).toBe(true);
    }
    for (const rel of ["features/ai/context/profileContext.ts", "lib/nip05State.ts", "lib/nip05Utils.ts"]) {
      expect(FILES.some((f) => f.rel === rel), rel).toBe(true);
      expect(reached.has(rel), rel).toBe(false);
    }
  });
});

describe("the logout question stays out of the startup bundle", () => {
  // The profile menu is in the startup bundle and holds only `useLogoutPrompt`,
  // which loads the dialog with lazyModal the first time it has to ask.
  it("nothing imports the dialog statically", () => {
    expect(offenders((s) => /(^|\/)LogoutKeyDialog$/.test(s), () => false)).toEqual([]);
  });

  it("the key removal code is imported statically only by the two dialogs and Settings › Security", () => {
    const lazy = new Set([
      "features/identity/LogoutKeyDialog.tsx",
      "features/identity/RemoveStoredKeyDialog.tsx",
      "features/settings/SecuritySettingsTab.tsx",
    ]);
    expect(
      offenders((s) => /(^|\/)(removeKeysOnLogout|KeyRemovalWarning)$/.test(s), (rel) => lazy.has(rel)),
    ).toEqual([]);
  });
});

describe("the assistant starts with the feature, not with the app", () => {
  // It is off until somebody turns it on. Until then the shell needs three
  // small things of it: AIRoot, the settings the store reads, and the context
  // the "Ask AI" menus build. One import of anything else brings the engine,
  // the tools and the providers back into startup, for everybody.
  const STARTS = /^features\/ai\/(AIRoot|aiPrefs|context\/(aiContext|sendToAI|useAskAI))$/;

  it("the rest of the app imports none of its engine", () => {
    // Other screens may name what it reads of them (context/), the check of a
    // link's address, and the picture that waits for a click. The last two
    // import nothing else of it.
    const open = /^features\/ai\/(AIRoot|aiPrefs|context\/\w+|markdown\/(safeUrl|SafeImage))$/;
    const heavy = (s: string) => {
      const part = s.replace(/^(@\/|(\.\.\/)+)(features\/)?ai\//, "features/ai/");
      return part.startsWith("features/ai/") && !open.test(part);
    };
    // Settings › AI is inside the Settings route.
    const allowed = (rel: string) => rel.startsWith("features/ai/") || rel === "features/settings/AISettingsTab.tsx";
    expect(offenders(heavy, allowed)).toEqual([]);
  });

  it("the parts that start with the app import no other part", () => {
    const started = FILES.map((f) => f.rel).filter((rel) => STARTS.test(rel.replace(/\.tsx?$/, "")));
    expect(started).toHaveLength(5);
    const other = /(^|\/)(engine|tools|gate|artifacts)\/|(^|\/)(AIProvider|conversationActions)$/;
    expect(offenders((s) => other.test(s), (rel) => !started.includes(rel))).toEqual([]);
  });
});

describe("the list of stored keys stays out of the startup bundle", () => {
  // The login screen is in the startup bundle and loads the list with
  // lazyView. Add Account imports it directly, and is itself loaded on demand:
  // with lazyModal from the profile menu, and inside the Settings route.
  it("StoredKeys is imported statically only by Add Account", () => {
    expect(
      offenders((s) => /(^|\/)StoredKeys$/.test(s), (rel) => rel === "features/identity/AddAccountModal.tsx"),
    ).toEqual([]);
  });

  it("Add Account is imported statically only by Settings › App", () => {
    expect(
      offenders((s) => /(^|\/)AddAccountModal$/.test(s), (rel) => rel === "features/settings/AppSettingsTab.tsx"),
    ).toEqual([]);
  });

  // "Remove from this computer": the list loads the dialog with lazyModal the
  // first time a row asks for it.
  it("nothing imports the dialog that removes a stored key statically", () => {
    expect(offenders((s) => /(^|\/)RemoveStoredKeyDialog$/.test(s), () => false)).toEqual([]);
  });

  it("that dialog is loaded in one place: the list", () => {
    expect(
      dynamicOffenders((s) => /(^|\/)RemoveStoredKeyDialog$/.test(s), (rel) => rel === "features/identity/StoredKeys.tsx"),
    ).toEqual([]);
    const list = FILES.find((f) => f.rel === "features/identity/StoredKeys.tsx");
    expect(list && dynamicImports(list.text)).toContain("./RemoveStoredKeyDialog");
  });

  // It rewrites the saved session, which the login code owns, and the login
  // code is in the startup bundle. It is a file of its own so that it loads
  // with the removal code instead.
  it("the code that forgets a removed key's account is imported only by the removal code", () => {
    expect(
      offenders((s) => /(^|\/)forgetSignedOutAccount$/.test(s), (rel) => rel === "features/identity/removeKeysOnLogout.ts"),
    ).toEqual([]);
    const remover = FILES.find((f) => f.rel === "features/identity/removeKeysOnLogout.ts");
    expect(remover && staticValueImports(remover.text).map((i) => i.spec)).toContain("./forgetSignedOutAccount");
  });
});

describe("the DM service stays out of the startup bundle", () => {
  // Sending, editing and the crypto behind it. Note cards and the call notice
  // are in the startup bundle and load it with import() when something is sent.
  it("dmService is imported statically only by code that is itself loaded on demand", () => {
    const lazy = new Set([
      "features/ai/gate/approveWrite.ts",
      "features/ai/publish/AIPublishMenu.tsx",
      "features/dm/DMContactPanel.tsx",
      "features/dm/DMConversation.tsx",
      "features/dm/NewDMModal.tsx",
      "features/music/AlbumActionPanel.tsx",
      "features/music/TrackActionPanel.tsx",
      "features/spaces/InviteGenerateModal.tsx",
    ]);
    expect(offenders((s) => /(^|\/)dmService$/.test(s), (rel) => lazy.has(rel))).toEqual([]);
  });
});

describe("the activity and subscription chunks stay out of the startup bundle", () => {
  // Everything under features/notifications/activity/ and subscriptions/ is
  // loaded with import(): by the evaluator on the first event that tags the
  // account, and by performLogin for the feed. They may import each other, and
  // the receipt check, loaded on demand as well, asks relays the same way.
  const LAZY_DIRS = /^features\/notifications\/(activity|subscriptions)\//;
  const isLazyChunk = (s: string) => /(^|\/)notifications\/(activity|subscriptions)\//.test(s) || /^\.\.?\/(activity|subscriptions)\//.test(s);

  it("is never imported statically from outside", () => {
    // These borrow the relay read, and are in lazy chunks themselves.
    const borrows = [
      "features/voice/clearOldPresence.ts",
      "features/status/listening.ts",
      "features/status/statusStore.ts",
      "lib/lightning/verifiedZap.ts",
    ];
    expect(offenders(isLazyChunk, (rel) => LAZY_DIRS.test(rel) || borrows.includes(rel))).toEqual([]);
  });

  it("is loaded only by the evaluator and the sign-in flow", () => {
    expect(
      dynamicOffenders(
        isLazyChunk,
        (rel) =>
          LAZY_DIRS.test(rel) ||
          rel === "lib/nostr/notificationEvaluator.ts" ||
          rel === "lib/nostr/login/performLogin.ts",
      ),
    ).toEqual([]);
  });
});

describe("taking back old voice presence stays out of the startup bundle", () => {
  const isIt = (s: string) => /(^|\/)clearOldPresence$/.test(s);

  it("is loaded only by the sign-in flow, with import()", () => {
    expect(offenders(isIt, () => false)).toEqual([]);
    expect(dynamicOffenders(isIt, () => false)).toEqual([
      'lib/nostr/login/performLogin.ts: import("../../../features/voice/clearOldPresence")',
    ]);
  });
});

describe("user statuses stay out of the startup bundle", () => {
  // The member list, the profile card and the account menu are startup code.
  // They hold only the place for a status, `UserStatus`, and a lazy dialog.
  const FEATURE = (rel: string) => rel.startsWith("features/status/");
  const PLACE = "features/status/UserStatus.tsx";
  const isStatusCode = (s: string) => /(^|\/)status\/(?!UserStatus$)/.test(s);

  it("the rest of the app imports only the place statically", () => {
    // Settings is a lazy route.
    const settings = "features/settings/ProfileSettingsTab.tsx";
    expect(offenders(isStatusCode, (rel) => FEATURE(rel) || rel === settings)).toEqual([]);
  });

  it("the place brings in nothing of it", () => {
    const place = FILES.find((f) => f.rel === PLACE);
    expect(place).toBeDefined();
    expect(staticValueImports(place!.text).filter((imp) => imp.spec.startsWith("."))).toEqual([]);
    expect(dynamicImports(place!.text)).toEqual(["./UserStatusView"]);
  });

  it("only the sign-in flow loads what tells others about the player", () => {
    const isListening = (s: string) => /(^|\/)status\/listening$/.test(s);
    expect(dynamicOffenders(isListening, () => false)).toEqual([
      'lib/nostr/login/performLogin.ts: import("../../../features/status/listening")',
    ]);
  });
});

describe("the listen requests stay out of the startup bundle", () => {
  // The card of a release is in the startup bundle. It takes the button that
  // asks the artist from LazyRequestAccessButton.
  it("RequestAccessButton is imported statically only by the music views", () => {
    const views = new Set(["features/music/MusicLinkResolver.tsx", "features/music/TrackRow.tsx"]);
    expect(offenders((s) => /(^|\/)RequestAccessButton$/.test(s), (rel) => views.has(rel))).toEqual([]);
  });
});

describe("the encrypted-space codec stays out of the startup bundle", () => {
  // Only the encrypted-space chunk uses it. While the core package's index
  // re-exported it, the bundler put all of it (7.7 kB) in the entry chunk.
  const E2EE = (rel: string) => rel.startsWith("features/spaces/e2ee/");
  const isCodec = (s: string) => s === "@ishtarservices/core/space-keys";

  it("the scanner sees who uses it", () => {
    expect(offenders(isCodec, () => false).length).toBeGreaterThan(0);
  });

  it("it is imported only by the chunk, through its subpath", () => {
    expect(offenders(isCodec, E2EE)).toEqual([]);
    expect(dynamicOffenders(isCodec, () => false)).toEqual([]);
  });

  it("the core package's index does not re-export it", () => {
    const index = import.meta.glob<string>("../../../packages/core/src/index.ts", {
      query: "?raw",
      import: "default",
      eager: true,
    });
    const texts = Object.values(index);
    expect(texts).toHaveLength(1);
    expect(texts[0]).not.toMatch(/crypto\/spaceKeys/);
  });
});

describe("the saved list stays out of the startup bundle", () => {
  const FEATURE = (rel: string) => rel.startsWith("features/saved/");
  const LOADER = "features/saved/LazySaveControls.tsx";

  it("the rest of the app imports only the loader of its controls statically", () => {
    const isWriters = (rel: string) => rel === "lib/nostr/ownListWriters.ts"; // a lazy chunk itself
    expect(offenders((s) => /\/saved\/(?!LazySaveControls$)/.test(s), (rel) => FEATURE(rel) || isWriters(rel))).toEqual([]);
  });

  it("the loader brings in nothing of it", () => {
    const loader = FILES.find((f) => f.rel === LOADER);
    expect(loader).toBeDefined();
    expect(staticValueImports(loader!.text).filter((imp) => /^\.\/|\/saved\//.test(imp.spec))).toEqual([]);
    expect(dynamicImports(loader!.text)).toEqual(["./SaveControls"]);
  });

  it("the tab is loaded in one place: the profile page", () => {
    expect(dynamicOffenders((s) => /(^|\/)SavedTab$/.test(s), (rel) => rel === "features/profile/ProfilePage.tsx")).toEqual([]);
  });
});

describe("project notices stay out of the startup bundle", () => {
  // The banner, the store, the fetch and the shared contract behind them are
  // one lazy chunk, loaded by `ProjectNotices` (app/lazyRoutes.tsx). The
  // startup budget has room for that wrapper and its two mounts, no more.
  const CHUNK = (rel: string) =>
    rel === "components/layout/ProjectNoticeBar.tsx" || rel.startsWith("features/notices/");
  const isNoticeCode = (s: string) => /(^|\/)ProjectNoticeBar$/.test(s) || /(^|\/)notices\/notice[A-Z]\w*$/.test(s) || /^\.\/notice[A-Z]\w*$/.test(s);
  const isContract = (s: string) => s === "@ishtarservices/core/notices" || s === "@ishtarservices/shared-types/notices";

  it("the scanner sees the chunk", () => {
    expect(FILES.filter((f) => CHUNK(f.rel)).map((f) => f.rel).sort()).toEqual([
      "components/layout/ProjectNoticeBar.tsx",
      "features/notices/noticeAudience.ts",
      "features/notices/noticeConfig.ts",
      "features/notices/noticeFetch.ts",
      "features/notices/noticeStore.ts",
    ]);
  });

  it("nothing outside the chunk imports its code statically", () => {
    expect(offenders(isNoticeCode, CHUNK)).toEqual([]);
  });

  it("the banner is loaded in one place: the lazy wrapper", () => {
    expect(dynamicOffenders(isNoticeCode, (rel) => rel === "app/lazyRoutes.tsx")).toEqual([]);
    const routes = FILES.find((f) => f.rel === "app/lazyRoutes.tsx");
    expect(routes && dynamicImports(routes.text)).toContain("../components/layout/ProjectNoticeBar");
  });

  // The contract (parse, verify, match) is a subpath of the shared packages
  // and deliberately not in their index files: the startup code imports those
  // indexes, and everything an index re-exports lands in the entry chunk.
  it("the shared contract is imported only by the chunk, through its subpath", () => {
    expect(offenders(isContract, CHUNK)).toEqual([]);
    expect(dynamicOffenders(isContract, () => false)).toEqual([]);
  });

  it("the shared packages' index files do not re-export the contract", () => {
    const indexes = import.meta.glob<string>(
      ["../../../packages/core/src/index.ts", "../../../packages/shared-types/src/index.ts"],
      { query: "?raw", import: "default", eager: true },
    );
    const texts = Object.values(indexes);
    expect(texts).toHaveLength(2);
    for (const text of texts) expect(text).not.toMatch(/projectNotices/i);
  });

  // The stand-in key for development must not exist in a production build.
  // Vite replaces `import.meta.env.DEV` with `false` there and the block goes;
  // that only holds while every read of the variables sits inside the block.
  it("the test-key override is read in one file, inside its development-only block", () => {
    const readers = FILES.filter((f) => /VITE_NOTICE_TEST_/.test(f.text)).map((f) => f.rel);
    expect(readers).toEqual(["features/notices/noticeConfig.ts"]);

    const text = FILES.find((f) => f.rel === "features/notices/noticeConfig.ts")!.text;
    const start = text.indexOf("if (import.meta.env.DEV) {");
    expect(start).toBeGreaterThan(-1);
    // The block ends at the first closing brace at its own indentation.
    const end = text.indexOf("\n  }\n", start);
    expect(end).toBeGreaterThan(start);
    const outside = text.slice(0, start) + text.slice(end);
    expect(outside).not.toMatch(/import\.meta\.env\.VITE_NOTICE_TEST_/);
    expect(text.slice(start, end).match(/import\.meta\.env\.VITE_NOTICE_TEST_\w+/g)).toEqual([
      "import.meta.env.VITE_NOTICE_TEST_PUBKEY",
      "import.meta.env.VITE_NOTICE_TEST_RECOVERY",
      "import.meta.env.VITE_NOTICE_TEST_SPACE",
      "import.meta.env.VITE_NOTICE_TEST_MIRROR",
    ]);
  });

  // A notice is shown in its own banner and nowhere else: no bell entry, no
  // OS notification, no sound. It never raises `addNotification`.
  it("the chunk does not touch the notification system", () => {
    for (const file of FILES.filter((f) => CHUNK(f.rel))) {
      expect(file.text, file.rel).not.toMatch(/addNotification|notificationSlice|osNotify|osBadge/);
    }
  });
});

describe("the wallet and zap code stays out of the startup bundle", () => {
  // The provider in the shell loads the connections (WalletSession) and the
  // dialog (ZapModal), the event pipeline loads the receipt check with the first
  // receipt. The settings tab is itself a lazy route.
  const isWalletCode = (s: string) =>
    /(^|\/)(lightning\/\w+|WalletSession|ZapModal|walletManager|zapPayments|useWallet)$/.test(s);
  const LAZY = (rel: string) =>
    isWalletCode(rel.replace(/\.tsx?$/, "")) ||
    rel.startsWith("features/notifications/activity/") ||
    rel === "features/settings/WalletSettingsTab.tsx";

  it("nothing outside the lazy pieces imports it statically", () => {
    expect(offenders(isWalletCode, LAZY)).toEqual([]);
  });

  it("it is loaded by the wallet provider and the event pipeline only", () => {
    const loaders = new Set(["features/wallet/WalletProvider.tsx", "lib/nostr/pipeline/indexEvent.ts"]);
    expect(dynamicOffenders(isWalletCode, (rel) => loaders.has(rel))).toEqual([]);
    expect(dynamicOffenders(isWalletCode, () => false).length).toBeGreaterThan(0);
  });
});

describe("the app shell reaches lazy routes only through their lazy wrappers", () => {
  const SHELL = ["app/App.tsx", "app/Layout.tsx", "components/layout/Sidebar.tsx", "components/layout/RightPanel.tsx"];
  const LAZY_ONLY = [
    "features/settings/SettingsPage",
    "features/discover/DiscoverPage",
    "features/dm/DMView",
    "features/dm/DMSidebar",
    "features/dm/DMContactPanel",
    "features/relay/RelayStatusPanel",
    "features/profile/ProfilePage",
    "features/profile/NoteThreadPage",
    "features/profile/ProfileSidePanel",
    "features/longform/ArticlePage",
    "features/longform/ArticleEditorPage",
    "features/music/MusicRouter",
    "features/music/MusicSidebar",
    "features/music/MusicLinkResolver",
    "features/spaces/SpaceLinkResolver",
    "features/music/QueueContent",
    "features/music/NowPlayingDetail",
    "features/music/playbackBar/FloatingPlaybackBar",
    "features/onboarding/ProfileWizard",
    "features/onboarding/AppTour",
    "features/calling/CallController",
    "features/notifications/OsIntegration",
    "features/notifications/NotificationToast",
    "features/ai/AIChatView",
    "features/ai/AISidebar",
    "features/ai/artifacts/ArtifactsPanel",
    "features/discover/SpacePreviewPanel",
    "features/spaces/JoinSpaceModal",
    "features/settings/AppSettingsTab",
    // Desktop background mode, the cache upkeep and the saving of unsent
    // messages: loaded by `App` after the first paint.
    "/afterStart",
    "/draftStorage",
    "features/settings/backgroundStartup",
    "features/settings/backgroundMode",
    // Project notices: loaded through `ProjectNotices` in lazyRoutes.
    "components/layout/ProjectNoticeBar",
  ];

  it.each(SHELL)("%s has no static import of a lazy route", (rel) => {
    const file = FILES.find((f) => f.rel === rel);
    expect(file, `${rel} not found`).toBeDefined();
    const bad = staticValueImports(file!.text)
      .filter((imp) => LAZY_ONLY.some((target) => imp.spec.endsWith(target)))
      .map((imp) => imp.statement);
    expect(bad).toEqual([]);
  });

  // Nothing else fails when one of these calls is gone: the cache just grows
  // again, as it did for as long as nobody called the upkeep, and an unsent
  // message is lost on a restart.
  it.each([
    ["the cache upkeep", "startUpkeep", "/eviction"],
    ["the saving of unsent messages", "startDraftStorage", "/draftStorage"],
  ])("%s is started, after the first paint", (_what, start, module) => {
    const text = (rel: string) => FILES.find((f) => f.rel === rel)!.text;
    expect(dynamicImports(text("app/App.tsx"))).toContain("./afterStart");
    expect(text("app/afterStart.ts")).toMatch(new RegExp(`^\\s*${start}\\(\\);`, "m"));
    const isIt = (spec: string) => spec.endsWith(module);
    expect(offenders(isIt, (rel) => rel === "app/afterStart.ts" || rel.startsWith("features/settings/"))).toEqual([]);
  });
});

/** The files that lead from `main.tsx` to `target` by static imports alone, or
 *  null when it is loaded on demand. */
function startupPath(target: string): string[] | null {
  const byPath = new Map(FILES.map((file) => [file.rel, file.text]));
  const cameFrom = new Map<string, string | null>([["main.tsx", null]]);
  for (const rel of cameFrom.keys()) {
    if (rel === target) {
      const path: string[] = [];
      for (let at: string | null = rel; at; at = cameFrom.get(at)!) path.unshift(at);
      return path;
    }
    for (const { spec } of staticValueImports(byPath.get(rel)!)) {
      const from = spec.startsWith("@/") ? spec.slice(1) : spec.startsWith(".") ? `/${rel}/../${spec}` : null;
      if (!from) continue;
      const path = new URL(from, "file:///").pathname.slice(1);
      const found = [path, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`, `${path}/index.tsx`].find((p) => byPath.has(p));
      if (found && !cameFrom.has(found)) cameFrom.set(found, rel);
    }
  }
  return null;
}

describe("changing a person's own lists stays out of the startup bundle", () => {
  it("the scanner follows static imports from main.tsx", () => {
    expect(startupPath("lib/nostr/ownListStore.ts")).toContain("lib/nostr/loginFlow.ts");
  });

  // Startup only takes in what relays send (ownListStore) and records who has
  // answered. Nobody changes a list before the first paint.
  it("ownListRelays is loaded with the features that use it", () => {
    expect(startupPath("lib/nostr/ownListRelays.ts")).toBeNull();
  });
});
