import { useEffect, useState } from "react";
import { Sidebar } from "../components/layout/Sidebar";
import { CenterPanel } from "../components/layout/CenterPanel";
import { RightPanel } from "../components/layout/RightPanel";
import { TopBar } from "../components/layout/TopBar";
import { ThemeBackground } from "../components/layout/ThemeBackground";
import { ReportProvider } from "../features/reports/ReportProvider";
import { UserPopoverProvider } from "../features/profile/UserPopoverContext";
import { WalletProvider } from "../features/wallet/WalletProvider";
import { AIRoot } from "../features/ai/AIRoot";
import { IncomingCallBanner } from "../features/calling/IncomingCallBanner";
import { CallNotice } from "../features/calling/CallNotice";
import { useAppSelector } from "../store/hooks";
import { useExternalLinkHandler } from "../hooks/useExternalLinkHandler";
import { useCallShortcuts } from "../hooks/useCallShortcuts";
import { ScreenSharePill } from "../features/voice/ScreenSharePill";
import { ErrorBoundary } from "../components/ui/ErrorBoundary";
import { ActiveCallFallback, IncomingCallFallback } from "../features/calling/CallOverlayFallback";
import { useAudioPlayer } from "../features/music/useAudioPlayer";
import { useEmojiSets } from "../features/emoji/useEmojiSets";
import { lazyView } from "../components/ui/lazyView";
import { livekitPreload } from "../lib/webrtc/livekit";
import { useIdleRoutePreload } from "./routePreload";
import { ProjectNotices } from "./lazyRoutes";

// Overlays that most sessions never show. Both float over the shell, so there
// is no slot to hold while they load.
const FloatingPlaybackBar = lazyView(
  () =>
    import("../features/music/playbackBar/FloatingPlaybackBar").then((m) => ({
      default: m.FloatingPlaybackBar,
    })),
  null,
);
const CallController = lazyView(
  () => import("../features/calling/CallController").then((m) => ({ default: m.CallController })),
  null,
);
// The pop-ups. The stack shows every entry that has not popped up yet, so one
// raised while its chunk loads still appears.
const NotificationToastStack = lazyView(
  () => import("../features/notifications/NotificationToast").then((m) => ({ default: m.NotificationToastStack })),
  null,
);
// Dock / taskbar badge and click-through from OS notifications. Renders
// nothing; lazy so the OS layer is not part of the startup bundle.
const OsIntegration = lazyView(
  () => import("../features/notifications/OsIntegration").then((m) => ({ default: m.OsIntegration })),
  null,
);

/**
 * Drives the audio element for the current track. Mounted here, not inside
 * the playback bar, so starting a track never waits for the bar's chunk, and
 * the bar arriving later finds the track already loaded and leaves it alone.
 */
function AudioEngine() {
  useAudioPlayer();
  return null;
}

/** Keeps the custom emoji there are to pick up to date. */
function EmojiSets() {
  useEmojiSets(useAppSelector((s) => s.spaces.activeSpaceId));
  return null;
}

export function Layout() {
  useExternalLinkHandler();
  useCallShortcuts();
  const [sidebarExpanded, setSidebarExpanded] = useState(true);
  const hasTrack = useAppSelector((s) => !!s.music?.player.currentTrackId);
  const hasActiveCall = useAppSelector((s) => !!s.call.activeCall);
  const hasIncomingCall = useAppSelector((s) => !!s.call.incomingCall);
  const hasCallNotice = useAppSelector((s) => !!s.call.notice);

  useIdleRoutePreload();
  // A call is ringing or starting: fetch the call UI and the media SDK now,
  // so accepting does not wait for either.
  useEffect(() => {
    if (!hasIncomingCall && !hasActiveCall) return;
    void CallController.preload();
    void livekitPreload.preload();
  }, [hasIncomingCall, hasActiveCall]);

  return (
    <WalletProvider>
      <ReportProvider>
      <UserPopoverProvider>
      <AIRoot />
      <ThemeBackground />
      <EmojiSets />
      <div className="flex h-screen flex-col overflow-hidden bg-background">
        <TopBar
          sidebarExpanded={sidebarExpanded}
          onToggleSidebar={() => setSidebarExpanded((v) => !v)}
        />
        <ErrorBoundary variant="inline" scope="overlay" label="project-notices" fallback={null}>
          <ProjectNotices />
        </ErrorBoundary>
        <div className="flex flex-1 overflow-hidden">
          <Sidebar expanded={sidebarExpanded} />
          <CenterPanel />
          <RightPanel />
        </div>
        {/* Overlays sit outside the panels, so each gets its own boundary:
            a broken toast or player bar must not take the shell down. */}
        {hasTrack && (
          <ErrorBoundary variant="inline" scope="overlay" label="audio-engine" fallback={null}>
            <AudioEngine />
          </ErrorBoundary>
        )}
        {hasTrack && (
          <ErrorBoundary variant="inline" scope="overlay" label="playback-bar" noun="player">
            <FloatingPlaybackBar />
          </ErrorBoundary>
        )}
        {/* A call outlives its UI: the fallbacks keep End call / Decline. */}
        {hasActiveCall && (
          <ErrorBoundary
            variant="inline"
            scope="overlay"
            label="call"
            fallback={({ retry }) => <ActiveCallFallback onRetry={retry} />}
          >
            <CallController />
          </ErrorBoundary>
        )}
        {hasIncomingCall && (
          <ErrorBoundary
            variant="inline"
            scope="overlay"
            label="incoming-call"
            fallback={({ retry }) => <IncomingCallFallback onRetry={retry} />}
          >
            <IncomingCallBanner />
          </ErrorBoundary>
        )}
        {hasCallNotice && !hasIncomingCall && (
          <ErrorBoundary variant="inline" scope="overlay" label="call-notice" fallback={null}>
            <CallNotice />
          </ErrorBoundary>
        )}
        <ErrorBoundary variant="inline" scope="overlay" label="screen-share" fallback={null}>
          <ScreenSharePill />
        </ErrorBoundary>
        <ErrorBoundary variant="inline" scope="overlay" label="toasts" fallback={null}>
          <NotificationToastStack />
        </ErrorBoundary>
        <ErrorBoundary variant="inline" scope="overlay" label="os-integration" fallback={null}>
          <OsIntegration />
        </ErrorBoundary>
      </div>
      </UserPopoverProvider>
      </ReportProvider>
    </WalletProvider>
  );
}
