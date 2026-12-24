import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { pinnedLookup, type VettedAddress } from "./relayUrlGuard.js";

export interface PinnedGetOptions {
  accept: string;
  /** Ends the request, however far it got: the body counts too. */
  signal: AbortSignal;
  maxBytes: number;
}

export interface PinnedAnswer {
  status: number;
  /** Null when the status is not a 2xx, or the body is longer than allowed. */
  body: string | null;
}

/**
 * GET a document from a host somebody else chose. The socket goes to one of
 * the vetted addresses and DNS is not asked again, redirects are NOT followed
 * (a 3xx to an internal address would otherwise be fetched), and the length is
 * checked while the body streams. The request says nothing about who asks: no
 * user agent, no cookies. Rejects when there was no answer.
 */
export function pinnedGet(
  url: URL,
  addresses: readonly VettedAddress[],
  opts: PinnedGetOptions,
): Promise<PinnedAnswer> {
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        headers: { Accept: opts.accept },
        lookup: pinnedLookup(addresses),
        // A socket of its own: a pooled one was opened for another check.
        agent: false,
        signal: opts.signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const giveUp = () => {
          resolve({ status, body: null });
          res.destroy();
        };
        res.on("error", reject);
        if (status < 200 || status > 299) return giveUp();
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > opts.maxBytes) return giveUp();
          chunks.push(chunk);
        });
        // The decoder drops a byte order mark, which JSON.parse does not take.
        res.on("end", () => resolve({ status, body: new TextDecoder().decode(Buffer.concat(chunks)) }));
      },
    );
    req.on("error", reject);
    // Some endings are neither a response nor an error (a 101 answer to this
    // plain GET). After one of those two, this does nothing.
    req.on("close", () => reject(new Error("the connection closed without an answer")));
    req.end();
  });
}
