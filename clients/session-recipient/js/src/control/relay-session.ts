import type { RelayClient, SocketFactory } from "./relay-client.js";

/**
 * Relay v2 connection reuse within one cast (feral-file/feral-file#3597),
 * ported from ff-cli (src/utilities/control/relay-session.ts).
 *
 * Without a session, every request opens its own socket and closes it after
 * the reply. A large cast sends two requests, a `getDeviceStatus` and then
 * the `displayPlaylist`, so it paid two handshakes. Worse, the second socket
 * had not pinned the FF1, so every chunk of the cast fanned out to all peers
 * on the channel (the Feral File app's retained socket among them) and waited
 * for each to acknowledge, or for the fan-out grace, before the next chunk
 * went.
 *
 * A RelaySession keeps one client per endpoint and channel for the life of
 * one cast. The client pins the peer whose reply verified under the grant's
 * profile (relay-client.ts), so the cast that follows the status read goes to
 * the FF1 alone. The Feral File app keeps one socket per FF1 for the same
 * reason (ff-app DeviceRelayPool).
 *
 * Rules to keep when changing this:
 * - The cast that creates a session closes it, on every path: a browser
 *   never holds an idle relay connection.
 * - A request that did not end with a verified reply retires its client
 *   (cast.ts sendOnChannel), so the next request starts on a fresh socket
 *   instead of one whose peer stopped answering.
 * - Sessions are not shared across casts or persisted: the pin is only
 *   trusted for as long as the socket that verified it stays open.
 */

/** The part of RelayClient a cast uses. */
export type V2Client = Pick<RelayClient, "requestPrepared" | "close" | "isClosed">;

/** Opens a relay v2 client on one channel of one endpoint. */
export type V2ClientFactory = (endpoint: string, channel: string, socketFactory: SocketFactory | undefined) => V2Client;

/** Hands out one open relay v2 client per endpoint and channel until it is closed. */
export class RelaySession {
  private readonly clients = new Map<string, V2Client>();
  private closed = false;

  /**
   * The open client for an endpoint and channel, created when there is none
   * or the last one closed itself (the pinned FF1 left, the socket dropped).
   * Throws when the session is closed, or when `create` throws.
   */
  client(endpoint: string, channel: string, socketFactory: SocketFactory | undefined, create: V2ClientFactory): V2Client {
    if (this.closed) {
      throw new Error("Relay session closed");
    }
    const key = `${endpoint} ${channel}`;
    const current = this.clients.get(key);
    if (current !== undefined && !current.isClosed) {
      return current;
    }
    const client = create(endpoint, channel, socketFactory);
    this.clients.set(key, client);
    return client;
  }

  /** Closes a client now and forgets it, so the next request on its channel opens a new one. */
  retire(client: V2Client): void {
    for (const [key, held] of this.clients) {
      if (held === client) {
        this.clients.delete(key);
      }
    }
    client.close();
  }

  /** Closes every client and refuses later requests. */
  close(): void {
    this.closed = true;
    for (const client of this.clients.values()) {
      client.close();
    }
    this.clients.clear();
  }
}
