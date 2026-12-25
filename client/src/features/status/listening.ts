import { store, type RootState } from "@/store";
import { addNotification } from "@/store/slices/notificationSlice";
import { isHexPubkey } from "@/features/music/useResolvedArtist";
import { buildMusicLink } from "@/features/music/musicLinks";
import { parseTrackEvent } from "@/features/music/trackParser";
import { fetchPage } from "@/features/notifications/activity/relayFetch";
import { isEncryptedSpaceId } from "@/features/spaces/e2ee/spaceIdFormat";
import { getUserState, saveUserState } from "@/lib/db/userStateStore";
import { needsBunkerApproval } from "@/lib/nostr/bunkerApproval";
import { APP_RELAY } from "@/lib/nostr/constants";
import { getSigner, startListener } from "@/lib/nostr/loginFlow";
import { signWithAccount } from "@/lib/nostr/publish";
import { relayManager } from "@/lib/nostr/relayManager";
import { isNewerEvent } from "@/lib/nostr/replaceable";
import { approvalSigningQueue, signingQueue } from "@/lib/nostr/signingQueue";
import { verifyBridge } from "@/lib/nostr/verifyWorkerBridge";
import { EVENT_KINDS, type NostrEvent, type UnsignedEvent } from "@/types/nostr";
import { buildStatus, statusText } from "./status";
import { noteStatus } from "./statusStore";

/**
 * "Listening to": while the player plays, a status of the type `music` says
 * what (NIP-38). Off until the person turns it on in Settings.
 *
 * - Only what everybody can see anyway is named (`publicTrack`), and nothing
 *   that was started in an encrypted space.
 * - The event that takes a status back is signed before the status itself. It
 *   can then go out at any moment: also at a logout, when nothing waits for
 *   the signer any more.
 * - The signer is never to ask the person about a track. See `signAlone`.
 *
 * The player knows nothing of this: it is one listener on the store.
 */

/** Read by the login as well, which must not load this file to look. */
export const LISTENING_KEY = "listening_status";

/** A track counts as listened to after this long. */
const PLAYED_MS = 20_000;
/** A jump, or a player that waits for data, shows as the end moving by this much. */
const JUMP_MS = 5_000;
/** Nothing is said this shortly before the end, */
const LAST_WORDS_MS = 10_000;
/** and nothing is taken back that is about to go away by itself. */
const ENDING_MS = 3_000;
/** A signer that needs longer is asking the person, or cannot be reached. */
const ALONE_MS = 3_000;
/** How many times in a row that may be, before this turns itself off. */
const MAX_NOT_SIGNED = 2;

/** Right for both. Short: a notice shows two lines. */
const NOT_SIGNED = "Your signer did not sign right away. If it asks you each time, allow kind 30315 there, then turn this on again.";

const seconds = () => Math.floor(Date.now() / 1000);

/** Sign without a word to the person. Null when their signer does ask them,
 *  does not answer, or signs for somebody else (an extension that is on another
 *  account by now). */
async function signAlone(unsigned: UnsignedEvent): Promise<NostrEvent | null> {
  const signer = getSigner();
  if (!signer) return null;
  const lane = needsBunkerApproval(unsigned.kind) ? approvalSigningQueue : signingQueue;
  const signed = await lane.enqueue(() => signer.signEvent(unsigned), ALONE_MS).catch(() => null);
  return signed?.pubkey === unsigned.pubkey ? signed : null;
}

/**
 * What a status may say about a track, or null when not everybody can see it
 * (docs/MUSIC_VISIBILITY.md). The app relay is asked for its version each time:
 * it has none of a local file or a draft, and it knows if the track has been
 * made private since. No answer is a no.
 */
async function publicTrack(address: string): Promise<{ text: string; tags: string[][] } | null> {
  const [kind, author, ...d] = address.split(":");
  if (Number(kind) !== EVENT_KINDS.MUSIC_TRACK) return null;
  const filter = { kinds: [EVENT_KINDS.MUSIC_TRACK], authors: [author], "#d": [d.join(":")], limit: 1 };
  const { events } = await fetchPage(filter, [APP_RELAY], 4_000, () => {}, "lookup");
  const [event] = events.sort((a, b) => (isNewerEvent(a, b) ? -1 : 1));
  if (!event || !(await verifyBridge.verify(event).catch(() => false))) return null;
  const track = parseTrackEvent(event);
  const hidden = event.tags.some(([name, value]) => value && ["h", "visibility", "moved"].includes(name));
  if (hidden || !track.inCatalog || track.addressableId !== address) return null;
  return {
    text: statusText(isHexPubkey(track.artist) ? track.title : `${track.title} - ${track.artist}`),
    tags: [["r", buildMusicLink(address, event.id)], ["a", address]],
  };
}

function inEncryptedSpace({ ui, spaces, voice }: RootState): boolean {
  return (
    (ui.sidebarMode === "spaces" && isEncryptedSpaceId(spaces.activeSpaceId)) ||
    isEncryptedSpaceId(voice.connectedRoom?.spaceId)
  );
}

interface Play {
  trackId: string;
  endsAt: number;
  timer?: ReturnType<typeof setTimeout>;
  /** Takes the status back, once there is one. */
  takeBack?: () => void;
}

/** Say what `pubkey` listens to from now on. Returns how to stop. */
export function startListening(pubkey: string): () => void {
  let player: RootState["music"]["player"] | undefined;
  let play: Play | undefined;
  let timesNotSigned = 0;
  let isStopped = false;
  // A queue that was started before this: from where is not known.
  let queue = store.getState().music.player.originalQueue;
  let hushed = store.getState().spaces.list.some((s) => isEncryptedSpaceId(s.id));

  const end = () => {
    if (!play) return;
    clearTimeout(play.timer);
    play.takeBack?.();
    play = undefined;
  };

  /** Keep up with the player: the same play goes on, or it is over. */
  const follow = () => {
    const state = store.getState();
    player = state.music.player;
    if (player.originalQueue !== queue) {
      // Adding to a queue, or taking from it, does not change where it is from.
      hushed = inEncryptedSpace(state) || (hushed && player.originalQueue.some((id) => queue.includes(id)));
      queue = player.originalQueue;
    }
    const { currentTrackId: trackId, isPlaying, duration, position } = player;
    const endsAt = Date.now() + (duration - position) * 1000;
    const plays = isPlaying && trackId !== null && duration > 0 && Number.isFinite(duration);
    if (plays && play?.trackId === trackId && Math.abs(endsAt - play.endsAt) < JUMP_MS) {
      play.endsAt = endsAt;
      return;
    }
    end();
    if (!plays || hushed) return;
    const started: Play = { trackId, endsAt };
    started.timer = setTimeout(() => {
      follow();
      if (play === started) void say(started);
    }, PLAYED_MS);
    play = started;
  };

  /** Counts also when the track is over by now: the question was asked. */
  const notSigned = () => {
    // Too late: the setting may be that of another account by now.
    if (isStopped) return;
    timesNotSigned += 1;
    if (timesNotSigned < MAX_NOT_SIGNED) return;
    void setListening(false);
    store.dispatch(
      addNotification({
        id: `listening-off-${Date.now()}`,
        type: "chat",
        title: "Your listening status is off now",
        body: NOT_SIGNED,
        timestamp: Date.now(),
      }),
    );
  };

  const say = async (started: Play) => {
    // Another window of the app may have turned it off since.
    const isOn = await getUserState(LISTENING_KEY).catch(() => false);
    if (!isOn || play !== started) return;
    const track = await publicTrack(started.trackId);
    if (!track || play !== started || started.endsAt - Date.now() < LAST_WORDS_MS) return;
    const createdAt = seconds();
    const until = Math.ceil(started.endsAt / 1000);
    const expiration = ["expiration", String(until)];

    const taken = await signAlone(buildStatus(pubkey, "music", { text: "", createdAt: createdAt + 1, tags: [expiration] }));
    if (!taken) return notSigned();
    if (play !== started) return;
    const said = await signAlone(buildStatus(pubkey, "music", { text: track.text, createdAt, tags: [...track.tags, expiration] }));
    if (!said) return notSigned();
    if (play !== started) return;
    timesNotSigned = 0;

    const relays = relayManager.getWriteRelays().map((r) => r.url);
    const publish = (event: NostrEvent) => {
      relayManager.publish(event, relays);
      noteStatus(event);
    };
    started.takeBack = () => {
      if (until * 1000 - Date.now() > ENDING_MS) publish(taken);
    };
    publish(said);
  };

  const unsubscribe = store.subscribe(() => {
    if (store.getState().music.player !== player) follow();
  });
  window.addEventListener("pagehide", end);
  follow();
  return () => {
    isStopped = true;
    unsubscribe();
    window.removeEventListener("pagehide", end);
    end();
  };
}

/**
 * Turn it on or off for the signed-in person. Resolves with the reason, in
 * words for them, if it stays off.
 *
 * Turning it on asks their signer for two signatures that go nowhere. The
 * first may be a question, asked while they are looking and not in the middle
 * of a song; with the second the signer shows that it does not ask each time.
 */
export async function setListening(on: boolean): Promise<string | null> {
  const { pubkey } = store.getState().identity;
  if (!pubkey) return null;
  const isStillIn = () => store.getState().identity.pubkey === pubkey;
  if (!on) {
    startListener("listening", () => () => {});
    await saveUserState(LISTENING_KEY, false);
    return null;
  }
  const trial = buildStatus(pubkey, "music", { text: "", createdAt: seconds() });
  try {
    await signWithAccount(trial);
  } catch {
    return "Your signer did not sign, so this stays off.";
  }
  if (!isStillIn()) return null;
  if (!(await signAlone(trial))) return NOT_SIGNED;
  if (!isStillIn()) return null;
  await saveUserState(LISTENING_KEY, true);
  if (isStillIn()) startListener("listening", () => startListening(pubkey));
  return null;
}
