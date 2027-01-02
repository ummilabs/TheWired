import { useEffect, useRef, useState } from "react";
import { useStore } from "react-redux";
import { Button } from "@/components/ui/Button";
import { Modal, ModalTitle } from "@/components/ui/Modal";
import { Spinner } from "@/components/ui/Spinner";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { setMuted } from "@/features/mutes/setMuted";
import { useProfile } from "@/features/profile/useProfile";
import { isEncryptedSpaceId } from "@/features/spaces/e2ee/spaceIdFormat";
import { selectMuteRules } from "@/lib/content/muted";
import type { RootState } from "@/store";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import { addNotification } from "@/store/slices/notificationSlice";
import type { ReportTarget } from "./ReportProvider";
import { REPORT_NOTE_MAX, reportedSpace, sendReport, type ReportCategory } from "./sendReport";

const REASONS: [ReportCategory, string][] = [
  ["spam", "Spam"],
  ["harassment", "Harassment or hate"],
  ["nudity", "Nudity or sexual content"],
  ["child_safety", "It puts a child at risk"],
  ["illegal", "Violence or illegal content"],
  ["impersonation", "Pretending to be someone else"],
  ["malware", "Scam or harmful link"],
  ["copyright", "Copyright"],
  ["other", "Something else"],
];

const NOUNS: Record<number, string> = { 1: "note", 9: "message" };

/** Asks why something is reported, sends the report, says what happens next
 *  and offers to mute the account. */
function ReportDialogInner({ target, onClose }: { target: ReportTarget; onClose: () => void }) {
  const { profile } = useProfile(target.pubkey);
  const me = useAppSelector((s) => s.identity.pubkey);
  const muted = useAppSelector((s) => selectMuteRules(s).accounts.has(target.pubkey));
  const dispatch = useAppDispatch();
  const store = useStore<RootState>();
  const [category, setCategory] = useState<ReportCategory | null>(null);
  const [note, setNote] = useState("");
  const [state, setState] = useState<"asking" | "sending" | "sent">("asking");
  const [problem, setProblem] = useState<string | null>(null);

  // A remote signer can take minutes to answer, so the dialog may be closed
  // while a report is under way. A report that then fails is still announced,
  // unless another account is signed in by then: it is not that one's news.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  // Isolated and cut: a name is somebody else's text, inside sentences of ours.
  const name = <bdi>{(profile?.display_name || profile?.name || `${target.pubkey.slice(0, 8)}...`).slice(0, 60)}</bdi>;
  const space = reportedSpace(target);
  const what = "id" in target ? (NOUNS[target.kind] ?? "post") : name;

  const send = async () => {
    if (!me || !category) return;
    setState("sending");
    setProblem(null);
    try {
      await sendReport(me, target, category, note);
      setState("sent");
    } catch (err) {
      const reason = err instanceof Error ? err.message : "";
      setProblem(reason);
      setState("asking");
      if (!open.current && store.getState().identity.pubkey === me) {
        dispatch(
          addNotification({
            id: `report-${Date.now()}`,
            type: "chat",
            title: "Your report was not sent",
            body: reason,
            timestamp: Date.now(),
          }),
        );
      }
    }
  };

  return (
    <Modal open onClose={onClose}>
      <div className="w-full max-w-md rounded-2xl border-gradient card-glass p-6 text-left">
        {state === "sent" ? (
          <div role="status">
            <ModalTitle className="mb-2 text-lg font-bold text-heading">Report sent</ModalTitle>
            <p className="text-sm text-soft">
              The people who run The Wired will look at it. They can remove things from The Wired. Other Nostr apps and
              relays may still show them.
            </p>
            <p className="mt-2 text-sm text-soft">
              {muted ? <>You have muted {name}.</> : <>Mute {name} to stop seeing their posts and messages.</>}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              {!muted && (
                <Button variant="secondary" onClick={() => void setMuted("pubkey", target.pubkey, true)}>
                  Mute
                </Button>
              )}
              <Button onClick={onClose} autoFocus>
                Done
              </Button>
            </div>
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <ModalTitle className="mb-2 truncate text-lg font-bold text-heading">Report {what}</ModalTitle>
            <p className="mb-4 text-sm text-soft">
              Only the people who run The Wired see your report. {name} is not told
              {space ? ", and neither are the moderators of this space" : ""}.
              {isEncryptedSpaceId(space) && " They cannot read messages of an encrypted space, so say below what it is about."}
            </p>
            <fieldset disabled={state === "sending"}>
              <legend className="label-caps mb-1.5">Reason</legend>
              {REASONS.map(([value, label]) => (
                <label key={value} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm text-body hover:bg-surface-hover">
                  <input
                    type="radio"
                    name="report-reason"
                    checked={category === value}
                    onChange={() => setCategory(value)}
                    className="accent-primary"
                  />
                  {label}
                </label>
              ))}
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={REPORT_NOTE_MAX}
                rows={2}
                aria-label="Note"
                placeholder="Anything that helps (optional)"
                className="mt-3 w-full resize-none rounded-lg border border-border bg-field px-3 py-2 text-sm text-heading placeholder:text-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </fieldset>
            {problem !== null && (
              <p role="alert" className="mt-3 text-xs text-red-400">
                Your report was not sent. {problem}
              </p>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={!category || state === "sending"} className="gap-1.5">
                {state === "sending" && <Spinner size="sm" label="Sending the report" />}
                Send report
              </Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}

export const ReportDialog = withModalBoundary(ReportDialogInner, "report");
