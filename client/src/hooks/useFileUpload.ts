import { useState, useCallback, useRef, useEffect, useMemo, type Dispatch, type SetStateAction } from "react";
import { blossomUpload, blossomUploadBytes, type BlossomUploadResult } from "@/lib/api/blossom";
import { planForContext } from "@/lib/media/uploadPlan";
import { useAppSelector } from "@/store/hooks";
import { useRetainedState } from "@/hooks/useRetainedState";
import { encryptDMFile, uploadContextKey, type UploadContext, type UploadPlan } from "@ishtarservices/core";
import type { DMFileMeta } from "@ishtarservices/shared-types";
import { fileMediaDim } from "@/lib/media/mediaDims";

/** Evaluated per call (not at module load) so tests can stand in a Tauri window. */
function isTauriEnv(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** One shared import for every mounted composer's drop listener. */
let webviewModule: Promise<typeof import("@tauri-apps/api/webview")> | null = null;
function loadWebview() {
  webviewModule ??= import("@tauri-apps/api/webview");
  return webviewModule;
}

export interface UploadedAttachment {
  id: string;
  file: File;
  result: BlossomUploadResult | null;
  status: "uploading" | "done" | "error";
  error?: string;
  /** A dropped file that could not be read. `file` has only its name, and is
   *  never uploaded. */
  unreadable?: boolean;
  /** Local object URL for preview */
  previewUrl: string;
  /** Set when uploaded encrypted (DMs): the kind-15 metadata to send.
   *  `result.url` then points at the opaque ciphertext blob. */
  dmFile?: DMFileMeta;
  /** "WxH" of an image / video, read from the local file: sent as imeta `dim`. */
  dim?: string;
  /** `uploadContextKey` of the context this was uploaded under. An attachment
   *  is only ever sent under that same context (docs/MEDIA_STORAGE.md §1). */
  contextKey: string;
  /** Counts up, in the order the files were added. */
  no: number;
  /** Which upload this is about: the result of one that was given up is ignored. */
  attempt: number;
}

const NO_FILES: UploadedAttachment[] = [];
let added = 0;
let attempts = 0;

/** Encrypt (AES-256-GCM, docs/DM_WIRE_CONTRACT.md §3.4) and upload as an opaque blob. */
async function uploadEncrypted(
  file: File,
  dim: string | undefined,
  plan: UploadPlan,
): Promise<{ result: BlossomUploadResult; dmFile: DMFileMeta }> {
  const mime = file.type || "application/octet-stream";
  const plain = new Uint8Array(await file.arrayBuffer());
  const enc = encryptDMFile(plain);
  const result = await blossomUploadBytes(enc.ciphertext, "application/octet-stream", { plan, ext: "bin" });
  const dmFile: DMFileMeta = {
    url: result.url,
    fileType: mime,
    key: enc.key,
    nonce: enc.nonce,
    x: enc.x,
    ox: enc.ox,
    size: enc.size,
    ...(dim ? { dim } : {}),
  };
  return { result, dmFile };
}

const newId = () => `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB

const ACCEPTED_TYPES = [
  // Images
  "image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/svg+xml", "image/bmp",
  // Videos
  "video/mp4", "video/webm", "video/quicktime",
  // Audio
  "audio/mpeg", "audio/ogg", "audio/wav", "audio/flac", "audio/aac", "audio/mp4", "audio/webm",
  // Documents
  "application/pdf",
];

/** MIME lookup by extension for files with missing MIME type */
const EXT_TO_MIME: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
  webp: "image/webp", avif: "image/avif", svg: "image/svg+xml", bmp: "image/bmp",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav", flac: "audio/flac",
  aac: "audio/aac", m4a: "audio/mp4",
  pdf: "application/pdf",
};

function isAcceptedType(file: File): boolean {
  if (ACCEPTED_TYPES.includes(file.type)) return true;
  const ext = file.name.split(".").pop()?.toLowerCase();
  return ext ? ext in EXT_TO_MIME : false;
}

/**
 * Does a native (Tauri) drag position land on this drop zone? Tauri reports
 * physical pixels; the DOM works in CSS pixels. A zone that isn't laid out
 * (a mounted-but-hidden composer: zero-size rect) never matches, and when
 * something else is painted on top at that point (a modal), it owns the drop.
 */
export function dropZoneContains(zone: HTMLElement | null, position: { x: number; y: number }): boolean {
  if (!zone) return false;
  const scale = window.devicePixelRatio || 1;
  const x = position.x / scale;
  const y = position.y / scale;
  const r = zone.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return false;
  if (x < r.left || x > r.right || y < r.top || y > r.bottom) return false;
  const top = typeof document.elementFromPoint === "function" ? document.elementFromPoint(x, y) : null;
  return !top || zone.contains(top);
}

export interface UseFileUploadOptions {
  /** Where these uploads may go (docs/MEDIA_STORAGE.md §1). Required: there is
   *  no default context. */
  context: UploadContext;
  /** Encrypt before upload (DM attachments, kind 15). */
  encrypt?: boolean;
  /**
   * What happens to attachments uploaded under a previous context when
   * `context` changes (space switched, visibility changed): `drop` removes
   * them (default), `reupload` uploads them again under the new context,
   * `manual` leaves it to the caller (`dropStaleAttachments` /
   * `reuploadStaleAttachments`). A stale attachment is never sent as-is.
   */
  onContextChange?: "drop" | "reupload" | "manual";
  /**
   * The conversation the files are for, where one composer serves many in
   * turn. Files are shown, sent and cleared only in the one they were added
   * to, and wait there, also while no composer is open: a file meant for one
   * person is never offered to the next. `context` cannot tell two people, or
   * two channels of a space, apart.
   */
  scope?: string;
  /**
   * Offered every accepted file (picked, pasted or dropped) before it uploads;
   * return true to take it instead. The note composer takes audio this way:
   * audio on a note becomes a track, never a blob.
   */
  divert?: (file: File) => boolean;
}

/** Where files go: which conversation, its list, and what holds for them there. */
interface Place extends Pick<UseFileUploadOptions, "scope" | "context" | "divert"> {
  /** Reaches that list whichever conversation is open by then, or none. */
  setAttachments: Dispatch<SetStateAction<UploadedAttachment[]>>;
}

/** A dropped file has to be read first, and another conversation can be open by
 *  then. In the same one, what holds there now counts: its audience may have
 *  changed. */
const placeFor = (now: Place, dropped = now) => (dropped.scope === now.scope ? now : dropped);

export function useFileUpload(opts: UseFileUploadOptions) {
  const encrypt = !!opts.encrypt;
  const policy = opts.onContextChange ?? "drop";
  const contextKey = uploadContextKey(opts.context);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const context = useMemo(() => opts.context, [contextKey]);

  const prefs = useAppSelector((s) => s.mediaPrefs.prefs);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  const { scope } = opts;
  const [attachments, setAttachments] = useRetainedState(scope === undefined ? null : `files:${scope}`, NO_FILES);
  const place: Place = { scope, setAttachments, context, divert: opts.divert };
  const placeRef = useRef(place);
  placeRef.current = place;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dropZoneRef = useRef<HTMLDivElement>(null);
  const dragCounterRef = useRef(0);

  /** (Re)upload one attachment, under the current context unless told otherwise. */
  const startUpload = useCallback(
    ({ id, file, previewUrl }: UploadedAttachment, at = placeRef.current) => {
      const attempt = ++attempts;
      const plan = planForContext(at.context, prefsRef.current);
      const change = (which: (a: UploadedAttachment) => boolean, to: Partial<UploadedAttachment>) =>
        at.setAttachments((prev) => prev.map((a) => (which(a) ? { ...a, ...to } : a)));
      change((a) => a.id === id, {
        status: "uploading",
        error: undefined,
        result: null,
        dmFile: undefined,
        contextKey: uploadContextKey(at.context),
        attempt,
      });

      const current = (a: UploadedAttachment) => a.attempt === attempt;
      // Size of an image / video, read locally — never holds up a plain upload.
      const dimRead = fileMediaDim(file, previewUrl);
      void dimRead.then((dim) => {
        if (dim) change(current, { dim });
      });
      const upload = encrypt
        ? dimRead.then((dim) => uploadEncrypted(file, dim, plan))
        : blossomUpload(file, plan).then((result) => ({ result, dmFile: undefined as DMFileMeta | undefined }));
      upload
        .then(({ result, dmFile }) => change(current, { result, dmFile, status: "done" }))
        .catch((err) =>
          change(current, { status: "error", error: err instanceof Error ? err.message : "Upload failed" }),
        );
    },
    [encrypt],
  );

  const addFiles = useCallback(
    (files: FileList | File[], dropped?: Place) => {
      const at = placeFor(placeRef.current, dropped);
      for (const file of Array.from(files)) {
        if (!isAcceptedType(file)) {
          console.warn(`[Upload] Rejected file type: ${file.type || file.name}`);
          continue;
        }
        if (file.size > MAX_FILE_SIZE) {
          console.warn(`[Upload] File too large: ${file.name} (${file.size} bytes)`);
          continue;
        }
        if (at.divert?.(file)) continue;

        const attachment: UploadedAttachment = {
          id: newId(),
          file,
          result: null,
          status: "uploading",
          previewUrl: URL.createObjectURL(file),
          contextKey: uploadContextKey(at.context),
          no: ++added,
          attempt: 0,
        };
        at.setAttachments((prev) => [...prev, attachment]);
        startUpload(attachment, at);
      }
    },
    [startUpload],
  );

  /** Show a dropped file that could not be read among the others, with the reason. */
  const addUnreadable = useCallback((file: File, error: string, dropped: Place) => {
    const at = placeFor(placeRef.current, dropped);
    if (at.divert?.(file)) return;
    const contextKey = uploadContextKey(at.context);
    at.setAttachments((prev) => [
      ...prev,
      {
        id: newId(),
        file,
        result: null,
        status: "error",
        error,
        unreadable: true,
        previewUrl: "",
        contextKey,
        no: ++added,
        attempt: 0,
      },
    ]);
  }, []);

  const removeWhere = useCallback(
    (goes: (a: UploadedAttachment) => boolean) =>
      setAttachments((prev) => {
        for (const a of prev) if (goes(a)) URL.revokeObjectURL(a.previewUrl);
        return prev.some(goes) ? prev.filter((a) => !goes(a)) : prev;
      }),
    [setAttachments],
  );

  /** Remove attachments uploaded under a context other than the current one. */
  const dropStaleAttachments = useCallback(
    () => removeWhere((a) => a.contextKey !== contextKey),
    [removeWhere, contextKey],
  );

  /** Upload stale attachments again under the current context. */
  const reuploadStaleAttachments = useCallback(() => {
    for (const a of attachmentsRef.current) if (a.contextKey !== contextKey && !a.unreadable) startUpload(a);
  }, [startUpload, contextKey]);

  /** Retry a failed upload (under the current context). */
  const retryAttachment = useCallback(
    (id: string) => {
      const a = attachmentsRef.current.find((x) => x.id === id);
      if (a && a.status !== "uploading" && !a.unreadable) startUpload(a);
    },
    [startUpload],
  );

  // Never let an attachment ride along under another target: not when the
  // context changes, and not when files are back in a conversation (it was
  // opened again, or a message did not go out) whose context has changed since.
  const staleCount = attachments.filter((a) => a.contextKey !== contextKey).length;
  useEffect(() => {
    if (staleCount === 0) return;
    if (policy === "drop") dropStaleAttachments();
    else if (policy === "reupload") reuploadStaleAttachments();
  }, [staleCount, policy, dropStaleAttachments, reuploadStaleAttachments]);

  // ---- Tauri native file drop ----
  useEffect(() => {
    if (!isTauriEnv()) return;

    // Use a cancelled flag so the async listener can check if this effect
    // was cleaned up (fixes React StrictMode double-mount leak)
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    (async () => {
      try {
        const { getCurrentWebview } = await loadWebview();
        if (cancelled) return;

        const webview = getCurrentWebview();
        // Every mounted composer hears every native drop; only the one under
        // the cursor takes it.
        unlisten = await webview.onDragDropEvent(async (event) => {
          if (cancelled) return;
          const payload = event.payload;

          if (payload.type === "enter" || payload.type === "over") {
            setDragOver(dropZoneContains(dropZoneRef.current, payload.position));
          } else if (payload.type === "leave") {
            setDragOver(false);
          } else if (payload.type === "drop") {
            setDragOver(false);
            if (!dropZoneContains(dropZoneRef.current, payload.position)) return;
            const paths: string[] = payload.paths;
            if (!paths.length) return;
            const droppedOn = placeRef.current;

            const { invoke } = await import("@tauri-apps/api/core");
            const files: File[] = [];
            for (const path of paths) {
              const name = path.split(/[\\/]/).pop() || "file";
              const ext = name.split(".").pop()?.toLowerCase() ?? "";
              if (!(ext in EXT_TO_MIME)) continue;
              const type = EXT_TO_MIME[ext];

              try {
                // Reads only what was dropped, once (dropped_files.rs).
                // The bytes come as a list where the webview cannot pass a buffer.
                const data = await invoke<ArrayBuffer | number[]>("dropped_file_read", { path });
                files.push(new File([Array.isArray(data) ? Uint8Array.from(data) : data], name, { type }));
              } catch (reason) {
                // One unreadable file does not cost the person the others.
                if (!cancelled) addUnreadable(new File([], name, { type }), String(reason), droppedOn);
              }
            }
            if (files.length && !cancelled) addFiles(files, droppedOn);
          }
        });

        // If cleanup ran while we were awaiting, unlisten immediately
        if (cancelled && unlisten) {
          unlisten();
        }
      } catch {
        // Tauri API not available
      }
    })();

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [addFiles, addUnreadable]);

  // ---- HTML5 drag-and-drop ----
  useEffect(() => {
    // In Tauri, native onDragDropEvent handles file drops. Skip HTML5 listeners
    // to avoid double-processing.
    if (isTauriEnv()) return;

    const zone = dropZoneRef.current;
    if (!zone) return;

    const onDragEnter = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCounterRef.current++;
      if (e.dataTransfer?.types.includes("Files")) {
        setDragOver(true);
      }
    };

    const onDragOver = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
    };

    const onDragLeave = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCounterRef.current--;
      if (dragCounterRef.current === 0) {
        setDragOver(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCounterRef.current = 0;
      setDragOver(false);

      if (e.dataTransfer?.files.length) {
        addFiles(e.dataTransfer.files);
      }
    };

    zone.addEventListener("dragenter", onDragEnter);
    zone.addEventListener("dragover", onDragOver);
    zone.addEventListener("dragleave", onDragLeave);
    zone.addEventListener("drop", onDrop);

    return () => {
      zone.removeEventListener("dragenter", onDragEnter);
      zone.removeEventListener("dragover", onDragOver);
      zone.removeEventListener("dragleave", onDragLeave);
      zone.removeEventListener("drop", onDrop);
    };
  }, [addFiles]);

  const removeAttachment = useCallback((id: string) => removeWhere((a) => a.id === id), [removeWhere]);

  const clearAttachments = useCallback(() => removeWhere(() => true), [removeWhere]);

  /** Put back the attachments of a message that did not go out, where they were. */
  const restoreAttachments = useCallback(
    (gone: UploadedAttachment[]) => {
      const back = gone.map((a) => ({ ...a, previewUrl: URL.createObjectURL(a.file) }));
      setAttachments((prev) => [...back, ...prev].sort((a, b) => a.no - b.no));
    },
    [setAttachments],
  );

  const openFilePicker = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (e.target.files?.length) {
        addFiles(e.target.files);
      }
      e.target.value = "";
    },
    [addFiles],
  );

  const isUploading = attachments.some((a) => a.status === "uploading");
  const hasAttachments = attachments.length > 0;

  return {
    attachments,
    /** The current context's key; an attachment with another key is stale. */
    contextKey,
    staleCount,
    addFiles,
    removeAttachment,
    clearAttachments,
    restoreAttachments,
    retryAttachment,
    dropStaleAttachments,
    reuploadStaleAttachments,
    openFilePicker,
    handleFileInputChange,
    fileInputRef,
    dropZoneRef,
    dragOver,
    isUploading,
    hasAttachments,
  };
}
