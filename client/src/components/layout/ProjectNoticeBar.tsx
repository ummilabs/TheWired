/**
 * Project notices: the banner (docs/PROJECT_NOTICES.md).
 *
 * Mounted twice, both through the lazy wrapper in `app/lazyRoutes.tsx`:
 *  - in the shell, as a strip under the top bar that is part of the layout;
 *  - at the app root (`floating`), pinned to the top of the window, for every
 *    screen that has no shell: login, the starting screen, the update screen.
 * The root one draws nothing while the shell's is mounted. Neither ever
 * replaces what is under it.
 *
 * A notice is one line of plain text from the project, rendered as text and
 * nothing else, with at most one action whose words are the app's own.
 */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from "react";
import { useNavigate } from "react-router-dom";
import { AlertOctagon, AlertTriangle, ExternalLink, Info, X, type LucideIcon } from "lucide-react";
import { classifyNoticeLink, type NoticeLink } from "@ishtarservices/core/notices";
import type { ProjectNotice, ProjectNoticeLinks, ProjectNoticeSeverity } from "@ishtarservices/shared-types/notices";
import { ItemBoundary } from "@/components/ui/ErrorBoundary";
import { APP_LINK_ATTR } from "@/hooks/useExternalLinkHandler";
import { cn } from "@/lib/utils";
import { noticeConfig } from "@/features/notices/noticeConfig";
import { noticeStore } from "@/features/notices/noticeStore";

/** How long the strip takes to open and close. Matches `duration-200` below. */
export const NOTICE_STRIP_MS = 200;

const isDesktopApp = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
/** The macOS window draws its buttons over the page: the top 30px are theirs (as in `TopBar`). */
const isDesktopMac = isDesktopApp && /Mac/.test(navigator.platform);

interface Look {
  /** Said and shown before the text, so severity never rests on colour alone. */
  label: string;
  Icon: LucideIcon;
  /** `alert` interrupts a screen reader, `status` waits its turn. */
  role: "status" | "alert";
  row: string;
  icon: string;
}

const LOOK: Record<ProjectNoticeSeverity, Look> = {
  info: {
    label: "Notice",
    Icon: Info,
    role: "status",
    row: "border-l-2 border-l-primary bg-primary/10",
    icon: "text-primary-soft",
  },
  warning: {
    label: "Warning",
    Icon: AlertTriangle,
    role: "status",
    row: "border-l-2 border-l-warning bg-warning/10",
    icon: "text-warning",
  },
  critical: {
    label: "Urgent",
    Icon: AlertOctagon,
    role: "alert",
    row: "border-l-4 border-l-destructive bg-destructive/15",
    icon: "text-destructive",
  },
};

/** The action's words. A notice picks one of these; it cannot supply its own. */
const ACTION_TEXT: Record<string, string> = {
  update: "Get the update",
  read: "Read more",
};

const ACTION_CLASS =
  "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function actionClass(severity: ProjectNoticeSeverity): string {
  return cn(
    ACTION_CLASS,
    severity === "critical"
      ? "bg-primary text-primary-fg hover:bg-primary-soft"
      : "border border-border bg-surface text-heading hover:bg-surface-hover",
  );
}

/** A link that leaves the app: the project's site or its releases page. */
function OutsideAction({ url, text, className }: { url: string; text: string; className: string }) {
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    // In a browser the anchor does it. In the desktop app the shell's link
    // handler has already sent the click to the system browser and this never
    // runs; it runs on the screens that have no shell (login, update).
    if (!isDesktopApp) return;
    event.preventDefault();
    void import("@tauri-apps/plugin-opener").then(({ openUrl }) => openUrl(url)).catch(() => {});
  };
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" onClick={onClick} className={className}>
      {text}
      <ExternalLink size={12} aria-hidden="true" />
      <span className="sr-only">, opens in your browser</span>
    </a>
  );
}

/** A link to one of the project's own spaces, opened inside the app. */
function SpaceAction({
  link,
  text,
  className,
}: {
  link: Extract<NoticeLink, { kind: "space" }>;
  text: string;
  className: string;
}) {
  const navigate = useNavigate();
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    // With a modifier key the person asked for the web page.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(link.channelId ? `/space/${link.spaceId}/channel/${link.channelId}` : `/space/${link.spaceId}`);
  };
  const marker = { [APP_LINK_ATTR]: "" };
  return (
    <a href={link.url} onClick={onClick} rel="noopener noreferrer" className={className} {...marker}>
      {text}
    </a>
  );
}

interface NoticeRowProps {
  notice: ProjectNotice;
  links: ProjectNoticeLinks;
  /** In the shell a space link opens in the app; elsewhere there is no app to open it in. */
  inShell: boolean;
  onDismiss: () => void;
}

function NoticeRow({ notice, links, inShell, onDismiss }: NoticeRowProps) {
  const textId = useId();
  const look = LOOK[notice.severity];
  // Checked again here, inside the row's boundary: a link is only ever
  // rendered from what the allowlist returns, never from the notice directly.
  const link = notice.action ? classifyNoticeLink(notice.action.url, links) : null;
  const actionText = ACTION_TEXT[notice.action?.label ?? "read"] ?? ACTION_TEXT.read;
  const critical = notice.severity === "critical";

  return (
    <div
      data-notice={notice.id}
      data-severity={notice.severity}
      className={cn("flex flex-wrap items-start gap-x-3 gap-y-1 px-4 py-2", look.row)}
    >
      <look.Icon size={16} aria-hidden="true" className={cn("mt-0.5 shrink-0", look.icon)} />
      <p id={textId} role={look.role} className="min-w-0 flex-[1_1_20rem] break-words text-sm leading-5 text-body">
        <span className="mr-2 font-semibold text-heading">
          {look.label}
          <span className="sr-only">:</span>
        </span>
        {notice.text}
      </p>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {link &&
          (link.kind === "space" && inShell ? (
            <SpaceAction link={link} text={actionText} className={actionClass(notice.severity)} />
          ) : (
            <OutsideAction url={link.url} text={actionText} className={actionClass(notice.severity)} />
          ))}
        {critical ? (
          <button
            type="button"
            data-notice-dismiss=""
            onClick={onDismiss}
            aria-describedby={textId}
            title="It comes back tomorrow, or when the app starts again"
            className="rounded-md px-2 py-1 text-xs text-soft transition-colors hover:bg-surface-hover hover:text-heading focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Hide for now
          </button>
        ) : (
          <button
            type="button"
            data-notice-dismiss=""
            onClick={onDismiss}
            aria-label="Dismiss"
            aria-describedby={textId}
            title="Dismiss"
            className="rounded-md p-1.5 text-muted transition-colors hover:bg-surface-hover hover:text-heading focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

export interface NoticeStripProps {
  notices: readonly ProjectNotice[];
  links: ProjectNoticeLinks;
  floating?: boolean;
  onDismiss: (id: string) => void;
}

/**
 * The rows. In the shell the strip opens and closes by growing from and to
 * nothing, so the panels below slide instead of jumping (and do neither for
 * people who asked for reduced motion).
 */
export function NoticeStrip({ notices, links, floating = false, onDismiss }: NoticeStripProps) {
  const root = useRef<HTMLElement>(null);
  /** The row whose dismiss control had the focus, for handing the focus on. */
  const refocus = useRef<number | null>(null);
  // While the shell's strip closes, the rows that were there stay until it has shut.
  const [kept, setKept] = useState(notices);
  const [open, setOpen] = useState(false);
  if (notices.length > 0 && kept !== notices) setKept(notices);
  const rows = floating ? notices : kept;

  useLayoutEffect(() => {
    if (floating || notices.length === 0 || open) return;
    // Read the closed height before opening, or there is nothing to animate from.
    void root.current?.offsetHeight;
    setOpen(true);
  }, [floating, notices, open]);

  useEffect(() => {
    if (notices.length > 0) return;
    setOpen(false);
    const timer = setTimeout(() => setKept(notices), NOTICE_STRIP_MS);
    return () => clearTimeout(timer);
  }, [notices]);

  useEffect(() => {
    const index = refocus.current;
    if (index === null) return;
    refocus.current = null;
    const controls = root.current?.querySelectorAll<HTMLElement>("[data-notice-dismiss]");
    if (controls && controls.length > 0) controls[Math.min(index, controls.length - 1)].focus();
  }, [rows]);

  if (rows.length === 0) return null;

  const list = (
    <div className="max-h-[40vh] divide-y divide-border overflow-y-auto overflow-x-hidden">
      {rows.map((notice, index) => (
        <ItemBoundary key={notice.id} id={notice.id} label="project-notice" noun="notice">
          <NoticeRow
            notice={notice}
            links={links}
            inShell={!floating}
            onDismiss={() => {
              refocus.current = index;
              onDismiss(notice.id);
            }}
          />
        </ItemBoundary>
      ))}
    </div>
  );

  if (floating) {
    // Above everything a screen without a shell can hold, the update screen
    // included (`UpdateOverlay`, z-[9999], fills the window and is opaque):
    // "the update will not install, get it here" has to be read there.
    return (
      <section
        ref={root}
        aria-label="Notices from The Wired"
        data-tauri-drag-region={isDesktopMac ? "" : undefined}
        className={cn(
          "fixed inset-x-0 top-0 z-[10000] border-b border-border bg-panel shadow-lg animate-fade-in motion-reduce:animate-none",
          isDesktopMac && "pt-[30px]",
        )}
      >
        {list}
      </section>
    );
  }

  return (
    <section
      ref={root}
      aria-label="Notices from The Wired"
      className={cn(
        "grid shrink-0 bg-panel transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
        open ? "grid-rows-[1fr] border-b border-border" : "grid-rows-[0fr]",
      )}
    >
      {/* The grid row grows; this clips the rows while it does. */}
      <div className="min-h-0 overflow-hidden">{list}</div>
    </section>
  );
}

/** The banner, connected to the app's notice store. */
export function ProjectNoticeBar({ floating = false }: { floating?: boolean }) {
  const store = noticeStore();
  const { notices, inShell } = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  // Before paint, so the root banner is gone in the frame the shell's arrives.
  useLayoutEffect(() => (floating ? undefined : store.enterShell()), [floating, store]);

  return (
    <NoticeStrip
      notices={floating && inShell ? NONE : notices}
      links={noticeConfig().links}
      floating={floating}
      onDismiss={store.dismiss}
    />
  );
}

const NONE: readonly ProjectNotice[] = [];
