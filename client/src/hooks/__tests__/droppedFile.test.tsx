/**
 * The desktop app reads a dropped file before it can be uploaded, and that
 * takes a moment. Where the file goes was settled when it was let go of: not in
 * whichever conversation is open once it has been read.
 */
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import type { ReactNode } from "react";
import type { UploadContext, UploadPlan } from "@ishtarservices/core";
import { invoke } from "@tauri-apps/api/core";
import { createTestStore } from "@/__tests__/helpers/createTestStore";

type DropHandler = (e: { payload: unknown }) => Promise<void>;
const app = vi.hoisted(() => ({ uploads: [] as unknown[], drop: null as unknown }));
vi.mock("@/lib/api/blossom", () => ({
  ownBlossomOrigin: () => "http://localhost:9080",
  blossomUpload: async (file: File, plan: UploadPlan) => {
    app.uploads.push([file.name, plan.scope]);
    return { url: file.name, sha256: "", size: 1, mimeType: file.type };
  },
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async (handler: DropHandler) => { app.drop = handler; return () => {}; } }),
}));

import { useFileUpload, type UseFileUploadOptions } from "../useFileUpload";
import { resetRetainedStateForTests } from "../useRetainedState";

const space = (spaceId: string): UploadContext => ({ kind: "space", spaceId, gateable: true });
const refuses = vi.fn(() => true);

/** A composer that a file is dropped on; `read()` or `fail()` lets the reading end. */
async function dropped(where: UseFileUploadOptions) {
  const zone = document.createElement("div");
  zone.getBoundingClientRect = () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }) as DOMRect;
  const store = createTestStore();
  const view = renderHook((options: UseFileUploadOptions) => useFileUpload(options), {
    initialProps: where,
    wrapper: ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>,
  });
  view.result.current.dropZoneRef.current = zone;
  await waitFor(() => expect(app.drop).not.toBeNull());
  let read!: () => void;
  let fail!: () => void;
  vi.mocked(invoke).mockReturnValueOnce(new Promise((resolve, reject) => {
    read = () => resolve([1, 2, 3]);
    fail = () => reject("the file could not be read");
  }));
  const taken = (app.drop as DropHandler)({ payload: { type: "drop", paths: ["/tmp/photo.png"], position: { x: 5, y: 5 } } });
  await waitFor(() => expect(invoke).toHaveBeenCalled());
  const end = (how: () => void) => act(async () => { how(); await taken; });
  return {
    ...view,
    names: () => view.result.current.attachments.map((a) => a.file.name),
    read: () => end(read),
    fail: () => end(fail),
  };
}

beforeEach(() => {
  resetRetainedStateForTests();
  app.uploads = [];
  app.drop = null;
  refuses.mockClear();
  vi.mocked(invoke).mockClear();
  (window as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {};
  vi.stubGlobal("devicePixelRatio", 1);
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: () => {} }));
});
afterEach(() => {
  delete (window as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
});

it("belongs to the conversation it was dropped on, and is uploaded for that one", async () => {
  const { read, rerender, names } = await dropped({ scope: "a", context: space("a") });
  rerender({ scope: "b", context: space("b") });
  await read();
  expect(names()).toEqual([]);
  expect(app.uploads).toEqual([["photo.png", "a"]]);
  rerender({ scope: "a", context: space("a") });
  expect(names()).toEqual(["photo.png"]);
});

it("is refused when files could not be sent where it was dropped, whatever is open by then", async () => {
  const { read, rerender, names } = await dropped({ scope: "a", context: space("a"), divert: refuses });
  rerender({ scope: "b", context: space("b"), divert: () => false });
  await read();
  expect(refuses).toHaveBeenCalledTimes(1);
  expect(app.uploads).toEqual([]);
  expect(names()).toEqual([]);
});

it("is not refused by the conversation that was opened meanwhile", async () => {
  const { read, rerender } = await dropped({ scope: "a", context: space("a"), divert: () => false });
  rerender({ scope: "b", context: space("b"), divert: refuses });
  await read();
  expect(refuses).not.toHaveBeenCalled();
  expect(app.uploads).toEqual([["photo.png", "a"]]);
});

it("follows the audience of the same note when that changes meanwhile", async () => {
  const { read, rerender, result } = await dropped({ context: { kind: "public" }, onContextChange: "reupload" });
  rerender({ context: { kind: "private" }, onContextChange: "reupload" });
  await read();
  expect(app.uploads).toHaveLength(1);
  expect(result.current.attachments[0].contextKey).toBe("private");
});

it("that cannot be read is shown where it was dropped", async () => {
  const { fail, rerender, names, result } = await dropped({ scope: "a", context: space("a") });
  rerender({ scope: "b", context: space("b") });
  await fail();
  expect(names()).toEqual([]);
  rerender({ scope: "a", context: space("a") });
  expect(names()).toEqual(["photo.png"]);
  expect(result.current.attachments[0]).toMatchObject({ unreadable: true, contextKey: "space:g:a" });
});

it("that cannot be read is refused like any other where files cannot be sent", async () => {
  const { fail, rerender, names } = await dropped({ scope: "a", context: space("a"), divert: refuses });
  rerender({ scope: "b", context: space("b"), divert: () => false });
  await fail();
  expect(refuses).toHaveBeenCalledTimes(1);
  rerender({ scope: "a", context: space("a"), divert: refuses });
  expect(names()).toEqual([]);
});
