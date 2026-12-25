import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import { Zap, X, Loader2, Check, RefreshCw } from "lucide-react";
import { Modal, ModalTitle } from "../../components/ui/Modal";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { Button } from "../../components/ui/Button";
import { Avatar } from "../../components/ui/Avatar";
import { useProfile } from "../profile/useProfile";
import { useAppSelector } from "../../store/hooks";
import { commentLimit, commentTooLong, resolveZapEndpoint } from "../../lib/lightning/lnurl";
import { useWallet } from "./useWallet";
import { resolveZapTarget } from "./zapTarget";
import {
  checkZap,
  startZap,
  watchZap,
  zapKey,
  zapPayment,
  zapWasNotPaid,
  type ZapPayment,
} from "./zapPayments";
import type { ZapTarget } from "./WalletProvider";

const PRESETS = [21, 100, 500, 1000, 5000];
const NOTE = "rounded-lg bg-field px-3 py-3 text-sm text-soft";
const FIELD =
  "w-full rounded-xl bg-field px-3 py-2 text-sm text-heading ring-1 ring-border focus:outline-none focus:ring-primary/30";

function ZapModalInner({
  target,
  onClose,
}: {
  target: ZapTarget;
  onClose: () => void;
}) {
  const account = useAppSelector((s) => s.identity.pubkey) ?? "";
  const { profile } = useProfile(target.recipientPubkey);
  const { wallets, walletList, connectedWallets, refreshBalance } = useWallet();
  const navigate = useNavigate();

  const key = zapKey(account, target);
  const payment = useSyncExternalStore(
    useCallback((onChange) => watchZap(key, onChange), [key]),
    () => zapPayment(key),
  );

  const askOfflineWallets = () =>
    Promise.all(
      walletList.filter((w) => w.status === "error").map((w) => refreshBalance(w.id)),
    );
  // On opening: what became of a payment that was left open may be known by now, and so
  // may a wallet be back.
  useEffect(() => {
    void checkZap(key);
    void askOfflineWallets();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const sent = payment?.phase === "sent";
  useEffect(() => {
    if (!sent) return;
    const timer = setTimeout(onClose, 1200);
    return () => clearTimeout(timer);
  }, [sent, onClose]);

  const { lud16, lnurl, canZap, display: lnDisplay } = resolveZapTarget(profile);
  const displayName =
    target.displayName ||
    profile?.display_name ||
    profile?.name ||
    `${target.recipientPubkey.slice(0, 8)}…`;

  return (
    <Modal open onClose={onClose}>
      <div className="w-full max-w-sm rounded-2xl border-gradient card-glass p-6">
        <div className="mb-4 flex items-center justify-between">
          <ModalTitle className="flex items-center gap-2 text-lg font-bold text-heading">
            <Zap size={18} className="text-yellow-400" />
            Send a Zap
          </ModalTitle>
          <button
            onClick={onClose}
            aria-label="Close"
            className="text-muted hover:text-heading transition-colors"
          >
            <X size={16} />
          </button>
        </div>

        <div className="mb-4 flex items-center gap-3">
          <Avatar src={profile?.picture} alt={displayName} size="md" />
          <div className="min-w-0">
            <div className="truncate text-sm font-medium text-heading">
              {displayName}
            </div>
            {lnDisplay && <div className="truncate text-xs text-muted">{lnDisplay}</div>}
          </div>
        </div>

        {/* A payment that is open comes before everything else: whatever is wrong with
            the address or the wallet by now, it must not look as if nothing was sent. */}
        {payment?.phase === "sending" || payment?.phase === "sent" ? (
          <ZapProgress payment={payment} />
        ) : payment?.phase === "unknown" ? (
          <UnconfirmedZap
            payment={payment}
            wallet={wallets[payment.walletId]?.label ?? "Your wallet"}
            onCheck={() => void checkZap(key)}
            onNotPaid={() => zapWasNotPaid(key)}
          />
        ) : !canZap ? (
          <p className={NOTE}>
            This user hasn't set a Lightning address, so they can't receive zaps
            yet.
          </p>
        ) : connectedWallets.length === 0 ? (
          <NoWallet
            last={payment}
            onRetry={askOfflineWallets}
            onSettings={() => {
              onClose();
              navigate("/settings?tab=wallet");
            }}
          />
        ) : (
          <ZapForm
            last={payment}
            lud16={lud16}
            lnurl={lnurl}
            onZap={(walletId, amountSats, comment) =>
              void startZap(
                key,
                { account, walletId, recipient: displayName, amountSats, comment },
                { recipientPubkey: target.recipientPubkey, event: target.event, lud16, lnurl },
              )
            }
          />
        )}
      </div>
    </Modal>
  );
}

/** Why the attempt before this one failed. */
function Failure({ last }: { last?: ZapPayment }) {
  if (last?.phase !== "failed" || !last.reason) return null;
  return (
    <div role="alert" className="mb-3 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-400">
      {last.reason}
    </div>
  );
}

/** There is no wallet to pay from, for now or at all. */
function NoWallet({
  last,
  onRetry,
  onSettings,
}: {
  last?: ZapPayment;
  onRetry: () => Promise<unknown>;
  onSettings: () => void;
}) {
  const { walletList } = useWallet();
  const [asking, setAsking] = useState(false);
  const connecting = walletList.some((w) => w.status === "connecting");
  return (
    <div className="space-y-3">
      <Failure last={last} />
      <p className={NOTE}>
        {walletList.length === 0
          ? "Connect a Lightning wallet to send zaps."
          : connecting
            ? "Connecting to your wallet…"
            : "Your wallet is offline."}
      </p>
      {walletList.length > 0 && !connecting && (
        <Button
          className="w-full"
          disabled={asking}
          onClick={() => {
            setAsking(true);
            void onRetry().finally(() => setAsking(false));
          }}
        >
          {asking ? "Asking your wallet…" : "Try again"}
        </Button>
      )}
      <Button
        className="w-full"
        variant={walletList.length > 0 ? "secondary" : "primary"}
        onClick={onSettings}
      >
        Open Wallet Settings
      </Button>
    </div>
  );
}

/** How long a comment the recipient's provider takes. Undefined until it has answered;
 *  one that does not answer is reported by the zap itself. */
function useCommentLimit(lud16?: string, lnurl?: string): number | undefined {
  const [limit, setLimit] = useState<number>();
  useEffect(() => {
    let left = false;
    setLimit(undefined);
    resolveZapEndpoint({ lud16, lnurl }).then(
      (endpoint) => {
        if (!left) setLimit(commentLimit(endpoint));
      },
      () => {},
    );
    return () => {
      left = true;
    };
  }, [lud16, lnurl]);
  return limit;
}

function ZapForm({
  last,
  lud16,
  lnurl,
  onZap,
}: {
  last?: ZapPayment;
  /** `resolveZapEndpoint` prefers lud16; lnurl is only set when there is none. */
  lud16?: string;
  lnurl?: string;
  onZap: (walletId: string, amountSats: number, comment?: string) => void;
}) {
  const { walletList, connectedWallets, defaultWalletId } = useWallet();
  const [amount, setAmount] = useState(last?.amountSats ?? 100);
  const [comment, setComment] = useState(last?.comment ?? "");
  const [chosenId, setChosenId] = useState(last?.walletId ?? null);

  // Wallets come and go while the dialog is open. The picker shows the one that pays.
  const online = (id: string | null) => connectedWallets.find((w) => w.id === id);
  const wallet = online(chosenId) ?? online(defaultWalletId) ?? connectedWallets[0];

  const text = comment.trim();
  const limit = useCommentLimit(lud16, lnurl);
  const tooLong = limit !== undefined && text.length > limit;

  return (
    <>
      {walletList.length >= 2 && (
        <div className="mb-3">
          <label htmlFor="zap-wallet" className="mb-1 block text-xs text-muted">
            Pay from
          </label>
          <select
            id="zap-wallet"
            value={wallet.id}
            onChange={(e) => setChosenId(e.target.value)}
            className={FIELD}
          >
            {walletList.map((w) => (
              <option key={w.id} value={w.id} disabled={w.status !== "connected"}>
                {w.label}
                {w.status !== "connected"
                  ? " · offline"
                  : w.balanceMsat != null
                    ? ` · ${Math.floor(w.balanceMsat / 1000).toLocaleString()} sats`
                    : ""}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="mb-3 grid grid-cols-5 gap-2">
        {PRESETS.map((p) => (
          <button
            key={p}
            onClick={() => setAmount(p)}
            className={`rounded-lg py-2 text-xs font-medium ring-1 transition-colors ${
              amount === p
                ? "bg-primary/20 text-primary ring-primary/40"
                : "bg-field text-soft ring-border hover:text-heading"
            }`}
          >
            {p.toLocaleString()}
          </button>
        ))}
      </div>

      <input
        type="number"
        min={1}
        value={amount}
        onChange={(e) =>
          setAmount(Math.max(0, Math.floor(Number(e.target.value) || 0)))
        }
        className={`mb-3 ${FIELD}`}
        aria-label="Amount in sats"
        placeholder="Amount in sats"
      />

      <input
        type="text"
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        disabled={limit === 0 && !comment}
        aria-label="Comment"
        placeholder={limit === 0 ? commentTooLong(0) : "Comment (optional)"}
        className={FIELD}
      />
      <p className={`mb-4 mt-1 min-h-4 text-right text-xs ${tooLong ? "text-red-400" : "text-muted"}`}>
        {limit !== undefined && text && (tooLong ? commentTooLong(limit) : `${text.length}/${limit}`)}
      </p>

      <Failure last={last} />
      <Button
        className="w-full gap-2"
        disabled={amount <= 0 || tooLong}
        onClick={() => onZap(wallet.id, amount, text || undefined)}
      >
        <Zap size={16} />
        {`Zap ${amount.toLocaleString()} sats`}
      </Button>
    </>
  );
}

function ZapProgress({ payment }: { payment: ZapPayment }) {
  const sent = payment.phase === "sent";
  return (
    <div role="status" className={`${NOTE} flex items-center gap-3`}>
      {sent ? (
        <Check size={18} className="shrink-0 text-primary" />
      ) : (
        <Loader2 size={18} className="shrink-0 animate-spin" />
      )}
      <div>
        <p className="text-heading">
          {sent ? "Sent!" : `Zapping ${payment.amountSats.toLocaleString()} sats…`}
        </p>
        {!sent && (
          <p className="text-xs text-muted">You can close this window. The zap goes on.</p>
        )}
      </div>
    </div>
  );
}

/** Whether a moment (ms) is over. Renders again when it comes. */
function useIsOver(moment: number): boolean {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, moment - Date.now()));
    return () => clearTimeout(timer);
  }, [moment]);
  return now >= moment;
}

/**
 * The wallet was told to pay and what came of it is not known. No button here sends
 * anything again: first it has to be known that the zap was not paid.
 */
function UnconfirmedZap({
  payment,
  wallet,
  onCheck,
  onNotPaid,
}: {
  payment: Extract<ZapPayment, { phase: "unknown" }>;
  wallet: string;
  onCheck: () => void;
  onNotPaid: () => void;
}) {
  const over = useIsOver(payment.openUntil);
  const { checking } = payment;
  return (
    <div className="space-y-3">
      <div role="status" className={NOTE}>
        <p>
          {wallet} has not confirmed this zap of {payment.amountSats.toLocaleString()} sats.
          It may still have gone through.
        </p>
        <p className="mt-1 text-xs text-muted">{payment.reason}</p>
      </div>
      <Button className="w-full gap-2" disabled={checking} onClick={onCheck}>
        <RefreshCw size={16} className={checking ? "animate-spin" : undefined} />
        {checking ? "Asking your wallet…" : "Check again"}
      </Button>
      {over && (
        <Button variant="secondary" className="w-full" disabled={checking} onClick={onNotPaid}>
          It was not paid
        </Button>
      )}
      <p className="text-xs text-muted">
        {over
          ? "Look in your wallet before you say so. If the zap did go through, sending it again pays twice."
          : "Don't send it again yet. Your wallet can still pay it for a minute or two."}
      </p>
    </div>
  );
}

export const ZapModal = withModalBoundary(ZapModalInner, "zap");
