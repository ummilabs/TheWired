import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useStore } from "react-redux";
import { Plus, Trash2, Wifi, WifiOff } from "lucide-react";
import { Button } from "../../components/ui/Button";
import { Spinner } from "../../components/ui/Spinner";
import { RelayStatusBadge } from "../relay/RelayStatusBadge";
import { useAppSelector } from "../../store/hooks";
import { ownRelaysKnown } from "../../lib/nostr/ownListRelays";
import { applyRelayEdits, publishRelayList, relaysInUse, setRelayDisabled } from "../../lib/nostr/relayListEdit";
import { relayManager } from "../../lib/nostr/relayManager";
import { isStruckOut } from "../../lib/nostr/reconnect";
import { normalizeRelayUrl } from "../../lib/nostr/relayUrl";
import { APP_RELAY, BOOTSTRAP_RELAYS, INDEXER_RELAYS } from "../../lib/nostr/constants";
import { tellNotSaved } from "../../lib/nostr/tellNotSaved";
import type { RootState } from "../../store";
import { EVENT_KINDS } from "../../types/nostr";
import type { RelayMode, RelayListEntry } from "../../types/relay";

const APP_RELAY_KEY = normalizeRelayUrl(APP_RELAY) ?? APP_RELAY;
const INDEXER_KEYS = new Set(INDEXER_RELAYS.map((u) => normalizeRelayUrl(u) ?? u));
/** Where the person's relay list is looked up. One that never answers can hold
 *  up every change to their lists, so it can be turned off, whether or not it
 *  is in the relay list. */
const LOOKUP_KEYS = new Set([...INDEXER_KEYS, ...BOOTSTRAP_RELAYS.map((u) => normalizeRelayUrl(u) ?? u)]);

const nameOf = (url: string) => url.replace(/^wss?:\/\//, "");

function rowKey(r: RelayListEntry): string {
  return normalizeRelayUrl(r.url) ?? r.url;
}

/** Order-insensitive identity of a relay list (normalized url|mode pairs). */
function listKey(entries: RelayListEntry[]): string {
  return entries
    .map((r) => `${rowKey(r)}|${r.mode}`)
    .sort()
    .join(",");
}

/** The relay manager doesn't report what `RelayProblem` shows: look again this often. */
const PROBLEM_REFRESH_MS = 2_000;

/** Why a relay gives less than it should, and what the person can do about it:
 *  the app itself only keeps trying, or keeps quiet. A line of its own at the
 *  end of the relay's row. */
function RelayProblem({ url, advice, online }: { url: string; advice?: string; online: boolean }) {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const timer = setInterval(refresh, PROBLEM_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  if (relayManager.isSignInRefused(url)) {
    return (
      <div className="flex w-full items-center gap-2 text-xs text-amber-400">
        <p className="flex-1">
          You declined to sign in to this relay, or didn't answer. It may keep
          private messages and spaces back until you do.
        </p>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            relayManager.signIn(url);
            refresh();
          }}
        >
          Sign in
        </Button>
      </div>
    );
  }
  // With nothing else connected it is the network, not this relay.
  const strikes = relayManager.getAllConnections().get(url)?.getStrikes() ?? 0;
  if (!online || !isStruckOut(strikes)) return null;
  return (
    <p className="w-full text-xs text-amber-400">
      Not answering. The app keeps trying about once a minute.
      {advice && ` ${advice}`}
    </p>
  );
}

/** The switch in front of a relay. */
function RelaySwitch({ isOff, inList = false, onToggle }: { isOff: boolean; inList?: boolean; onToggle: () => void }) {
  return (
    <button
      role="switch"
      aria-checked={!isOff}
      onClick={onToggle}
      title={
        isOff
          ? "Enable relay on this device"
          : `Disable relay on this device${inList ? " (stays in your published list)" : ""}`
      }
      className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
        isOff ? "bg-faint" : "bg-primary"
      }`}
    >
      <span
        className={`inline-block h-3 w-3 rounded-full bg-white transition-transform ${
          isOff ? "translate-x-0.5" : "translate-x-3.5"
        }`}
      />
    </button>
  );
}

/** Is the relay list in the app the newest one there is? A list that is saved
 *  before that is certain could replace a newer one. Asked again whenever the
 *  tab is shown, and when a relay is turned off or on. */
function useIsNewestKnown(pubkey: string | null) {
  const disabledRelays = useAppSelector((s) => s.relays.disabledRelays);
  const [attempt, tryAgain] = useReducer((n: number) => n + 1, 0);
  const [isKnown, setIsKnown] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (!pubkey) return;
    let isOver = false;
    const settle = (reason: string | null) => {
      if (isOver) return;
      setIsKnown(reason === null);
      setProblem(reason);
    };
    setProblem(null);
    ownRelaysKnown({ pubkey, kind: EVENT_KINDS.RELAY_LIST }).then(
      () => settle(null),
      (err: Error) => settle(err.message),
    );
    return () => {
      isOver = true;
    };
  }, [pubkey, disabledRelays, attempt]);
  return { isKnown, problem, tryAgain };
}

/** Nothing for the first moment: most of the time it is known already. */
const SEARCH_NOTE_DELAY_MS = 300;

function Searching() {
  const [isSlow, setIsSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setIsSlow(true), SEARCH_NOTE_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  return isSlow ? <p className="mb-3 text-xs text-muted">Syncing relay list from relays…</p> : null;
}

/** What there is to know about the list before it is saved. */
function RelayListNote({
  isKnown,
  problem,
  onTryAgain,
  isPublished,
  isKept,
  notAsked,
}: {
  isKnown: boolean;
  problem: string | null;
  onTryAgain: () => void;
  /** A relay has it. */
  isPublished: boolean;
  /** This computer has it. */
  isKept: boolean;
  /** Relays that could have a newer one, and are turned off. */
  notAsked: string[];
}) {
  if (problem) {
    return (
      <div role="status" className="mb-3 flex flex-wrap items-center gap-2 text-xs text-amber-400">
        <p className="flex-1">{problem} A list saved before that could replace the one you use.</p>
        <Button size="sm" variant="secondary" onClick={onTryAgain}>
          Try again
        </Button>
      </div>
    );
  }
  if (!isKnown) return <Searching />;
  return (
    <div className="mb-3 space-y-1 text-xs text-amber-400 empty:hidden">
      {!isPublished && (
        <p>
          {isKept
            ? "No relay has this list, only this computer. Save to publish it."
            : "No relay list published yet — these are the default relays. Save to publish them as your relay list."}
        </p>
      )}
      {notAsked.length > 0 && (
        <p>
          {notAsked.join(", ")} {notAsked.length > 1 ? "are turned off and were" : "is turned off and was"} not asked. A
          newer list there would be replaced.
        </p>
      )}
    </div>
  );
}

export function RelaySettingsTab() {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const savedRelayList = useAppSelector((s) => s.identity.relayList);
  const isPublished = useAppSelector((s) => s.identity.relayListCreatedAt !== 0);
  const answeredBy = useAppSelector((s) => s.identity.relayListAnsweredBy);
  const { isKnown, problem, tryAgain } = useIsNewestKnown(pubkey);
  const store = useStore<RootState>();
  const connections = useAppSelector((s) => s.relays.connections);
  const disabledRelays = useAppSelector((s) => s.relays.disabledRelays);

  // NEVER from the live connections: those include transient relays (indexers,
  // space hosts, the embedded relay) that must not end up in a published list.
  const [rows, setRows] = useState<RelayListEntry[]>(() => relaysInUse(savedRelayList));
  const [newUrl, setNewUrl] = useState("");
  const [newMode, setNewMode] = useState<RelayMode>("read+write");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const isShown = useRef(true);
  useEffect(() => {
    isShown.current = true;
    return () => {
      isShown.current = false;
    };
  }, []);

  /** The list that `rows` were made from. */
  const seedRef = useRef(rows);
  // The saved list has changed (fresh kind:10002 from the network, another
  // device, or our own save): unsaved edits are made again on the new one.
  useEffect(() => {
    const seen = seedRef.current;
    const newest = relaysInUse(savedRelayList);
    if (listKey(newest) === listKey(seen)) return;
    seedRef.current = newest;
    setRows((wanted) => applyRelayEdits(newest, seen, wanted));
  }, [savedRelayList]);

  const disabledSet = useMemo(() => new Set(disabledRelays), [disabledRelays]);
  const isEdited = listKey(rows) !== listKey(relaysInUse(savedRelayList));
  const notAsked = [...LOOKUP_KEYS].filter((k) => disabledSet.has(k) && !answeredBy.includes(k)).map(nameOf);
  const allDisabled = rows.length > 0 && rows.every((r) => disabledSet.has(rowKey(r)));

  const addRelay = () => {
    const raw = newUrl.trim();
    if (!raw) return;
    if (!raw.startsWith("wss://")) {
      setError("Relay URL must start with wss://");
      return;
    }
    const url = normalizeRelayUrl(raw);
    if (!url) {
      setError("Invalid relay URL");
      return;
    }
    if (rows.some((r) => rowKey(r) === url)) {
      setError("Relay already in list");
      return;
    }
    setRows((prev) => [...prev, { url, mode: newMode }]);
    setNewUrl("");
    setError(null);
    setSuccess(false);
  };

  const removeRow = (url: string) => {
    setRows((prev) => prev.filter((r) => r.url !== url));
    setSuccess(false);
  };

  const toggleDisabled = (url: string) => {
    const k = normalizeRelayUrl(url) ?? url;
    // Turning a relay back on also takes back a declined sign-in.
    if (disabledSet.has(k)) relayManager.signIn(k);
    setRelayDisabled(k, !disabledSet.has(k)).catch((err) => {
      console.warn("[relays] failed to persist disabled state", err);
    });
  };

  const changeMode = (url: string, mode: RelayMode) => {
    setRows((prev) => prev.map((r) => (r.url === url ? { ...r, mode } : r)));
    setSuccess(false);
  };

  const handleReset = () => {
    setRows(relaysInUse(savedRelayList));
    setError(null);
    setSuccess(false);
  };

  const handleSave = async () => {
    if (rows.length === 0) {
      setError("Must have at least one relay");
      return;
    }
    setSaving(true);
    setError(null);
    setSuccess(false);
    try {
      await publishRelayList(seedRef.current, rows);
      setSuccess(true);
    } catch (e) {
      if (isShown.current) setError(e instanceof Error ? e.message : "Failed to publish relay list");
      // Saving can take minutes. Whoever has left the tab still thinks that it
      // was done; another account has its own list.
      else if (store.getState().identity.pubkey === pubkey) tellNotSaved("Your relay list was not changed", e);
    } finally {
      setSaving(false);
    }
  };

  const connectedCount = Object.values(connections).filter(
    (c) => c.status === "connected",
  ).length;
  const totalCount = Object.keys(connections).length;

  // Live connections outside the user's list: transient feature dials (space
  // hosts, DM relays, search), indexers, the app relay, the embedded relay.
  // And what is turned off, to be turned on again.
  const rowKeys = new Set(rows.map(rowKey));
  const otherRelays = [
    ...new Set([...Object.keys(connections).map((url) => normalizeRelayUrl(url) ?? url), ...disabledRelays]),
  ].filter((k) => !rowKeys.has(k));

  return (
    <div className="mx-auto w-full max-w-lg space-y-4">
      {/* Connection status banner */}
      <div className="card-glass flex items-center gap-2 rounded-xl px-4 py-3">
        {connectedCount > 0 ? (
          <Wifi size={16} className="text-green-500" />
        ) : (
          <WifiOff size={16} className="text-red-500" />
        )}
        <span className="text-sm text-heading">
          {connectedCount} of {totalCount} relay{totalCount !== 1 ? "s" : ""} connected
        </span>
      </div>

      <div className="card-glass rounded-xl p-4">
        <h3 className="mb-1 text-sm font-semibold text-heading">
          Relay List
        </h3>
        <p className="mb-3 text-xs text-muted">
          Your published relay list (NIP-65). The toggle disables a relay on
          this device only — it stays in your published list.
        </p>
        {pubkey && (
          <RelayListNote
            isKnown={isKnown}
            problem={problem}
            onTryAgain={tryAgain}
            isPublished={isPublished}
            isKept={savedRelayList.length > 0}
            notAsked={notAsked}
          />
        )}

        {rows.length === 0 ? (
          <p className="text-sm text-muted">No relays configured</p>
        ) : (
          // An edit made while the list is saved would not be in it.
          <fieldset disabled={saving} className="min-w-0 space-y-2">
            {rows.map((relay) => {
              const k = rowKey(relay);
              const isDisabled = disabledSet.has(k);
              const isAppRelay = k === APP_RELAY_KEY;
              return (
                <div
                  key={relay.url}
                  className={`flex flex-wrap items-center gap-2 rounded-xl border border-border bg-field px-3 py-2 transition-opacity ${isDisabled ? "opacity-50" : ""}`}
                >
                  <RelaySwitch isOff={isDisabled} inList onToggle={() => toggleDisabled(relay.url)} />
                  <RelayStatusBadge
                    status={
                      isDisabled
                        ? "disconnected"
                        : (connections[k]?.status ?? "disconnected")
                    }
                  />
                  <span className="flex-1 truncate text-sm text-heading">
                    {nameOf(relay.url)}
                  </span>
                  {isAppRelay && (
                    <span
                      className="rounded-full border border-border px-1.5 py-0.5 text-[10px] text-muted"
                      title="The Wired's relay — app features (spaces, DMs) may still connect to it on demand even when disabled or removed here"
                    >
                      App relay
                    </span>
                  )}
                  <select
                    value={relay.mode}
                    onChange={(e) =>
                      changeMode(relay.url, e.target.value as RelayMode)
                    }
                    className="rounded-xl border border-border bg-field px-1.5 py-0.5 text-xs text-soft focus:border-primary focus:outline-none"
                  >
                    <option value="read+write">read+write</option>
                    <option value="read">read</option>
                    <option value="write">write</option>
                  </select>
                  <button
                    onClick={() => removeRow(relay.url)}
                    className="text-muted transition-colors hover:text-red-400"
                    title="Remove relay from your published list"
                  >
                    <Trash2 size={14} />
                  </button>
                  {!isDisabled && (
                    <RelayProblem
                      url={k}
                      advice="Turn it off or remove it if it is gone for good."
                      online={connectedCount > 0}
                    />
                  )}
                </div>
              );
            })}
          </fieldset>
        )}
        {allDisabled && (
          <p className="mt-2 text-xs text-amber-400">
            All relays are disabled on this device — you'll have no general
            relay connections.
          </p>
        )}
      </div>

      <div className="card-glass rounded-xl p-4">
        <h3 className="mb-3 text-sm font-semibold text-heading">
          Add Relay
        </h3>
        <fieldset disabled={saving} className="flex min-w-0 gap-2">
          <input
            type="text"
            value={newUrl}
            onChange={(e) => {
              setNewUrl(e.target.value);
              setError(null);
            }}
            placeholder="wss://relay.example.com"
            className="flex-1 rounded-xl border border-border bg-field px-3 py-2 text-sm text-heading placeholder:text-faint focus:border-primary focus:outline-none transition-colors"
            onKeyDown={(e) => {
              if (e.key === "Enter") addRelay();
            }}
          />
          <select
            value={newMode}
            onChange={(e) => setNewMode(e.target.value as RelayMode)}
            className="rounded-xl border border-border bg-field px-2 py-2 text-xs text-soft focus:border-primary focus:outline-none"
          >
            <option value="read+write">read+write</option>
            <option value="read">read</option>
            <option value="write">write</option>
          </select>
          <Button size="sm" onClick={addRelay}>
            <Plus size={14} />
          </Button>
        </fieldset>
      </div>

      {otherRelays.length > 0 && (
        <div className="card-glass rounded-xl p-4">
          <h3 className="mb-1 text-sm font-semibold text-heading">
            Other Relays
          </h3>
          <p className="mb-3 text-xs text-muted">
            Relays the app uses that aren't in your relay list — profile
            indexers, space hosts, DM relays, and similar. With the toggle off,
            changes to your lists don't wait for a relay and aren't sent to it.
            The app may still look up profiles there.
          </p>
          <div className="space-y-2">
            {otherRelays.map((k) => {
              const isDisabled = disabledSet.has(k);
              const isLookup = LOOKUP_KEYS.has(k);
              const label = k === APP_RELAY_KEY
                ? "App relay"
                : INDEXER_KEYS.has(k)
                  ? "Indexer"
                  : isLookup
                    ? "Default"
                    : "Transient";
              return (
                <div
                  key={k}
                  className={`flex flex-wrap items-center gap-2 rounded-xl border border-border bg-field px-3 py-2 transition-opacity ${isDisabled ? "opacity-50" : ""}`}
                >
                  {(isDisabled || isLookup) && (
                    <RelaySwitch isOff={isDisabled} onToggle={() => toggleDisabled(k)} />
                  )}
                  <RelayStatusBadge status={connections[k]?.status ?? "disconnected"} />
                  <span className="flex-1 truncate text-sm text-soft">
                    {nameOf(k)}
                  </span>
                  <span className="rounded-full border border-border px-1.5 py-0.5 text-[10px] text-muted">
                    {label}
                  </span>
                  {!isDisabled && (
                    <RelayProblem
                      url={k}
                      advice={isLookup ? "Turn it off if it is gone for good." : undefined}
                      online={connectedCount > 0}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {error && <p className="text-xs text-red-400">{error}</p>}
      {success && (
        <p className="text-xs text-green-400">Relay list published!</p>
      )}

      <div className="flex justify-end gap-2">
        {isEdited && (
          <Button variant="secondary" onClick={handleReset} disabled={saving}>
            Reset
          </Button>
        )}
        <Button onClick={handleSave} disabled={saving || !isKnown || (isPublished && !isEdited)}>
          {saving ? <Spinner size="sm" /> : "Save & Publish"}
        </Button>
      </div>
    </div>
  );
}
