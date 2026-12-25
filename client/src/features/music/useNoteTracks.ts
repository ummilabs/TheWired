import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { peekRetained, retain, useActiveAccount } from "@/hooks/useRetainedState";
import { APP_RELAY } from "@/lib/nostr/constants";
import { buildNaddrReference } from "@/lib/nostr/naddrEncode";
import { useAppSelector } from "@/store/hooks";
import type { MusicTrack } from "@/types/music";
import { MAX_NOTE_TRACKS, publishNoteTrack, type NoteTrackDraft } from "./noteTrack";
import { isTagReaderLoadError } from "./tagReaderError";

/** Shown when a picked file's tags were not read because the reader did not load. */
export const NOTE_TRACK_TAGS_UNREAD =
  "Couldn't read the track's title and length. Check your connection, then remove it and add it again, or reload the app if it keeps failing.";

/** Where tracks wait whose composer went away before their post was out. */
const LEFT_OVER = "note-tracks";

/** A track that didn't publish; the ones before it did and stay attached. */
export class NoteTrackError extends Error {
  constructor(
    message: string,
    readonly title: string,
    /** Tracks of this note already published (this run or an earlier one). */
    readonly published: number,
  ) {
    super(message);
  }
}

function stripExt(name: string): string {
  return name.replace(/\.[a-z0-9]+$/i, "");
}

/**
 * The note composer's audio: up to three files that each become a track on
 * Post, in order, before the note. A track that published stays published
 * (`posted`) across a failed attempt, so a retry quotes it instead of
 * uploading it again. If the composer goes away before that, the next one of
 * the same account has it.
 */
export function useNoteTracks() {
  const account = useActiveAccount();
  const [drafts, setDrafts] = useState<NoteTrackDraft[]>([]);
  const [published, setPublished] = useState<MusicTrack[]>(() => peekRetained(account, LEFT_OVER) ?? []);
  const deleted = useAppSelector((s) => s.events.deletedAddrIds);
  const posted = useMemo(() => published.filter((t) => !deleted[t.addressableId]), [published, deleted]);
  const [inCatalog, setInCatalog] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);

  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const postedRef = useRef(posted);
  postedRef.current = posted;
  /** Live count, so several files added in one go respect the cap. */
  const countRef = useRef(0);
  countRef.current = Math.max(countRef.current, drafts.length + posted.length);
  /** Set from the first track until the note is out, or something failed: that
   *  goes on without the composer. */
  const busyRef = useRef(false);
  const goneRef = useRef(false);
  useEffect(() => {
    goneRef.current = false;
    // What was left is with this composer now.
    retain(account, LEFT_OVER, undefined);
    return () => {
      goneRef.current = true;
      if (!busyRef.current && postedRef.current.length > 0) retain(account, LEFT_OVER, postedRef.current);
    };
  }, [account]);

  /** It ended without a note. When the composer isn't there to try again, the
   *  next one has the tracks that are out. */
  const noteFailed = useCallback(() => {
    busyRef.current = false;
    if (goneRef.current && postedRef.current.length > 0) retain(account, LEFT_OVER, postedRef.current);
  }, [account]);

  /** Drafts whose title the user typed: a late metadata read never overwrites it. */
  const editedRef = useRef(new Set<string>());

  const addFiles = useCallback((files: File[]) => {
    for (const file of files) {
      if (countRef.current >= MAX_NOTE_TRACKS) {
        setNotice(`${MAX_NOTE_TRACKS} tracks per note — the upload form takes more.`);
        return;
      }
      countRef.current += 1;
      const id = `trk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      setDrafts((prev) => [...prev, { id, file, title: stripExt(file.name) }]);
      // Title + length from the file's tags; the parser is heavy, so lazy.
      void import("./trackFileParser")
        .then(async ({ readAudioMetadata, parseFilename }) => {
          const meta = await readAudioMetadata(file);
          const title = meta.title || parseFilename(file.name).title;
          setDrafts((prev) =>
            prev.map((d) =>
              d.id === id
                ? { ...d, title: editedRef.current.has(id) || !title ? d.title : title, duration: meta.duration }
                : d,
            ),
          );
        })
        .catch((err: unknown) => {
          // The draft keeps its filename title either way. A reader that did
          // not load is worth saying; anything else about one file is not.
          if (isTagReaderLoadError(err)) setNotice(NOTE_TRACK_TAGS_UNREAD);
        });
    }
  }, []);

  const remove = useCallback((id: string) => {
    countRef.current = Math.max(0, countRef.current - 1);
    editedRef.current.delete(id);
    setNotice(null);
    setDrafts((prev) => prev.filter((d) => d.id !== id));
  }, []);

  const rename = useCallback((id: string, title: string) => {
    editedRef.current.add(id);
    setDrafts((prev) => prev.map((d) => (d.id === id ? { ...d, title } : d)));
  }, []);

  /** Start over. With `keepPosted`, the next post names what is out already. */
  const reset = useCallback((keepPosted = false) => {
    const kept = keepPosted ? postedRef.current : [];
    postedRef.current = kept;
    busyRef.current = false;
    countRef.current = kept.length;
    editedRef.current.clear();
    setDrafts([]);
    setPublished(kept);
    setInCatalog(false);
    setNotice(null);
    setProgress(null);
  }, []);

  /** The post goes without the published tracks. They stay published. */
  const leaveOutPosted = useCallback(() => {
    countRef.current -= postedRef.current.length;
    setPublished([]);
  }, []);

  /**
   * Publish every pending track in order and return the refs the note ends
   * with (earlier attempts' first). Throws a `NoteTrackError` at the first
   * failure; what published before it is kept.
   */
  const publishAll = useCallback(
    async (opts: { pubkey: string; artist: string; imageUrl?: string }): Promise<string[]> => {
      const out = [...postedRef.current];
      const queue = draftsRef.current;
      busyRef.current = true;
      try {
        for (let i = 0; i < queue.length; i++) {
          const draft = queue[i];
          setProgress(queue.length === 1 ? "Publishing track…" : `Publishing ${i + 1} of ${queue.length}…`);
          try {
            out.push(await publishNoteTrack(draft, { ...opts, inCatalog }));
            postedRef.current = [...out];
            setPublished(postedRef.current);
            setDrafts((prev) => prev.filter((d) => d.id !== draft.id));
          } catch (err) {
            noteFailed();
            const reason = err instanceof Error ? err.message : "Upload failed";
            throw new NoteTrackError(reason, draft.title.trim(), out.length);
          }
        }
        return out.map((t) => buildNaddrReference(t.addressableId, APP_RELAY));
      } finally {
        setProgress(null);
      }
    },
    [inCatalog, noteFailed],
  );

  return {
    drafts,
    posted,
    inCatalog,
    setInCatalog,
    notice,
    progress,
    atCap: drafts.length + posted.length >= MAX_NOTE_TRACKS,
    hasTracks: drafts.length + posted.length > 0,
    addFiles,
    remove,
    rename,
    reset,
    leaveOutPosted,
    publishAll,
    noteFailed,
  };
}

/** What the composer says when publishing a track failed. */
export function noteTrackErrorMessage(err: unknown): string {
  if (err instanceof NoteTrackError) {
    return err.published > 0
      ? `"${err.title}" didn't publish — the rest is attached, try again.`
      : `"${err.title}" didn't publish: ${err.message}`;
  }
  return err instanceof Error ? err.message : "Couldn't publish the track";
}
