import { BunkerSigner, parseBunkerInput } from "nostr-tools/nip46";
import type { NostrEvent, UnsignedEvent } from "../../types/nostr";
import type { NostrSigner } from "./signer";
import { NIP46_APPROVAL_TIMEOUT_MS, NIP46_PERMS } from "./nip46Perms";

/** Bound on connect/getPublicKey (nostr-tools' own per-request timeout is the longer approval budget). */
const CONNECT_TIMEOUT_MS = 60_000;

/** How long to probe the bunker's transport relays before giving up. */
const RELAY_PROBE_TIMEOUT_MS = 6_000;

/**
 * Quick check that at least one of the bunker's relays accepts a WebSocket. NIP-46
 * tunnels every request through these relays, so if none connect the bunker is
 * unreachable — fail fast with a clear message instead of waiting out the full
 * connect timeout. Skipped (returns true) where WebSocket is unavailable.
 */
function anyRelayReachable(urls: string[], timeoutMs: number): Promise<boolean> {
  if (urls.length === 0 || typeof WebSocket === "undefined") {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    let failures = 0;
    const finish = (v: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    for (const url of urls) {
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        if (++failures >= urls.length) finish(false);
        continue;
      }
      ws.onopen = () => {
        try {
          ws.close();
        } catch {
          /* noop */
        }
        finish(true);
      };
      ws.onerror = () => {
        if (++failures >= urls.length) finish(false);
      };
    }
  });
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);
}

/** Whatever a request fails with is the bunker's no, except where nostr-tools
 *  itself gave up. Tell those apart by `name`, so that nobody else has to know
 *  its words: `SignerUnreachable` (the person was not asked) and `SignerSilent`
 *  (asked, but no answer in time). */
export function nameFailure(err: unknown): never {
  if (err instanceof Error) {
    if (/^nostr-tools\/nip46: (failed to send|.* was closed)/.test(err.message)) err.name = "SignerUnreachable";
    if (/^nostr-tools\/nip46: timeout/.test(err.message)) err.name = "SignerSilent";
  }
  throw err;
}

/**
 * NIP-46 remote signer ("bunker"). Wraps nostr-tools' `BunkerSigner`, which owns its
 * OWN relay pool — bunker traffic never touches our `relayManager`. The user's key
 * stays in the bunker; we hold only an ephemeral client key (passed to `connect`).
 *
 * This module is imported lazily (so `nostr-tools/nip46` stays out of the main bundle).
 */
export class Nip46Signer implements NostrSigner {
  private constructor(
    private readonly bunker: BunkerSigner,
    private readonly userPubkey: string,
  ) {}

  /**
   * Parse a `bunker://` URI, open the connection with the ephemeral client key,
   * and learn the user's pubkey. Rejects (after a timeout) if the bunker is unreachable.
   */
  static async connect(
    bunkerUri: string,
    clientSecretKey: Uint8Array,
    opts: { onAuthUrl: (url: string) => void; knownUserPubkey?: string },
  ): Promise<Nip46Signer> {
    const uri = bunkerUri.trim();
    // Reject non-bunker inputs (e.g. name@domain NIP-05) to avoid a surprise network fetch.
    if (!uri.startsWith("bunker://")) {
      throw new Error("Enter a bunker:// connection string from your remote signer.");
    }
    const bp = await parseBunkerInput(uri);
    if (!bp) throw new Error("Invalid bunker URI.");
    if (!bp.relays || bp.relays.length === 0) {
      throw new Error("This bunker URI has no relays.");
    }

    // Fail fast (and name the relay) if the bunker's transport relay is unreachable.
    const relayLabel = bp.relays.join(", ");
    if (!(await anyRelayReachable(bp.relays, RELAY_PROBE_TIMEOUT_MS))) {
      throw new Error(
        `Couldn't reach your bunker's relay (${relayLabel}). The relay may be offline — check nostr.watch, or pair your signer on a different relay.`,
      );
    }
    const offlineMsg = `Bunker didn't respond via ${relayLabel} — it may be offline, or the request wasn't approved in your signer.`;

    // nostr-tools gives up on a request after 30 s by default, which cuts off a
    // bunker that is waiting for the user to approve a profile, follow or
    // relay-list change (NIP46_PERMS leaves those out on purpose). Let requests
    // run as long as the longest budget the app gives them; the signing queue
    // and `withTimeout` below bound each one.
    const bunker = BunkerSigner.fromBunker(clientSecretKey, bp, {
      onauth: opts.onAuthUrl,
      timeout: NIP46_APPROVAL_TIMEOUT_MS,
      authTimeout: NIP46_APPROVAL_TIMEOUT_MS,
    });
    try {
      // nostr-tools' connect() sends no permissions, so issue the connect request
      // ourselves with the optional requested-perms arg. The bunker grants the
      // background kinds once; it asks the user for everything else.
      await withTimeout(
        bunker.sendRequest("connect", [bp.pubkey, bp.secret ?? "", NIP46_PERMS]),
        CONNECT_TIMEOUT_MS,
        offlineMsg,
      );
      const userPubkey = await withTimeout(
        bunker.getPublicKey(),
        CONNECT_TIMEOUT_MS,
        offlineMsg,
      );
      if (opts.knownUserPubkey && opts.knownUserPubkey !== userPubkey) {
        throw new Error("Bunker returned a different account than expected.");
      }
      return new Nip46Signer(bunker, userPubkey);
    } catch (err) {
      await bunker.close().catch(() => {});
      throw err;
    }
  }

  getPublicKey(): Promise<string> {
    // The user-pubkey (learned via get_public_key at connect) — NOT the remote-signer pubkey.
    return Promise.resolve(this.userPubkey);
  }

  async signEvent(unsigned: UnsignedEvent): Promise<NostrEvent> {
    const signed = await this.bunker.signEvent(unsigned).catch(nameFailure);
    if (signed.pubkey !== this.userPubkey) {
      throw new Error("Bunker signed with an unexpected key.");
    }
    return {
      id: signed.id,
      pubkey: signed.pubkey,
      created_at: signed.created_at,
      kind: signed.kind,
      tags: signed.tags,
      content: signed.content,
      sig: signed.sig,
    };
  }

  /** NIP-44 via the bunker (for the DM follow-on; routes through the remote signer). */
  nip44Encrypt(thirdPartyPubkey: string, plaintext: string): Promise<string> {
    return this.bunker.nip44Encrypt(thirdPartyPubkey, plaintext);
  }

  nip44Decrypt(thirdPartyPubkey: string, ciphertext: string): Promise<string> {
    return this.bunker.nip44Decrypt(thirdPartyPubkey, ciphertext);
  }

  /** Tear down the bunker's relay pool + subscription. Call on logout / account switch. */
  async close(): Promise<void> {
    try {
      await this.bunker.close();
    } catch {
      /* already closed */
    }
  }
}
