// Per-sender key management for voice/video CHANNELS (docs/E2EE_CALLS.md §4).
//
// Unlike a 1:1 call there is no pre-shared secret and membership changes, so
// every participant generates its own random sender key and distributes it,
// NIP-44 gift-wrapped (kind 20016), to every co-participant's pubkey:
//
//   join      → send our CURRENT key to the joiner (and the NEXT one if a
//               rotation is in flight)
//   leave     → rotate: new random key at index (i+1) mod 256, send it to
//               everyone still here (and once more RESEND_DELAY_MS later),
//               then switch our encoder to it after USE_KEY_DELAY_MS so
//               receivers hold it before the first frame under the new index
//               arrives. Leave bursts are debounced.
//   reconnect → re-install our key locally and re-send it (a full LiveKit
//               reconnect can reset the worker's current index).
//
// An envelope lives 45 s on the relay, so whoever is cut off from it for longer
// misses what the others hand out meanwhile. Three rules make up for that
// (docs/DM_WIRE_CONTRACT.md §2; other apps in the room follow the same ones):
//
//   gap       → our connection to the app relay is back after a long time:
//               hand our key to everyone again.
//   their key → answer with ours, unless we handed it to them just now. That is
//               what brings the one who was away the keys of the others.
//   no key    → a member's media cannot be decrypted, or their key has not come
//               since they joined: hand them ours again, which they answer.
//
// Received envelopes are bound to THIS room and ordered per sender by `ts`.
// An envelope proves who wrote it, not that they are in the room: anybody who
// knows its name can write one. So an answer goes to nobody but `members`, the
// people LiveKit lists at that moment.
//
// Members are LiveKit identities: `<pubkey>`, or `<pubkey>:<device>` for a person
// here with more than one device (docs/VOICE_CONTRACT.md). Every device encrypts
// with a key of its own, but an envelope is sealed to a person, whose devices all
// read it. So one envelope goes to each PERSON, our own other devices included,
// and we rotate when a person's last device leaves.
// The class is transport- and SDK-agnostic (plain deps) so it is unit-tested
// with fake timers; `session.ts` wires it to LiveKit and the gift-wrap layer.
import {
  MEDIA_KEY_MAX_SKEW_MS,
  type DMMediaKey,
  type DMMediaKeyEnvelope,
} from "@ishtarservices/shared-types";
import { voiceIdentity, voiceIdentityPubkey } from "@ishtarservices/core";
import { hexToBytes, bytesToHex } from "@noble/hashes/utils";
import type { SenderKeySink } from "./callKeys";

/** Grace between distributing a new key and encoding with it.
 *
 *  A receiver that does not hold the new key yet drops every frame under it
 *  (silence, not noise), so this has to outlast a slow hand-over, not a
 *  typical one: each recipient costs the sender a seal + sign and the
 *  receiver two decrypts through its signer queue, and when someone leaves
 *  EVERY remaining member rotates at once. At 2 s a remote signer or a slow
 *  relay turned each leave into a second or two of people not hearing each
 *  other. It must also stay above RESEND_DELAY_MS so the repeat goes out
 *  before the switch and a single lost envelope costs nothing audible.
 *  The price is that the previous key lives this much longer after a leave,
 *  which only matters against an SFU that keeps feeding the leaver media. */
export const USE_KEY_DELAY_MS = 5000;
/** Leave events inside this window collapse into one rotation. */
export const ROTATE_DEBOUNCE_MS = 500;
/** Above this many recipients a rotation is O(N) signer round-trips; warn. */
export const FANOUT_WARN_THRESHOLD = 15;
/** Long sessions rotate on a timer too, bounding how much media one key
 *  ever protects (SFrame §7.3). Membership changes rotate regardless. */
export const PERIODIC_ROTATE_MS = 30 * 60 * 1000;
/** Every key hand-over (start fan-out, join, rotation) is repeated once
 *  after this delay with a fresh `ts`. Receivers treat envelopes as
 *  newest-wins and dedupe by wrap id, so the repeat is idempotent; it means
 *  a single lost envelope on either side (relay hiccup, a receiver busy
 *  mid-publish — seen live with the mobile app) no longer leaves a
 *  participant undecryptable until the next rotation. */
export const RESEND_DELAY_MS = 3000;
/** A key is answered with ours if the last we handed that person was older than
 *  this when theirs arrived. A younger one was still on the relay, where they read
 *  it when they are back. It also ends the exchange: the other side has just handed
 *  out its own. */
export const ANSWER_AFTER_MS = 40_000;
/** How long after we last handed somebody our key we may do it again to get
 *  theirs. Longer than ANSWER_AFTER_MS: before that they would not answer. */
export const ASK_EVERY_MS = 45_000;
/** If that often was in vain, whatever stands in the way may take a while: a
 *  connection that is dead, a signer that is away. We go on, but this slowly. */
export const FREQUENT_ASKS = 5;
export const ASK_LATER_MS = 5 * 60 * 1000;
/** After a gap we wait a random part of this first: when the relay was
 *  restarted, everyone in the room is back in the same moment. */
export const GAP_SPREAD_MS = 2000;
/** Decrypt errors this soon after a key came are about frames from before it. */
export const KEY_SETTLE_MS = 2000;

const HEX64 = /^[0-9a-f]{64}$/;

export interface ChannelKeyDeps {
  roomName: string;
  myPubkey: string;
  /** The device part of our own identity, if we joined with one. */
  myDevice?: string;
  sink: SenderKeySink;
  /** Has to end by itself, also when the signer never answers: until it does, the
   *  hand-over counts as just made, and we neither answer nor ask that person. */
  send: (to: string, envelope: DMMediaKeyEnvelope) => Promise<void>;
  /** Injection points for tests. */
  random32?: () => Uint8Array;
  random?: () => number;
  now?: () => number;
  warn?: (msg: string, data?: unknown) => void;
  info?: (msg: string, data?: unknown) => void;
}

interface KeySlot {
  idx: number;
  key: Uint8Array;
}

interface MissingKeys {
  from: Set<string>;
  asks: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** "own": what we sent to our own other device, read back. */
export type RemoteKeyOutcome = "installed" | "own" | "wrong_room" | "stale" | "skew" | "bad_sender" | "disposed";

function defaultRandom32(): Uint8Array {
  const out = new Uint8Array(32);
  crypto.getRandomValues(out);
  return out;
}

export class ChannelKeyManager {
  private current: KeySlot | null = null;
  private next: KeySlot | null = null;
  private rotateTimer: ReturnType<typeof setTimeout> | null = null;
  private switchTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private readonly resendTimers = new Set<ReturnType<typeof setTimeout>>();
  private rotateQueued = false;
  private gapTimer: ReturnType<typeof setTimeout> | null = null;
  /** Identities in the room, ours excepted. */
  private readonly members = new Set<string>();
  /** The newest envelope from each identity since it joined: its `ts`, and when
   *  it came. */
  private readonly lastFrom = new Map<string, { ts: number; at: number }>();
  /** When we last handed our key to each person, or tried to; Infinity while it
   *  waits for the signer. Per person, not per device: all their devices read the
   *  same envelope. */
  private readonly handed = new Map<string, { at: number }>();
  /** People whose key we lack: for which of their devices, and how often we have
   *  asked. */
  private readonly missing = new Map<string, MissingKeys>();
  private disposed = false;

  private readonly myIdentity: string;
  private readonly random32: () => Uint8Array;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly warn: (msg: string, data?: unknown) => void;
  private readonly info: (msg: string, data?: unknown) => void;

  constructor(private readonly deps: ChannelKeyDeps) {
    this.myIdentity = voiceIdentity(deps.myPubkey, deps.myDevice);
    this.random32 = deps.random32 ?? defaultRandom32;
    this.random = deps.random ?? Math.random;
    this.now = deps.now ?? (() => Date.now());
    this.warn = deps.warn ?? (() => {});
    this.info = deps.info ?? (() => {});
  }

  get currentIndex(): number {
    return this.current?.idx ?? -1;
  }

  get nextIndex(): number {
    return this.next?.idx ?? -1;
  }

  get memberCount(): number {
    return this.members.size;
  }

  /** Generate key 0, install it, and hand it to everyone already present. */
  async start(initialMembers: Iterable<string>): Promise<void> {
    if (this.disposed) return;
    this.current = { idx: 0, key: this.random32() };
    await this.deps.sink.setSenderKey(this.myIdentity, this.current.key, 0);
    for (const m of initialMembers) if (this.isPeer(m)) this.members.add(m);
    await this.handOver([...this.members]);
    if (this.disposed) return;
    for (const m of this.members) this.expectKey(m);
    this.periodicTimer = setInterval(() => this.scheduleRotate(), PERIODIC_ROTATE_MS);
  }

  async onParticipantJoined(identity: string): Promise<void> {
    if (this.disposed || !this.isPeer(identity)) return;
    this.members.add(identity);
    await this.handOver([identity]);
    this.expectKey(identity);
  }

  onParticipantLeft(identity: string): void {
    if (this.disposed) return;
    if (!this.members.delete(identity)) return;
    // They come back with a new key at index 0. Nothing here may take the old
    // one for it.
    this.lastFrom.delete(identity);
    this.stopAsking(identity);
    // Someone still here with another device goes on reading our envelopes: a new
    // key would shut nobody out.
    const person = voiceIdentityPubkey(identity);
    if (person === this.deps.myPubkey) return;
    for (const m of this.members) if (voiceIdentityPubkey(m) === person) return;
    this.scheduleRotate();
  }

  /** A kind-20016 envelope from `sender` (seal-verified upstream). The seal says
   *  whose keys these are, the envelope only which of that person's devices.
   *  `arrivedAt` is when the relay gave it to us: behind a slow signer that can be
   *  a minute before it is opened and gets here. */
  onRemoteKey(sender: string, env: DMMediaKeyEnvelope, arrivedAt = this.now()): RemoteKeyOutcome {
    if (this.disposed) return "disposed";
    const identity = voiceIdentity(sender, env.device);
    if (identity === this.myIdentity) return "own";
    if (!this.isPeer(identity)) return "bad_sender";
    if (env.room !== this.deps.roomName) return "wrong_room";
    if (Math.abs(arrivedAt - env.ts) > MEDIA_KEY_MAX_SKEW_MS) return "skew";
    const last = this.lastFrom.get(identity);
    if (last && env.ts < last.ts) return "stale";
    this.lastFrom.set(identity, { ts: env.ts, at: this.now() });
    for (const k of env.keys) {
      void this.deps.sink
        .setSenderKey(identity, hexToBytes(k.key), k.idx)
        .catch((err) => this.warn(`could not install key idx=${k.idx} from ${sender.slice(0, 8)}`, err));
    }
    this.info(`installed ${env.keys.length} key(s) from ${sender.slice(0, 8)} idx=${env.keys.map((k) => k.idx).join(",")}`);
    this.stopAsking(identity);
    this.answer(identity, arrivedAt);
    return "installed";
  }

  /** The cryptor cannot decrypt a member's media. It says so a few times and is
   *  then quiet for a minute, so the asking runs on a timer of ours. */
  onCannotDecrypt(identity: string): void {
    const last = this.lastFrom.get(identity);
    if (last && this.now() - last.at < KEY_SETTLE_MS) return;
    this.missKey(identity);
  }

  /** The app relay is back after being out of reach for so long that keys may
   *  have gone there and expired, in either direction. */
  onRelayBack(): void {
    if (this.disposed || !this.current || this.gapTimer) return;
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      void this.handOver([...this.members]);
    }, this.random() * GAP_SPREAD_MS);
  }

  /** After a LiveKit reconnect: re-assert our key and re-share it. */
  async onReconnected(): Promise<void> {
    if (this.disposed || !this.current) return;
    await this.deps.sink.setSenderKey(this.myIdentity, this.current.key, this.current.idx);
    await this.sendTo([...this.members], this.currentKeys());
  }

  dispose(): void {
    this.disposed = true;
    if (this.rotateTimer) clearTimeout(this.rotateTimer);
    if (this.switchTimer) clearTimeout(this.switchTimer);
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    if (this.gapTimer) clearTimeout(this.gapTimer);
    for (const t of this.resendTimers) clearTimeout(t);
    for (const lack of this.missing.values()) clearTimeout(lack.timer);
    this.resendTimers.clear();
    this.rotateTimer = null;
    this.switchTimer = null;
    this.periodicTimer = null;
    this.gapTimer = null;
    this.current = null;
    this.next = null;
    this.members.clear();
    this.lastFrom.clear();
    this.handed.clear();
    this.missing.clear();
  }

  // ── internals ────────────────────────────────────────────────────

  private isPeer(identity: string): boolean {
    return HEX64.test(voiceIdentityPubkey(identity)) && identity !== this.myIdentity;
  }

  private currentKeys(): DMMediaKey[] {
    const keys: DMMediaKey[] = [];
    if (this.current) keys.push({ idx: this.current.idx, key: bytesToHex(this.current.key) });
    if (this.next) keys.push({ idx: this.next.idx, key: bytesToHex(this.next.key) });
    return keys;
  }

  private envelope(keys: DMMediaKey[]): DMMediaKeyEnvelope {
    const { roomName: room, myDevice: device } = this.deps;
    const body = { room, keys, ts: this.now() };
    return device ? { v: 2, device, ...body } : { v: 1, ...body };
  }

  /** Hand `keys` to the people behind these identities, once each. */
  private async sendTo(identities: string[], keys: DMMediaKey[]): Promise<void> {
    const recipients = [...new Set(identities.map(voiceIdentityPubkey))];
    if (recipients.length === 0 || keys.length === 0) return;
    if (recipients.length > FANOUT_WARN_THRESHOLD) {
      this.warn(`media-key fan-out to ${recipients.length} people (one signed wrap each)`);
    }
    const env = this.envelope(keys);
    await Promise.all(recipients.map((to) => this.deliver(to, env)));
  }

  private async deliver(to: string, env: DMMediaKeyEnvelope): Promise<void> {
    const handed = { at: Infinity };
    this.handed.set(to, handed);
    try {
      await this.deps.send(to, env);
    } catch (err) {
      this.warn(`media-key send to ${to.slice(0, 8)} failed`, err);
    }
    // A wrap lives from when it was built, and that can wait for the signer. A try
    // that failed counts too: a signer that refuses may be asking the user each time.
    handed.at = this.now();
  }

  /** When we last handed this person our key. One that still waits for the signer
   *  counts as just made: it is on its way to them. */
  private lastHanded(person: string): number {
    return Math.min(this.handed.get(person)?.at ?? -Infinity, this.now());
  }

  /** Hand our keys to these identities, and once more RESEND_DELAY_MS later. */
  private async handOver(identities: string[]): Promise<void> {
    await this.sendTo(identities, this.currentKeys());
    this.scheduleResend(identities);
  }

  /** A key of a member came: hand them ours once, unless the last one was still
   *  there for them to read when theirs arrived, or everyone is about to get one. */
  private answer(identity: string, arrivedAt: number): void {
    if (!this.current || !this.members.has(identity) || this.rotateTimer || this.gapTimer) return;
    if (arrivedAt - this.lastHanded(voiceIdentityPubkey(identity)) < ANSWER_AFTER_MS) return;
    void this.sendTo([identity], this.currentKeys());
  }

  /** Their key is usually here before we have handed out ours, or right after. */
  private expectKey(identity: string): void {
    if (!this.lastFrom.has(identity)) this.missKey(identity);
  }

  private missKey(identity: string): void {
    if (!this.current || !this.members.has(identity)) return;
    const person = voiceIdentityPubkey(identity);
    const lack: MissingKeys = this.missing.get(person) ?? { from: new Set(), asks: 0 };
    if (lack.from.has(identity)) return;
    lack.from.add(identity);
    lack.asks = 0;
    this.missing.set(person, lack);
    this.ask(person, lack);
  }

  /** Hand somebody our key to get theirs, again and again until it comes or they
   *  leave. Whatever we last handed it to them for, they would have answered it, so
   *  the next time counts from then. */
  private ask(person: string, lack: MissingKeys): void {
    clearTimeout(lack.timer);
    const wait = () =>
      this.lastHanded(person) + (lack.asks < FREQUENT_ASKS ? ASK_EVERY_MS : ASK_LATER_MS) - this.now();
    if (wait() <= 0) {
      lack.asks++;
      void this.sendTo([person], this.currentKeys());
    }
    lack.timer = setTimeout(() => this.ask(person, lack), wait());
  }

  /** A key of this device came, or it left. */
  private stopAsking(identity: string): void {
    const person = voiceIdentityPubkey(identity);
    const lack = this.missing.get(person);
    if (!lack?.from.delete(identity) || lack.from.size > 0) return;
    clearTimeout(lack.timer);
    this.missing.delete(person);
  }

  /** Repeat the current keys to `recipients` once, RESEND_DELAY_MS later
   *  (only to those still present). */
  private scheduleResend(recipients: string[]): void {
    if (this.disposed || recipients.length === 0) return;
    const timer = setTimeout(() => {
      this.resendTimers.delete(timer);
      if (this.disposed) return;
      const still = recipients.filter((r) => this.members.has(r));
      void this.sendTo(still, this.currentKeys());
    }, RESEND_DELAY_MS);
    this.resendTimers.add(timer);
  }

  private scheduleRotate(): void {
    if (this.next) {
      // A rotation is already in flight; the leaver may hold `next`. Do it
      // again once the switch lands.
      this.rotateQueued = true;
      return;
    }
    if (this.rotateTimer) return;
    this.rotateTimer = setTimeout(() => {
      this.rotateTimer = null;
      void this.rotate();
    }, ROTATE_DEBOUNCE_MS);
  }

  private async rotate(): Promise<void> {
    if (this.disposed || !this.current || this.next) return;
    if (this.members.size === 0) {
      // Alone: nobody to protect the next key from. Keep the current key;
      // the next joiner gets it fresh.
      return;
    }
    this.next = { idx: (this.current.idx + 1) % 256, key: this.random32() };
    this.info(`rotating → idx=${this.next.idx} (${this.members.size} recipients)`);
    await this.sendTo([...this.members], [{ idx: this.next.idx, key: bytesToHex(this.next.key) }]);
    if (this.disposed || !this.next) return;
    // The repeat goes out while the rotation is still pending (RESEND_DELAY_MS
    // < USE_KEY_DELAY_MS), carrying the current AND the next key, so a
    // receiver that missed the first envelope still holds the new key before
    // the first frame under it arrives.
    this.scheduleResend([...this.members]);
    this.switchTimer = setTimeout(() => {
      this.switchTimer = null;
      this.switchToNext().catch((err) => this.warn("encoder key switch failed", err));
    }, USE_KEY_DELAY_MS);
  }

  private async switchToNext(): Promise<void> {
    if (this.disposed || !this.next) return;
    const next = this.next;
    try {
      await this.deps.sink.setSenderKey(this.myIdentity, next.key, next.idx);
    } catch (err) {
      // Keep encoding (and advertising) the key that is actually installed;
      // drop the pending one so the next rotation starts clean.
      this.next = null;
      throw err;
    }
    if (this.disposed) return;
    this.current = next;
    this.next = null;
    this.info(`encoder switched to idx=${this.current.idx}`);
    if (this.rotateQueued) {
      this.rotateQueued = false;
      this.scheduleRotate();
    }
  }
}
