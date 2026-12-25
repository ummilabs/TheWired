import { useLayoutEffect, useRef, useState } from "react";
import { Music2, Smile } from "lucide-react";
import { AppLink } from "@/components/content/AppLink";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import { useNearViewport } from "@/hooks/useNearViewport";
import { useAppSelector } from "@/store/hooks";
import { STATUS_TYPES, type Status } from "./status";
import { StatusModal } from "./StatusModal";
import { useStatuses } from "./statusStore";

export interface UserStatusViewProps {
  pubkey: string;
  /** A row of a list has room for one line of plain text. A profile page also
   *  has the way to set one's own. */
  on: "row" | "card" | "page";
  /** Called when it takes up more or less room than before. */
  onResize?: () => void;
}

export function UserStatusView(props: UserStatusViewProps) {
  return (
    <ErrorBoundary variant="inline" label="user-status" fallback={null} resetKeys={[props.pubkey]}>
      {props.on === "row" ? <RowStatus pubkey={props.pubkey} /> : <CardStatus {...props} />}
    </ErrorBoundary>
  );
}

/** Asked about only while the row is on screen. */
function RowStatus({ pubkey }: { pubkey: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const near = useNearViewport(ref, "200px", false);
  const { general, music } = useStatuses(near ? pubkey : null);
  return (
    <span ref={ref} className="block truncate text-[11px] leading-[15px] text-muted">
      {!general && music && <MusicMark />}
      {(general ?? music)?.text}
    </span>
  );
}

function CardStatus({ pubkey, on, onResize }: UserStatusViewProps) {
  const statuses = useStatuses(pubkey);
  const isMe = useAppSelector((s) => s.identity.pubkey === pubkey);
  const [editing, setEditing] = useState(false);
  useLayoutEffect(() => onResize?.(), [onResize, statuses]);

  const canEdit = isMe && on === "page";
  if (!canEdit && !statuses.general && !statuses.music) return null;
  return (
    <div className={on === "page" ? "mt-2 space-y-1 text-sm" : "mt-1.5 space-y-0.5 px-4 text-xs"}>
      {STATUS_TYPES.map((type) => {
        const status = statuses[type];
        return status && <StatusLine key={type} status={status} isMusic={type === "music"} />;
      })}
      {canEdit && (
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="flex items-center gap-1 text-xs text-muted hover:text-heading transition-colors"
        >
          <Smile size={12} />
          {statuses.general ? "Change status" : "Set status"}
        </button>
      )}
      {editing && <StatusModal onClose={() => setEditing(false)} />}
    </div>
  );
}

function StatusLine({ status: { text, link }, isMusic }: { status: Status; isMusic: boolean }) {
  return (
    <p className="flex min-w-0 items-center gap-1.5 text-soft">
      <span className="truncate" title={text}>
        {isMusic && <MusicMark />}
        <bdi>{text}</bdi>
      </span>
      {link && (
        <bdi dir="ltr" className="shrink-0">
          {link.path ? (
            <AppLink url={link.url} path={link.path}>
              {link.host}
            </AppLink>
          ) : (
            <a href={link.url} title={link.url} target="_blank" rel="noopener noreferrer" className="text-primary light:text-primary-soft hover:underline">
              {link.host}
            </a>
          )}
        </bdi>
      )}
    </p>
  );
}

function MusicMark() {
  return <Music2 role="img" aria-label="Listening to" className="mr-1 inline size-[1em]" />;
}
