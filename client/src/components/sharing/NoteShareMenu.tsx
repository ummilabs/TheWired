import { useMemo, useRef, useState } from "react";
import { Copy, Flag, Link2, Send, Users } from "lucide-react";
import * as nip19 from "nostr-tools/nip19";
import { lazyModal } from "@/components/ui/lazyView";
import {
  PopoverMenu,
  PopoverMenuItem,
  PopoverMenuItems,
  PopoverMenuSeparator,
} from "@/components/ui/PopoverMenu";
import { useReport } from "@/features/reports/ReportProvider";
import { useAppSelector } from "@/store/hooks";
import { copyToClipboard } from "@/lib/clipboard";
import { buildChatMessage } from "@/lib/nostr/eventBuilder";
import { signAndPublish } from "@/lib/nostr/publish";
import { relayManager } from "@/lib/nostr/relayManager";
import { seenOnRelay } from "@/lib/nostr/seenOn";
import { eventNostrRef, eventShareLink, hasWebPage } from "@/lib/share/webLinks";
import { LazySaveMenuItem } from "@/features/saved/LazySaveControls";
import type { NostrEvent } from "@/types/nostr";
import type { Space, SpaceChannel } from "@/types/space";

const RecipientPickerModal = lazyModal(
  () => import("./RecipientPickerModal").then((m) => ({ default: m.RecipientPickerModal })),
  "recipient-picker",
);
const SpacePickerModal = lazyModal(
  () => import("./SpacePickerModal").then((m) => ({ default: m.SpacePickerModal })),
  "space-picker",
);

interface NoteShareMenuProps {
  /** The note/event being shared. */
  event: NostrEvent;
  /** The Share button the menu anchors to. `null` = closed. */
  anchorEl: HTMLElement | null;
  onClose: () => void;
  /** Relay hints to bake into the nevent (e.g. a decentralized space's host relay). */
  relays?: string[];
}

/**
 * Share affordances for a note: copy a web link that opens anywhere
 * (`https://thewired.app/nevent1…`, or the `nostr:` ref for a note the share
 * page doesn't show), copy its `nostr:` id, forward it to a DM,
 * or post it into a space chat channel (where it renders as an embed card).
 * Signed in, the note can also be saved for later, and someone else's note
 * can be reported.
 * Reused across the spaces feed, profile notes, and inline embeds.
 */
export function NoteShareMenu({ event, anchorEl, onClose, relays }: NoteShareMenuProps) {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const report = useReport();
  const [dmOpen, setDmOpen] = useState(false);
  const [spaceOpen, setSpaceOpen] = useState(false);

  // Stable ref object PopoverMenu can read `.current` from across renders.
  const anchorRef = useRef<HTMLElement | null>(null);
  anchorRef.current = anchorEl;

  // Sent inside the app (DMs, space chat): the ref as before, so a
  // decentralized space's host relay stays a hint even when it isn't public.
  const nostrUri = useMemo(() => {
    const nevent = nip19.neventEncode({
      id: event.id,
      author: event.pubkey,
      relays: relays && relays.length ? relays : undefined,
    });
    return `nostr:${nevent}`;
  }, [event.id, event.pubkey, relays]);

  // Copied out of the app: hints anyone can dial — the relay the note was
  // seen on (or the space's host relay) when it is public wss, plus the
  // platform's. A `nostr:` ref also keeps the space's host relay as given.
  const seenOn = () => [seenOnRelay(event.id), ...(relays ?? [])];

  // What the share page doesn't show is copied as its `nostr:` ref, which is
  // then all "Copy note ID" would copy too: that item is left out.
  const webPage = hasWebPage(event);

  const handleCopyLink = () => {
    copyToClipboard(eventShareLink(event, seenOn(), relays));
    onClose();
  };

  const handleCopyId = () => {
    copyToClipboard(eventNostrRef(event, seenOn(), relays));
    onClose();
  };

  const handleShareToDM = async (recipientPubkey: string) => {
    // Loaded when it is needed: every note card brings this menu to startup.
    const { sendDM } = await import("@/features/dm/dmService");
    await sendDM(recipientPubkey, nostrUri);
  };

  const handleShareToSpace = async (space: Space, channel: SpaceChannel) => {
    if (!pubkey) return;
    relayManager.connect(space.hostRelay, "read+write");
    try {
      await relayManager.waitForConnection(space.hostRelay, 5000);
    } catch {
      // Publish anyway — the relay may already be connecting.
    }
    const unsigned = buildChatMessage(pubkey, space.id, nostrUri, undefined, channel.id);
    await signAndPublish(unsigned, [space.hostRelay]);
  };

  // The popover and the two pickers are mutually exclusive.
  const menuOpen = anchorEl != null && !dmOpen && !spaceOpen;

  return (
    <>
      <PopoverMenu open={menuOpen} onClose={onClose} anchorRef={anchorRef} position="below">
        <PopoverMenuItem icon={<Link2 size={14} />} label="Copy link" onClick={handleCopyLink} />
        {webPage && <PopoverMenuItem icon={<Copy size={14} />} label="Copy note ID" onClick={handleCopyId} />}
        <PopoverMenuItem
          icon={<Send size={14} />}
          label="Forward to DM"
          onClick={() => setDmOpen(true)}
        />
        <PopoverMenuItem
          icon={<Users size={14} />}
          label="Share to a space"
          onClick={() => setSpaceOpen(true)}
        />
        {pubkey && (
          <PopoverMenuItems>
            <LazySaveMenuItem event={event} open={menuOpen} />
          </PopoverMenuItems>
        )}
        {event.pubkey !== pubkey && (
          <>
            <PopoverMenuSeparator />
            <PopoverMenuItem
              icon={<Flag size={14} />}
              label="Report"
              onClick={() => {
                report(event);
                onClose();
              }}
              variant="danger"
            />
          </>
        )}
      </PopoverMenu>

      {dmOpen && (
        <RecipientPickerModal
          open={dmOpen}
          onClose={() => {
            setDmOpen(false);
            onClose();
          }}
          onSelect={handleShareToDM}
          title="Forward to"
        />
      )}

      {spaceOpen && (
        <SpacePickerModal
          open={spaceOpen}
          onClose={() => {
            setSpaceOpen(false);
            onClose();
          }}
          onSelect={handleShareToSpace}
          channelTypes={["chat"]}
        />
      )}
    </>
  );
}
