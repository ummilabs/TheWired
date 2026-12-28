import { useState } from "react";
import { Ban, Copy, Eye, EyeOff, Flag, VolumeX } from "lucide-react";
import { npubEncode } from "nostr-tools/nip19";
import { persistCurrentFeedPrefs } from "@/features/friends/feedPrefsPersistence";
import { copyToClipboard } from "@/lib/clipboard";
import { selectMuteRules } from "@/lib/content/muted";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import { hideAccount, unhideAccount } from "@/store/slices/feedPrefsSlice";
import { blockAccount, setMuted } from "../mutes/setMuted";
import { useReport } from "../reports/ReportProvider";

const ITEM = "flex w-full items-center gap-2.5 px-3 py-2 text-xs transition-colors";
/** An entry of an account's "…" menu. */
export const MENU_ITEM = `${ITEM} text-heading hover:bg-surface-hover`;
const RED_ITEM = `${ITEM} text-red-400 hover:bg-red-500/10`;

interface AccountMenuItemsProps {
  pubkey: string;
  /** Close the menu. */
  onClose: () => void;
  /** Close what the menu is part of too: the person is done with the account. */
  onLeave?: () => void;
}

/** What the "…" menu of somebody's account offers wherever it opens. */
export function AccountMenuItems({ pubkey, onClose, onLeave = onClose }: AccountMenuItemsProps) {
  const dispatch = useAppDispatch();
  const report = useReport();
  const isMuted = useAppSelector((s) => selectMuteRules(s).accounts.has(pubkey));
  const isHidden = useAppSelector((s) => s.feedPrefs.hiddenPubkeys.includes(pubkey));
  const [copied, setCopied] = useState(false);

  return (
    <>
      <button
        onClick={() => void copyToClipboard(npubEncode(pubkey)).then(setCopied)}
        className={MENU_ITEM}
      >
        <Copy size={13} />
        {copied ? "Copied!" : "Copy Public Key"}
      </button>

      <div className="border-t border-border" />

      <button
        onClick={() => {
          void setMuted("pubkey", pubkey, !isMuted);
          onClose();
        }}
        className={MENU_ITEM}
      >
        <VolumeX size={13} />
        {isMuted ? "Unmute" : "Mute"}
      </button>
      <button
        onClick={() => {
          dispatch(isHidden ? unhideAccount(pubkey) : hideAccount(pubkey));
          persistCurrentFeedPrefs();
          onClose();
        }}
        title="Hidden only from your Feed on this device — nothing is published"
        className={MENU_ITEM}
      >
        {isHidden ? <Eye size={13} /> : <EyeOff size={13} />}
        {isHidden ? "Show in feed" : "Hide from feed"}
      </button>
      <button
        onClick={() => {
          void (isMuted ? setMuted("pubkey", pubkey, false) : blockAccount(pubkey));
          onLeave();
        }}
        className={isMuted ? MENU_ITEM : RED_ITEM}
      >
        <Ban size={13} />
        {isMuted ? "Unblock" : "Block"}
      </button>
      <button
        onClick={() => {
          report({ pubkey });
          onLeave();
        }}
        className={RED_ITEM}
      >
        <Flag size={13} />
        Report User
      </button>
    </>
  );
}
