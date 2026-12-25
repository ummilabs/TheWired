import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import type { ReactNode } from "react";
import type { UploadContext, UploadPlan } from "@ishtarservices/core";
import { createTestStore } from "@/__tests__/helpers/createTestStore";

const uploads: { name: string; plan: UploadPlan }[] = [];
let failNext = false;

vi.mock("@/lib/api/blossom", () => ({
  ownBlossomOrigin: () => "http://localhost:9080",
  blossomUpload: vi.fn(async (file: File, plan: UploadPlan) => {
    uploads.push({ name: file.name, plan });
    if (failNext) {
      failNext = false;
      throw new Error("Upload failed. http://localhost:9080: 500");
    }
    return { url: `${plan.servers[0]}/${"a".repeat(64)}.png`, sha256: "a".repeat(64), size: file.size, mimeType: file.type };
  }),
  blossomUploadBytes: vi.fn(),
}));

// Tauri webview drag-drop: capture every registered handler.
type DropHandler = (e: { payload: unknown }) => void | Promise<void>;
const dropHandlers: DropHandler[] = [];
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (h: DropHandler) => {
      dropHandlers.push(h);
      return () => {
        const i = dropHandlers.indexOf(h);
        if (i >= 0) dropHandlers.splice(i, 1);
      };
    },
  }),
}));
/** The native side: what `dropped_file_read` answers for each path. */
const readable = new Map<string, ArrayBuffer | number[]>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string, args: { path: string }) => {
    if (command !== "dropped_file_read") throw new Error(`unexpected command ${command}`);
    // A refused command answers with its text, not with an Error.
    return readable.get(args.path) ?? Promise.reject("the file could not be read");
  }),
}));

import { invoke } from "@tauri-apps/api/core";
import { blossomUpload } from "@/lib/api/blossom";
import { AttachmentPreview } from "@/components/chat/AttachmentPreview";
import { useFileUpload, dropZoneContains } from "../useFileUpload";
import { resetRetainedStateForTests } from "../useRetainedState";

function wrapper({ children }: { children: ReactNode }) {
  return <Provider store={createTestStore()}>{children}</Provider>;
}

function png(name = "pic.png") {
  return new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });
}

beforeEach(() => {
  uploads.length = 0;
  dropHandlers.length = 0;
  readable.clear();
  vi.mocked(invoke).mockClear();
  failNext = false;
  resetRetainedStateForTests();
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: () => {} }));
});

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

describe("useFileUpload context", () => {
  it("uploads under the plan for its context and records the context key", async () => {
    const { result } = renderHook(() => useFileUpload({ context: { kind: "space", spaceId: "s1", gateable: true } }), {
      wrapper,
    });
    act(() => result.current.addFiles([png()]));
    await waitFor(() => expect(result.current.attachments[0]?.status).toBe("done"));
    expect(uploads[0].plan).toEqual({ servers: ["http://localhost:9080"], scope: "s1", retryUnscoped: true });
    expect(result.current.attachments[0].contextKey).toBe("space:g:s1");
  });

  it("switching space with a pending attachment clears it (drop policy, as ChatView)", async () => {
    let context: UploadContext = { kind: "space", spaceId: "space-a", gateable: true };
    const { result, rerender } = renderHook(() => useFileUpload({ context, onContextChange: "drop" }), { wrapper });
    act(() => result.current.addFiles([png()]));
    await waitFor(() => expect(result.current.attachments).toHaveLength(1));

    context = { kind: "space", spaceId: "space-b", gateable: true };
    rerender();
    await waitFor(() => expect(result.current.attachments).toHaveLength(0));
    expect(uploads).toHaveLength(1);
  });

  it("re-renders with an equal context object don't drop anything", async () => {
    const { result, rerender } = renderHook(
      () => useFileUpload({ context: { kind: "space", spaceId: "space-a", gateable: true } }),
      { wrapper },
    );
    act(() => result.current.addFiles([png()]));
    await waitFor(() => expect(result.current.attachments[0]?.status).toBe("done"));
    rerender();
    rerender();
    expect(result.current.attachments).toHaveLength(1);
  });

  it("reupload policy uploads stale attachments again under the new context", async () => {
    let context: UploadContext = { kind: "public" };
    const { result, rerender } = renderHook(() => useFileUpload({ context, onContextChange: "reupload" }), {
      wrapper,
    });
    act(() => result.current.addFiles([png()]));
    await waitFor(() => expect(result.current.attachments[0]?.status).toBe("done"));

    context = { kind: "spaceAsset" };
    rerender();
    await waitFor(() => expect(uploads).toHaveLength(2));
    await waitFor(() => expect(result.current.attachments[0].status).toBe("done"));
    expect(result.current.attachments[0].contextKey).toBe("spaceAsset");
    expect(uploads[1].plan).toEqual({ servers: ["http://localhost:9080"], retryUnscoped: false });
  });

  it("manual policy keeps stale attachments flagged until the caller decides", async () => {
    let context: UploadContext = { kind: "public" };
    const { result, rerender } = renderHook(() => useFileUpload({ context, onContextChange: "manual" }), { wrapper });
    act(() => result.current.addFiles([png()]));
    await waitFor(() => expect(result.current.attachments[0]?.status).toBe("done"));
    context = { kind: "private" };
    rerender();
    expect(result.current.staleCount).toBe(1);
    act(() => result.current.dropStaleAttachments());
    await waitFor(() => expect(result.current.attachments).toHaveLength(0));
  });

  it("a failed upload can be retried", async () => {
    failNext = true;
    const { result } = renderHook(() => useFileUpload({ context: { kind: "dm" } }), { wrapper });
    act(() => result.current.addFiles([png()]));
    await waitFor(() => expect(result.current.attachments[0]?.status).toBe("error"));
    act(() => result.current.retryAttachment(result.current.attachments[0].id));
    await waitFor(() => expect(result.current.attachments[0]?.status).toBe("done"));
    expect(uploads).toHaveLength(2);
  });
});

// A chat or DM composer is one hook for many conversations. The upload context
// is the same for every DM and every channel of a space, so it cannot keep a
// file meant for one person away from the next.
describe("one composer, several conversations", () => {
  const names = (hook: { attachments: { file: File }[] }) => hook.attachments.map((a) => a.file.name);

  it("a file stays with the conversation it was added to", async () => {
    const { result, rerender } = renderHook(({ scope }) => useFileUpload({ context: { kind: "dm" }, scope }), {
      wrapper,
      initialProps: { scope: "alice" },
    });
    act(() => result.current.addFiles([png("for alice.png")]));
    // The switch happens while it still uploads.
    rerender({ scope: "bob" });
    expect(result.current.attachments).toEqual([]);
    expect(result.current.isUploading).toBe(false);
    act(() => result.current.addFiles([png("for bob.png")]));
    await waitFor(() => expect(result.current.attachments[0]?.status).toBe("done"));
    expect(names(result.current)).toEqual(["for bob.png"]);
    act(() => result.current.clearAttachments());
    expect(result.current.attachments).toEqual([]);

    rerender({ scope: "alice" });
    expect(names(result.current)).toEqual(["for alice.png"]);
    await waitFor(() => expect(result.current.attachments[0].status).toBe("done"));
  });

  it("a file whose upload no longer fits its conversation is dropped on the way back", async () => {
    const space = (spaceId: string, gateable: boolean): UploadContext => ({ kind: "space", spaceId, gateable });
    const { result, rerender } = renderHook(
      ({ scope, context }) => useFileUpload({ context, onContextChange: "drop", scope }),
      { wrapper, initialProps: { scope: "a", context: space("a", false) } },
    );
    act(() => result.current.addFiles([png()]));
    await waitFor(() => expect(result.current.attachments[0]?.status).toBe("done"));
    rerender({ scope: "b", context: space("b", true) });
    rerender({ scope: "a", context: space("a", false) });
    expect(result.current.attachments).toHaveLength(1);
    rerender({ scope: "b", context: space("b", true) });
    // Back in a space that keeps its files private now: the public copy must not go out there.
    rerender({ scope: "a", context: space("a", true) });
    expect(result.current.attachments).toEqual([]);
  });

  it("files of a message that did not go out come back where they were, with a preview that works", async () => {
    let n = 0;
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => `blob:${++n}` }));
    const { result, rerender } = renderHook(({ scope }) => useFileUpload({ context: { kind: "dm" }, scope }), {
      wrapper,
      initialProps: { scope: "alice" },
    });
    act(() => result.current.addFiles([png("one.png")]));
    await waitFor(() => expect(result.current.attachments[0]?.status).toBe("done"));
    const { attachments: sent, restoreAttachments } = result.current;
    act(() => result.current.clearAttachments());
    act(() => result.current.addFiles([png("two.png")]));
    rerender({ scope: "bob" });
    act(() => restoreAttachments(sent));
    expect(result.current.attachments).toEqual([]);
    rerender({ scope: "alice" });
    expect(names(result.current)).toEqual(["one.png", "two.png"]);
    expect(result.current.attachments[0].previewUrl).not.toBe(sent[0].previewUrl);
  });

  it("files of several messages come back in the order they were added", async () => {
    const { result } = renderHook(() => useFileUpload({ context: { kind: "dm" }, scope: "alice" }), { wrapper });
    const sent: (typeof result.current.attachments)[] = [];
    for (const message of [["1.png", "2.png"], ["3.png"], ["4.png"]]) {
      act(() => result.current.addFiles(message.map((name) => png(name))));
      await waitFor(() => expect(result.current.isUploading).toBe(false));
      sent.push(result.current.attachments);
      if (sent.length < 3) act(() => result.current.clearAttachments());
    }
    act(() => result.current.restoreAttachments(sent[0]));
    act(() => result.current.restoreAttachments(sent[1]));
    expect(names(result.current)).toEqual(["1.png", "2.png", "3.png", "4.png"]);
  });

  describe("after the composer was left and opened again", () => {
    const open = (scope = "alice", context: UploadContext = { kind: "dm" }) =>
      renderHook(() => useFileUpload({ context, scope }), { wrapper });

    it("a file is still there, and its upload ends where it can be seen", async () => {
      let arrive!: (result: { url: string; sha256: string; size: number; mimeType: string }) => void;
      vi.mocked(blossomUpload).mockReturnValueOnce(new Promise((resolve) => { arrive = resolve; }));
      const first = open();
      act(() => first.result.current.addFiles([png("slow.png")]));
      first.unmount();
      expect(open("bob").result.current.attachments).toEqual([]);
      const { result } = open();
      expect(names(result.current)).toEqual(["slow.png"]);
      expect(result.current.isUploading).toBe(true);
      await act(async () => arrive({ url: "u", sha256: "s", size: 1, mimeType: "image/png" }));
      expect(result.current.attachments[0]).toMatchObject({ status: "done", result: { url: "u" } });
    });

    it("what was tried again meanwhile counts, not the upload that was given up", async () => {
      let refuse!: () => void;
      vi.mocked(blossomUpload).mockReturnValueOnce(new Promise((_, reject) => { refuse = () => reject(new Error("late")); }));
      const space = (gateable: boolean): UploadContext => ({ kind: "space", spaceId: "s", gateable });
      const { result, rerender } = renderHook(
        ({ context }) => useFileUpload({ context, onContextChange: "reupload", scope: "s" }),
        { wrapper, initialProps: { context: space(false) } },
      );
      act(() => result.current.addFiles([png()]));
      rerender({ context: space(true) });
      await waitFor(() => expect(result.current.attachments[0].status).toBe("done"));
      await act(async () => refuse());
      expect(result.current.attachments[0]).toMatchObject({ status: "done", contextKey: "space:g:s" });
    });

    it("the files of a message that did not go out come back, whichever came first", async () => {
      const first = open();
      act(() => first.result.current.addFiles([png("one.png")]));
      await waitFor(() => expect(first.result.current.attachments[0].status).toBe("done"));
      const { attachments, clearAttachments, restoreAttachments } = first.result.current;
      act(() => clearAttachments());
      first.unmount();
      act(() => restoreAttachments(attachments));
      const second = open();
      expect(names(second.result.current)).toEqual(["one.png"]);
      act(() => second.result.current.clearAttachments());
      act(() => restoreAttachments(attachments));
      expect(names(second.result.current)).toEqual(["one.png"]);
    });

    it.each(["when it is opened", "while it is open"])("a file is dropped %s if it no longer fits its conversation", async (when) => {
      const space = (gateable: boolean): UploadContext => ({ kind: "space", spaceId: "s", gateable });
      const first = open("s", space(false));
      act(() => first.result.current.addFiles([png("public copy.png")]));
      await waitFor(() => expect(first.result.current.attachments[0].status).toBe("done"));
      const { attachments, clearAttachments, restoreAttachments } = first.result.current;
      if (when === "while it is open") act(() => clearAttachments());
      first.unmount();
      const second = open("s", space(true));
      if (when === "while it is open") act(() => restoreAttachments(attachments));
      expect(second.result.current.attachments).toEqual([]);
    });
  });
});

describe("Tauri native drop hit-test", () => {
  function rect(left: number, top: number, width: number, height: number): DOMRect {
    return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} } as DOMRect;
  }

  it("converts physical pixels and rejects zero-size zones", () => {
    const zone = document.createElement("div");
    zone.getBoundingClientRect = () => rect(100, 100, 200, 200);
    vi.stubGlobal("devicePixelRatio", 2);
    expect(dropZoneContains(zone, { x: 300, y: 300 })).toBe(true); // (150,150) css
    expect(dropZoneContains(zone, { x: 100, y: 100 })).toBe(false); // (50,50) css
    const hidden = document.createElement("div");
    hidden.getBoundingClientRect = () => rect(0, 0, 0, 0);
    expect(dropZoneContains(hidden, { x: 0, y: 0 })).toBe(false);
    expect(dropZoneContains(null, { x: 0, y: 0 })).toBe(false);
    vi.unstubAllGlobals();
  });

  it("two composers mounted: only the one under the cursor uploads, under its own context", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    vi.stubGlobal("devicePixelRatio", 2);

    function Composer({ context, testId, box }: { context: UploadContext; testId: string; box: DOMRect }) {
      const upload = useFileUpload({ context });
      return (
        <div
          data-testid={testId}
          ref={(el) => {
            if (el) el.getBoundingClientRect = () => box;
            upload.dropZoneRef.current = el;
          }}
        >
          {upload.attachments.length}
        </div>
      );
    }

    const store = createTestStore();
    const view = render(
      <Provider store={store}>
        {/* The DM view, visible on the left */}
        <Composer testId="dm" context={{ kind: "dm" }} box={rect(0, 0, 400, 600)} />
        {/* A ChatView kept mounted but hidden by ChannelPanel */}
        <Composer testId="chat" context={{ kind: "space", spaceId: "s1", gateable: true }} box={rect(0, 0, 0, 0)} />
        {/* Another composer on the right */}
        <Composer testId="right" context={{ kind: "public" }} box={rect(400, 0, 400, 600)} />
      </Provider>,
    );

    readable.set("/tmp/photo.png", new Uint8Array([1, 2, 3]).buffer);
    await waitFor(() => expect(dropHandlers).toHaveLength(3));
    await act(async () => {
      // (200, 300) CSS px = (400, 600) physical at 2x — inside the DM view only.
      for (const h of [...dropHandlers]) {
        await h({ payload: { type: "drop", paths: ["/tmp/photo.png"], position: { x: 400, y: 600 } } });
      }
    });

    await waitFor(() => expect(uploads).toHaveLength(1));
    expect(uploads[0].name).toBe("photo.png");
    expect(uploads[0].plan.scope).toBeUndefined();
    expect(view.getByTestId("dm").textContent).toBe("1");
    expect(view.getByTestId("chat").textContent).toBe("0");
    expect(view.getByTestId("right").textContent).toBe("0");
    vi.unstubAllGlobals();
  });

  it("asks for the media files only, and one that cannot be read is shown and does not cost the others", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    vi.stubGlobal("devicePixelRatio", 1);

    let context: UploadContext = { kind: "public" };
    const { result, rerender } = renderHook(() => useFileUpload({ context, onContextChange: "reupload" }), {
      wrapper,
    });
    const zone = document.createElement("div");
    zone.getBoundingClientRect = () => rect(0, 0, 400, 600);
    result.current.dropZoneRef.current = zone;
    rerender();

    readable.set("/tmp/photo.png", new Uint8Array([1, 2, 3]).buffer);
    // Where the webview cannot pass a buffer, the bytes arrive as a list.
    readable.set("C:\\clips\\clip.mp4", [4, 5]);
    await waitFor(() => expect(dropHandlers).toHaveLength(1));
    await act(async () => {
      await dropHandlers[0]({
        payload: {
          type: "drop",
          paths: ["/tmp/id_rsa", "/tmp/gone.jpg", "/tmp/photo.png", "C:\\clips\\clip.mp4"],
          position: { x: 10, y: 10 },
        },
      });
    });

    await waitFor(() => expect(uploads.map((u) => u.name)).toEqual(["photo.png", "clip.mp4"]));
    const [gone, ...sent] = result.current.attachments;
    expect(sent.map((a) => [a.file.type, a.file.size])).toEqual([
      ["image/png", 3],
      ["video/mp4", 2],
    ]);
    expect(vi.mocked(invoke).mock.calls.map(([, args]) => (args as { path: string }).path)).toEqual([
      "/tmp/gone.jpg",
      "/tmp/photo.png",
      "C:\\clips\\clip.mp4",
    ]);

    render(<AttachmentPreview attachments={[gone]} onRemove={() => {}} onRetry={() => {}} />);
    expect(screen.getByRole("alert")).toHaveTextContent("gone.jpg");
    expect(screen.getByRole("alert")).toHaveTextContent("Not attached: the file could not be read");
    expect(screen.queryByText("Retry")).toBeNull();

    // There is nothing to upload, whatever happens to the composer next.
    act(() => result.current.retryAttachment(gone.id));
    context = { kind: "private" };
    rerender();
    await waitFor(() => expect(uploads).toHaveLength(4));
    expect(uploads.map((u) => u.name)).not.toContain("gone.jpg");
    expect(result.current.attachments[0]).toEqual(gone);
    vi.unstubAllGlobals();
  });
});
