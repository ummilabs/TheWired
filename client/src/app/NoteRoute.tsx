import { Navigate, useParams } from "react-router-dom";
import { resolveNoteRoute } from "../features/profile/noteRoute";
import { NoteNotFound } from "../features/profile/NoteNotFound";
import { NoteThreadPage } from "./lazyRoutes";

/** `/note/:noteId`: a hex id, `note1…` or `nevent1…` (see `resolveNoteRoute`). */
export function NoteRoute() {
  const { noteId } = useParams<{ noteId: string }>();
  const target = noteId ? resolveNoteRoute(noteId) : null;
  if (!target) return <NoteNotFound />;
  if (target.type === "redirect") return <Navigate to={target.path} replace />;
  return <NoteThreadPage key={target.id} noteId={target.id} relayHints={target.relays} />;
}
