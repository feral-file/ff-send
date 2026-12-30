import {
  compressFromBytes,
  featureDp1CallGz,
  fitsLegacyRelayerFrame,
  fitsSealed,
  measurePlaylist,
  planCast,
  plainRequest,
  readCapabilities,
  refusedForSize,
  spansRelayChunks,
  utf8Bytes,
  type DeviceCapabilities
} from "./castPlan.js";
import type { DisplayGrantSession, EphemeralBrowserSession, RelayerSession } from "./client.js";
import { findEnvelopeAnswer, openReply, sealRequest, type ReplyClaims } from "./control/codec.js";
import { thumbprint } from "./control/jwk.js";
import { RelayClient, RelayConnectError, RelayUndeliveredError, type SocketFactory } from "./control/relay-client.js";
import { RelaySession, type V2Client, type V2ClientFactory } from "./control/relay-session.js";
import { DisplayError } from "./errors.js";
import {
  deleteStoredDisplayGrant,
  readStoredDisplayGrant,
  reserveCounter,
  storeCapabilities,
  type StoredCapabilities,
  type StoredDisplayGrant
} from "./grantStore.js";
import { signedPlaylist } from "./playlistSignature.js";
import { readStoredRelayerSession, removeStoredRelayerSession } from "./sessionStore.js";
import { onPageVisible, pageHidden, watchPageHidden } from "./visibility.js";

export type Dp1Playlist = Record<string, unknown>;

export type DisplayDp1PlaylistOptions = {
  session: EphemeralBrowserSession;
  playlist: Dp1Playlist;
  /**
   * Deadline for each relay round trip, connecting included (for a relayer
   * session: the request, its one retry and reading the answer). Default
   * 30 s, plus about a second per 24 KB over 32 KB of the request as sent
   * (compressed, where it is). A large playlist's status read, which
   * decides how it is sent, has its own deadline: the smaller of this and
   * 10 s.
   */
  timeoutMs?: number;
  /** Opens the relay WebSocket; defaults to the browser's `WebSocket`. */
  socketFactory?: SocketFactory;
  /**
   * The legacy relayer a relayer session casts to when the session names none
   * of its own. No default: such a session without either fails. Unused for a
   * display grant.
   */
  relayerBaseUrl?: string;
  /** Sends a relayer session's HTTPS cast; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
};

export type GetDeviceStatusOptions = Pick<DisplayDp1PlaylistOptions, "session" | "timeoutMs" | "socketFactory">;

export type DisplayDeviceStatus = Readonly<{
  screenRotation: "landscape" | "portrait" | "landscapeReverse" | "portraitReverse";
}>;

const defaultTimeoutMs = 30_000;
/** Shown as-is by the wrapped button: the one display_failed a visitor can act on by waiting. */
export const tooManyCastsMessage = "Too many casts at once from this network, or the relay is unreachable. Try again in a moment.";
/** Shown as-is by the wrapped button: the page holds a pairing another tab has since replaced. */
export const pairingReplacedMessage = "This page's pairing was replaced by a newer one. Reload the page and try again.";
/**
 * Shown as-is by the wrapped button: the legacy relayer's 1003 for a relayer
 * session. An FF1 that updated and one that is only off look the same, so the
 * copy says both.
 */
export const relayerUnreachableMessage = "Could not reach your Art Computer. If it is on and was updated recently, pair again.";
/** Bytes a request may carry before the relay's chunk pacing earns it more time. */
const chunkSize = 32_768;
/** A self-revoke is best effort: it gets a short deadline and its outcome is ignored. */
const revokeTimeoutMs = 10_000;
/**
 * How far the counter jumps after a verified `replay` (§14.4). ff-cli resyncs
 * over the LAN instead; the browser has no LAN path, so it moves well past
 * whatever the FF1 has seen and the next cast seals fresh.
 */
const replayCounterJump = 1024;

/**
 * The default deadline, as in ff-cli: a large command gets time to cross the
 * relay's byte ceiling chunk by chunk. Measured on the request as sent, so a
 * compressed playlist gets the time its compressed form needs.
 */
function castDeadline(req: Record<string, unknown>): number {
  const size = utf8Bytes(JSON.stringify(req));
  return defaultTimeoutMs + (size > chunkSize ? Math.ceil(size / 24_000) * 1000 : 0);
}

type OptionalBrowserGlobals = {
  location?: { origin?: unknown };
};

function currentOrigin(): string {
  const origin = (globalThis as unknown as OptionalBrowserGlobals).location?.origin;
  if (typeof origin === "string" && origin.length > 0) {
    return origin;
  }
  throw new Error("origin is required");
}

/** True once a timed grant's `expiresAt` has passed. */
export function grantExpired(record: Pick<StoredDisplayGrant, "expiresAt">, now = Date.now()): boolean {
  return record.expiresAt !== undefined && Date.parse(record.expiresAt) <= now;
}

type CommandOutcome =
  | { kind: "reply"; claims: ReplyClaims }
  | {
      kind: "failed";
      error: Error;
      /** Some channel peer answered a public `unknown_controller`/`bad_envelope`: unverified, so never acted on by itself. */
      unrecognized: boolean;
    };

/**
 * The least time left in which the device-ID fallback is still tried. Less
 * cannot connect and get an answer, and it also covers timer slack: the
 * keyed attempt's own timer can fire a millisecond or two before
 * `Date.now()` reaches the deadline, which would otherwise read as time left.
 */
const fallbackFloorMs = 250;

/**
 * Sends one `cmd` request to the FF1 a grant is pinned to, on the keyed relay
 * channel `thumb(profile.sig)` and, only when that attempt provably reached
 * no one, once more on the device-ID channel.
 *
 * An FF1 on current FF OS listens on both channels; one on older FF OS only
 * on the device-ID channel, where anyone who knows the device ID can also
 * connect. Keyed first keeps a request off that channel whenever the FF1 can
 * be reached without it.
 *
 * The fallback must stay behind `RelayUndeliveredError` (no peer on the
 * channel, every peer refused by the relay, or the connection never reached
 * `hello`): after anything else the FF1 may hold the request, and a second
 * copy could run it twice (§14.4). The second attempt seals a fresh envelope
 * through `reserve` and gets what is left of `timeoutMs`, so one request still
 * has one deadline; with less than `fallbackFloorMs` left there is no second
 * attempt. Accepted: a keyed channel that lists a peer other than
 * the FF1, while the FF1 is only on the device-ID channel, ends in a timeout
 * with no fallback.
 */
async function sendCommand(
  record: StoredDisplayGrant,
  cmd: string,
  req: Record<string, unknown>,
  reserve: () => Promise<number>,
  timeoutMs: number,
  socketFactory: SocketFactory | undefined,
  relays?: RelaySession
): Promise<CommandOutcome> {
  const deadline = Date.now() + timeoutMs;
  const keyed = await sendOnChannel(await thumbprint(record.profile.sig), record, cmd, req, reserve, timeoutMs, socketFactory, relays);
  const remainingMs = deadline - Date.now();
  if (keyed.kind === "reply" || !(keyed.error instanceof RelayUndeliveredError) || remainingMs < fallbackFloorMs) {
    return keyed;
  }
  return sendOnChannel(record.deviceId, record, cmd, req, reserve, remainingMs, socketFactory, relays);
}

/**
 * Seals one `cmd` request under the grant's keys and carries it over one
 * relay v2 channel: fan out, ACK every frame, chunk over 32 KiB, and pin the
 * first reply that verifies against the pinned profile.
 *
 * Without `relays` the socket is opened for this attempt and closed right
 * after; a browser never holds an idle relay slot. With it the client comes
 * from the cast's session and stays open for the cast's next request, already
 * pinned to the FF1 (control/relay-session.ts); a request that ends without a
 * verified reply retires it, and the cast closes the session when it ends.
 */
async function sendOnChannel(
  channel: string,
  record: StoredDisplayGrant,
  cmd: string,
  req: Record<string, unknown>,
  reserve: () => Promise<number>,
  timeoutMs: number,
  socketFactory: SocketFactory | undefined,
  relays?: RelaySession
): Promise<CommandOutcome> {
  let client: V2Client;
  try {
    client =
      relays === undefined
        ? openRelayClient(record.relayV2Endpoint, channel, socketFactory)
        : relays.client(record.relayV2Endpoint, channel, socketFactory, openRelayClient);
  } catch (error) {
    return { kind: "failed", error: toError(error), unrecognized: false };
  }
  // Outcomes by the reply object that produced them: two replies may verify
  // (an FF1 answering two copies), and only the one that settled the request
  // is the answer.
  const verified = new WeakMap<object, ReplyClaims>();
  let unrecognized = false;
  let reserveError: unknown;
  let settledByReply = false;
  try {
    const settled = await client.requestPrepared(async () => {
      let ctr: number;
      try {
        ctr = await reserve();
      } catch (error) {
        reserveError = error;
        throw error;
      }
      const sealed = await sealRequest({ profile: record.profile, ctl: record.ctl, sigKey: record.sigKey, ctr, cmd, req });
      const bind = { dev: sealed.claims.dev, gen: sealed.claims.gen, ctl: sealed.claims.ctl, rid: sealed.claims.rid };
      return {
        command: "ff1Envelope",
        request: { v: 1, jwe: sealed.compact },
        verify: async (body) => {
          const answer = findEnvelopeAnswer(body);
          if (answer?.code === "unknown_controller" || answer?.code === "bad_envelope") {
            // Recorded, not trusted: any channel peer can send this body
            // (spec §14.3), so it never deletes the grant on its own.
            unrecognized = true;
            return false;
          }
          if (answer?.jwe === undefined) {
            return false;
          }
          try {
            verified.set(body, await openReply(answer.jwe, sealed.rk, record.profile.sig, bind));
            return true;
          } catch {
            return false;
          }
        }
      };
    }, timeoutMs);
    const claims = verified.get(settled);
    if (claims === undefined) {
      return { kind: "failed", error: new Error("relay settled without a verified reply"), unrecognized };
    }
    settledByReply = true;
    return { kind: "reply", claims };
  } catch (error) {
    if (reserveError !== undefined) {
      throw toError(reserveError);
    }
    return { kind: "failed", error: toError(error), unrecognized };
  } finally {
    if (relays === undefined) {
      client.close();
    } else if (!settledByReply) {
      relays.retire(client);
    }
  }
}

const openRelayClient: V2ClientFactory = (endpoint, channel, socketFactory) => new RelayClient(endpoint, channel, socketFactory);

/**
 * A `display_failed` in which no verified reply came back: the relay refused
 * the connection, no Art Computer was on the channel, or the request went
 * unanswered. Unlike a refusal the Art Computer signed, it says nothing about
 * what the device did, so it is the one failure a suspended page may retry.
 */
class UnansweredError extends DisplayError {
  constructor(message: string) {
    super(message, "display_failed");
  }
}

/** How long after an unanswered request the visitor's return still sends it again. */
const resendWindowMs = 10 * 60_000;
/** Counts display requests begun on this page, so a resend never follows a newer one. */
let displayRequests = 0;

/**
 * Runs one display request and, when it goes unanswered in a page that was
 * hidden on the way, sends it once more after the visitor returns.
 *
 * Pairing sends the visitor to the Feral File app, and a phone suspends the
 * hidden tab within seconds: a request begun there can be frozen between
 * chunks until its deadline has passed, and then reads as a relay timeout.
 * The second copy is a fresh request (sealed under a new counter, or a new
 * POST). If the first did arrive, the Art Computer starts the same playlist
 * again. So that it never replaces something newer, nothing is resent once
 * this page has begun another display request (checked when the visitor
 * returns and again just before the copy is transmitted), or more than ten
 * minutes after the first attempt began; another tab's request cannot be seen
 * from here.
 */
async function acrossSuspension<T>(send: (stillWanted: () => void) => Promise<T>): Promise<T> {
  displayRequests += 1;
  const mine = displayRequests;
  // Fixed before the first attempt: a page frozen for an hour handles its
  // failure only on waking, and the time it spent frozen has to count.
  const resendBy = Date.now() + resendWindowMs;
  const hiddenWatch = watchPageHidden();
  let failure: unknown;
  try {
    return await send(() => undefined);
  } catch (error) {
    if (!(error instanceof UnansweredError) || !hiddenWatch.wasHidden()) {
      throw error;
    }
    failure = error;
  } finally {
    hiddenWatch.stop();
  }
  const stale = (): boolean => displayRequests !== mine || Date.now() > resendBy;
  await visibleOrBy(resendBy);
  if (pageHidden() || stale()) {
    throw failure;
  }
  try {
    // Checked again at the last moment before the copy is transmitted: the
    // resend connects first, and a newer request can begin meanwhile.
    return await send(() => {
      if (stale()) {
        throw new SupersededError();
      }
    });
  } catch (error) {
    throw error instanceof SupersededError ? failure : error;
  }
}

/** Thrown by a resend's last check; the caller reports the first failure instead. */
class SupersededError extends Error {}

/** Resolves when the page is visible, or at `deadline`, whichever is first. */
function visibleOrBy(deadline: number): Promise<void> {
  if (!pageHidden()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      stopWatching();
      resolve();
    };
    const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
    const stopWatching = onPageVisible(finish);
  });
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Displays a DP-1 playlist on the paired Art Computer. With a display grant it
 * seals `displayPlaylist` under the grant's keys and sends it over relay v2,
 * compressed where the FF1 accepts that; with a relayer session it POSTs the
 * playlist to the legacy relayer's `/api/cast`. A playlist the Art Computer
 * cannot take fails with `playlist_too_large`, before anything is sent where
 * that is known in advance. A playlist without a signature is signed first
 * (src/playlistSignature.ts). The credential never leaves this origin's
 * storage; `session` names the pairing this page obtained.
 */
export async function displayDp1Playlist(options: DisplayDp1PlaylistOptions): Promise<void> {
  const { session } = options;
  // Signed once, so a resend carries the same document.
  const playlist = signedPlaylist(options.playlist);
  return acrossSuspension(async (stillWanted) => {
    const signed = { ...options, playlist: await playlist };
    return session.kind === "relayerSession" ? castWithRelayerSession(signed, session, stillWanted) : displayWithGrant(signed, session, stillWanted);
  });
}

/** A status read's deadline when it only decides how a cast is sent. */
const capabilitiesTimeoutMs = 10_000;
/** How long a read that found no compression is trusted before the FF1 is asked again (it may have been updated). */
const noCompressionRecheckMs = 24 * 60 * 60_000;

/**
 * One display request under a grant (feral-file/feral-file#3597, rules in
 * src/castPlan.ts):
 *
 * 1. A playlist of 16 KiB or more is planned from what the FF1 advertises:
 *    cached on the grant, or read with one `getDeviceStatus`. Before a
 *    playlist is refused on cached values they are read again, since the
 *    FF1 may have been updated since.
 * 2. Sent compressed (`dp1_call_gz`) or plain, or refused as too large.
 * 3. A verified `permission_denied` of the compressed form (§10 downgrade:
 *    the device did not take what it advertised) clears the cached feature
 *    and sends the playlist once more, plain, in a new envelope.
 * 4. A player refusal (`playlist_invalid`) of a playlist over the FF1's
 *    sizes is `playlist_too_large`; any other refusal `display_rejected`.
 *
 * Every request of one cast shares one relay connection per channel
 * (control/relay-session.ts), closed when the cast ends: the status read pins
 * the FF1, so the cast after it goes to the FF1 alone, with two chunks in
 * flight, instead of to every peer on the channel one chunk at a time. A cast
 * that crosses the relay in several chunks therefore reads the status on its
 * connection even when the grant holds the answer (pinFF1).
 */
async function displayWithGrant(options: DisplayDp1PlaylistOptions, session: DisplayGrantSession, stillWanted: () => void): Promise<void> {
  const relays = new RelaySession();
  try {
    await displayOnRelays(options, session, stillWanted, relays);
  } finally {
    relays.close();
  }
}

async function displayOnRelays(options: DisplayDp1PlaylistOptions, session: DisplayGrantSession, stillWanted: () => void, relays: RelaySession): Promise<void> {
  const measured = measurePlaylist(options.playlist);
  let known = measured.bytes >= compressFromBytes ? await knownCapabilities(options, session, stillWanted, relays) : undefined;
  let plan = await planCast(measured, known?.capabilities);
  if (plan.kind === "send" && known?.cached === true && spansRelayChunks(plan.req)) {
    await pinFF1(options, session, stillWanted, relays);
  }
  if (plan.kind === "too_large" && known?.cached === true) {
    // A re-read that cannot tell leaves the cached values standing: the FF1
    // did advertise them, and they still say what it last played.
    const fresh = await readCapabilitiesFresh(options, session, stillWanted, relays);
    if (fresh.capabilities !== undefined) {
      known = fresh;
      plan = await planCast(measured, known.capabilities);
    }
  }
  if (plan.kind === "too_large") {
    // Too large only for the plain form, because the read that would have
    // allowed compression failed: report that failure, not a size the FF1
    // may well take. An unanswered read stays an UnansweredError, so a page
    // that was hidden sends again when the visitor returns.
    if (known?.capabilities === undefined && known?.failure !== undefined) {
      throw known.failure;
    }
    throw new DisplayError(plan.message, "playlist_too_large");
  }
  const send = (req: Record<string, unknown>): Promise<GrantReply> =>
    sendGrantCommand(session, "displayPlaylist", req, options.timeoutMs ?? castDeadline(req), options.socketFactory, stillWanted, relays);
  let reply = await send(plan.req);
  if (plan.compressed && !reply.claims.ok && reply.claims.code === "permission_denied") {
    const limits = known?.capabilities?.limits;
    await cacheCapabilities(reply, limits === undefined ? { features: [] } : { features: [], limits });
    const plain = plainRequest(measured.playlist);
    if (!fitsSealed(plain)) {
      throw new DisplayError(`the playlist is too large to send to this Art Computer without compression`, "playlist_too_large");
    }
    reply = await send(plain);
  } else if (plan.compressed && !reply.claims.ok && reply.claims.code === "command_failed" && inlineGzipRefused(reply.claims.res)) {
    // The FF1 took the form but not this value: it inflates less than the
    // read said (a reboot before its player reported, or older firmware).
    // A verified refusal is a known outcome, so read it again and send once
    // more in whatever form that read allows.
    known = await readCapabilitiesFresh(options, session, stillWanted, relays);
    const again = await planCast(measured, known.capabilities);
    if (again.kind === "too_large") {
      throw known.capabilities === undefined && known.failure !== undefined ? known.failure : new DisplayError(again.message, "playlist_too_large");
    }
    reply = await send(again.req);
  }
  if (!reply.claims.ok) {
    return refuse(reply, "displayPlaylist");
  }
  if (replyOk(reply.claims.res) === false) {
    // Judged by size only against sizes a read reported: after a failed
    // read, a refusal of a large playlist may be about anything else.
    if (known?.capabilities !== undefined && playlistInvalid(reply.claims.res) && refusedForSize(measured, known.capabilities.limits)) {
      throw new DisplayError("the Art Computer refused the playlist as too large", "playlist_too_large");
    }
    if (playerUnavailable(reply.claims.res)) {
      throw new DisplayError("the Art Computer's player could not take the playlist; try again", "display_failed");
    }
    throw new DisplayError("FF1 rejected display request", "display_rejected");
  }
}

/**
 * An FF1's answer to a display request that is not a verdict on the
 * playlist: a nested `error` other than a verdict (below) means the player
 * could not be reached or its result is unknown, and a retry can succeed. A
 * refusal of the playlist itself has no `error` key. This is the web
 * player's contract, which the native player keeps
 * (`playercontrol/native.go` `displayRefusal`), so both paths read it.
 */
function playerUnavailable(res: unknown): boolean {
  const message = isRecord(res) ? res["message"] : undefined;
  return isRecord(message) && typeof message["error"] === "string" && !verdictErrors.has(message["error"]);
}

/**
 * Nested `error` values that are a verdict on the playlist, not a passing
 * failure: the content policy's, and feral-controld's own refusals, which the
 * relayer path nests the same way (`mediator.go`).
 */
const verdictErrors = new Set(["contentBlocked", "playlistInvalid", "sourceUnreachable"]);

/**
 * What is known of the FF1's cast forms. `capabilities` is absent when a read
 * could not tell, and the cast goes plain; `failure` is then why, the error
 * to report if the playlist does not fit plain.
 */
type KnownCapabilities = { capabilities?: DeviceCapabilities; cached: boolean; failure?: Error };

/** The grant's cached capabilities while they hold, else a fresh read. */
async function knownCapabilities(options: DisplayDp1PlaylistOptions, session: DisplayGrantSession, stillWanted: () => void, relays: RelaySession): Promise<KnownCapabilities> {
  const record = await readStoredDisplayGrant(currentOrigin());
  const cached = record?.ctl === session.ctl ? storedCapabilities(record.capabilities) : undefined;
  if (cached !== undefined && capabilitiesHold(cached, Date.now())) {
    const capabilities: DeviceCapabilities = cached.limits === undefined ? { features: cached.features } : { features: cached.features, limits: cached.limits };
    return { capabilities, cached: true };
  }
  return readCapabilitiesFresh(options, session, stillWanted, relays);
}

/**
 * The cached read as this release writes it, or undefined: a record another
 * release wrote in some other shape is read again rather than trusted.
 */
function storedCapabilities(value: unknown): StoredCapabilities | undefined {
  if (!isRecord(value) || typeof value["readAt"] !== "string") {
    return undefined;
  }
  const { features, limits } = readCapabilities(value);
  if (!Array.isArray(value["features"])) {
    return undefined;
  }
  return limits === undefined ? { features, readAt: value["readAt"] } : { features, limits, readAt: value["readAt"] };
}

/**
 * A read that found compression holds until the site pairs again: if it
 * turns wrong, the FF1 refuses and the cast goes plain at once. A read that
 * found none is asked again after a day.
 */
function capabilitiesHold(cached: StoredCapabilities, now: number): boolean {
  if (cached.features.includes(featureDp1CallGz)) {
    return true;
  }
  const readAt = Date.parse(cached.readAt);
  return Number.isFinite(readAt) && readAt <= now && now - readAt < noCompressionRecheckMs;
}


/**
 * Reads the FF1's capabilities with one `getDeviceStatus` and caches them on
 * the grant. The read only decides how the playlist is sent, so it never
 * stops a cast that could go plain:
 *
 * - FF OS that does not let a display grant read status (3.0.0:
 *   `permission_denied`) has none; that is kept for a day, as is a reply
 *   that lists none (3.0.1 answers with `screenRotation` only).
 * - A read with no verified reply, or refused any other way, leaves them
 *   unknown and kept nowhere: the cast goes plain. That includes
 *   `command_failed`, which is how the FF1's storm gate refuses a status
 *   read when the budget all display grants share is spent
 *   (`res.error: "rate_limited"`), as well as `rate_limited`,
 *   `internal_error` and `replay`. A status read changes nothing on the FF1,
 *   so the cast after it is never a second copy of anything. After `replay`
 *   the counter jumps first (§14.4), as for any request.
 * - What would stop the cast too stops it here: no grant, a grant the FF1
 *   revoked or let expire (deleted), a pairing another tab replaced, or an
 *   unverified "unknown controller" from the channel.
 */
async function readCapabilitiesFresh(options: DisplayDp1PlaylistOptions, session: DisplayGrantSession, stillWanted: () => void, relays: RelaySession): Promise<KnownCapabilities> {
  const timeoutMs = Math.min(options.timeoutMs ?? capabilitiesTimeoutMs, capabilitiesTimeoutMs);
  let reply: GrantReply;
  try {
    reply = await sendGrantCommand(session, "getDeviceStatus", {}, timeoutMs, options.socketFactory, stillWanted, relays);
  } catch (error) {
    if (error instanceof UnansweredError) {
      return { cached: false, failure: error };
    }
    throw error;
  }
  const { claims } = reply;
  if (claims.ok) {
    const capabilities = readCapabilities(claims.res);
    await cacheCapabilities(reply, capabilities);
    return { capabilities, cached: false };
  }
  if (claims.code === "permission_denied") {
    const capabilities: DeviceCapabilities = { features: [] };
    await cacheCapabilities(reply, capabilities);
    return { capabilities, cached: false };
  }
  if (claims.code === "access_revoked" || claims.code === "expired") {
    return refuse(reply, "getDeviceStatus");
  }
  if (claims.code === "replay") {
    await reserveCounter(reply.origin, replayCounterJump, reply.record.ctl);
    return { cached: false, failure: new DisplayError("the FF1 reported a replayed request", "display_failed") };
  }
  return { cached: false, failure: new DisplayError(`the FF1 refused the status request (${claims.code ?? "unknown"})`, "display_failed") };
}

/**
 * Pins the FF1 on the cast's relay connection with one `getDeviceStatus`,
 * before a cast that would otherwise fan out every chunk to every peer on the
 * channel. Any verified reply pins, a refusal included. The reply only pins:
 * the cached capabilities and the plan made from them stand, so a downgrade
 * the grant recorded is not undone by what the FF1 advertises. A read with no
 * answer leaves the cast to fan out, as before. A `replay` moves the counter,
 * as for any request (§14.4), so the cast after it seals fresh.
 */
async function pinFF1(options: DisplayDp1PlaylistOptions, session: DisplayGrantSession, stillWanted: () => void, relays: RelaySession): Promise<void> {
  const timeoutMs = Math.min(options.timeoutMs ?? capabilitiesTimeoutMs, capabilitiesTimeoutMs);
  let reply: GrantReply;
  try {
    reply = await sendGrantCommand(session, "getDeviceStatus", {}, timeoutMs, options.socketFactory, stillWanted, relays);
  } catch (error) {
    if (error instanceof UnansweredError) {
      return;
    }
    throw error;
  }
  if (!reply.claims.ok && reply.claims.code === "replay") {
    await reserveCounter(reply.origin, replayCounterJump, reply.record.ctl);
  }
}

/** Best effort: a cache that cannot be written costs one more status read next time. */
async function cacheCapabilities({ origin, record }: GrantReply, capabilities: DeviceCapabilities): Promise<void> {
  try {
    await storeCapabilities(origin, record.ctl, { ...capabilities, readAt: new Date().toISOString() });
  } catch {
    // Nothing to do: the cast does not depend on the cache.
  }
}

/** The native player's refusal of the document itself (`playercontrol/native.go` `displayRefusal`: no `error` key). */
function playlistInvalid(res: unknown): boolean {
  const message = isRecord(res) ? res["message"] : undefined;
  return isRecord(message) && message["code"] === "playlist_invalid";
}

/** feral-controld's refusal of a `dp1_call_gz` value (`dp1.ErrInlineGzip`, carried as `command_failed` `failed`). */
function inlineGzipRefused(res: unknown): boolean {
  return isRecord(res) && typeof res["message"] === "string" && res["message"].includes("invalid dp1_call_gz");
}

/** Reads the paired Art Computer's screen rotation over relay v2. */
export async function getDeviceStatus(options: GetDeviceStatusOptions): Promise<DisplayDeviceStatus> {
  if (options.session.kind !== "displayGrant") {
    throw new DisplayError("reading status requires a relay v2 display grant", "device_unsupported");
  }
  const result = await runDisplayGrantCommand(options.session, "getDeviceStatus", {}, options.timeoutMs ?? defaultTimeoutMs, options.socketFactory);
  const screenRotation = (result as { screenRotation?: unknown } | null | undefined)?.screenRotation;
  switch (screenRotation) {
    case "landscape":
    case "portrait":
    case "landscapeReverse":
    case "portraitReverse":
      return { screenRotation };
    default:
      throw new DisplayError("FF1 returned an invalid screen rotation", "display_failed");
  }
}

type GrantCommand = "displayPlaylist" | "getDeviceStatus";

/** A verified FF1 reply, with the grant it was sent under. */
type GrantReply = { claims: ReplyClaims; origin: string; record: StoredDisplayGrant };

function requestNameOf(command: GrantCommand): string {
  return command === "displayPlaylist" ? "display request" : "status request";
}

/** Sends one command under the stored grant and returns `res` of a verified `ok` reply; a verified refusal throws the error it means. */
async function runDisplayGrantCommand(
  session: DisplayGrantSession,
  command: GrantCommand,
  req: Record<string, unknown>,
  timeoutMs: number,
  socketFactory: SocketFactory | undefined,
  /** Runs once the relay connection is up, just before the request is sealed; a throw sends nothing and takes no counter. */
  stillWanted: () => void = () => undefined
): Promise<unknown> {
  const reply = await sendGrantCommand(session, command, req, timeoutMs, socketFactory, stillWanted);
  if (reply.claims.ok) {
    return reply.claims.res;
  }
  return refuse(reply, command);
}

/**
 * Sends one command under the stored grant and returns the FF1's verified
 * reply, refusal or not. Throws when no verified reply arrived.
 */
async function sendGrantCommand(
  session: DisplayGrantSession,
  command: GrantCommand,
  req: Record<string, unknown>,
  timeoutMs: number,
  socketFactory: SocketFactory | undefined,
  stillWanted: () => void,
  relays?: RelaySession
): Promise<GrantReply> {
  const requestName = requestNameOf(command);
  const origin = currentOrigin();
  const record = await readStoredDisplayGrant(origin);
  if (record === undefined) {
    throw new DisplayError("no display grant is stored for this site", "session_rejected");
  }
  if (grantExpired(record)) {
    await deleteStoredDisplayGrant(origin, record.ctl);
    throw new DisplayError("the display grant has expired", "session_rejected");
  }
  // A stale page must not send commands to the FF1 another tab has
  // paired with since, and the newer
  // grant is left alone (not session_rejected, which would clear it).
  if (record.ctl !== session.ctl || record.deviceId !== session.deviceId) {
    throw new DisplayError(pairingReplacedMessage, "display_failed");
  }
  const reserve = async (): Promise<number> => {
    stillWanted();
    const reserved = await reserveCounter(origin, 1, record.ctl);
    if (reserved === undefined) {
      // Gone, or replaced by another tab's pairing: this grant is stale.
      // The next display request re-reads the store and casts with the current one.
      throw new DisplayError("the display grant was replaced; try again", "display_failed");
    }
    return reserved.ctr;
  };
  const outcome = await sendCommand(record, command, req, reserve, timeoutMs, socketFactory, relays);
  if (outcome.kind === "failed") {
    if (outcome.unrecognized) {
      throw new DisplayError("the FF1 no longer recognizes this site's pairing", "device_unrecognized");
    }
    if (outcome.error instanceof RelayConnectError) {
      // The relay refused or dropped the connection before hello. Browsers
      // see no status, and the usual cause is the relay's per-address cap
      // (429 capacity / rate limited) when many tabs cast at once.
      throw new UnansweredError(tooManyCastsMessage);
    }
    if (outcome.error instanceof RelayUndeliveredError) {
      throw new UnansweredError("the FF1 is offline");
    }
    throw new UnansweredError(`${requestName} failed: ${outcome.error.message}`);
  }
  return { claims: outcome.claims, origin, record };
}

/** Turns a verified refusal into the error it means, deleting the grant or moving its counter where the code says to. */
async function refuse({ claims, origin, record }: GrantReply, command: GrantCommand): Promise<never> {
  const requestName = requestNameOf(command);
  switch (claims.code) {
    case "permission_denied":
      if (command === "getDeviceStatus") {
        throw new DisplayError("this Art Computer does not allow browser status queries", "device_unsupported");
      }
      throw new DisplayError(`FF1 rejected ${requestName}`, "display_rejected");
    case "command_failed":
      throw new DisplayError(`FF1 rejected ${requestName}`, "display_rejected");
    case "access_revoked":
    case "expired":
      await deleteStoredDisplayGrant(origin, record.ctl);
      throw new DisplayError("the display grant was revoked", "session_rejected");
    case "replay":
      // The same bytes may have reached the FF1 twice (§14.4): an unknown
      // outcome, never resent. Jump past the counters it may have seen.
      await reserveCounter(origin, replayCounterJump, record.ctl);
      throw new DisplayError("the FF1 reported a replayed request", "display_failed");
    default:
      throw new DisplayError(`the FF1 refused the ${requestName} (${claims.code ?? "unknown"})`, "display_failed");
  }
}

/**
 * The legacy relayer's answer to a cast for a topic with no device socket:
 * `400 {"error":{"id":1003}}`. An FF1 that moved to FF OS with display grants
 * (the topic is inert there) and an old FF1 that is powered off look the same.
 */
const relayerNoDeviceErrorId = 1003;

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json() as unknown;
  } catch {
    // Never surface the parse error: a SyntaxError quotes the body.
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function relayerErrorId(body: unknown): unknown {
  return isRecord(body) && isRecord(body["error"]) ? body["error"]["id"] : undefined;
}

/** The FF1's reply to a display request is `{ok}` or `{message: {ok}}`, through the relayer and in a sealed reply alike. */
function replyOk(value: unknown): boolean | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value["ok"] === "boolean") {
    return value["ok"];
  }
  return "message" in value ? replyOk(value["message"]) : undefined;
}

/**
 * The 0.4 cast, for a session older firmware minted: one HTTPS POST to the
 * legacy relayer with the session token as bearer.
 */
async function castWithRelayerSession(
  options: DisplayDp1PlaylistOptions,
  session: RelayerSession,
  /** Runs immediately before every POST, the network retry included; a throw sends nothing. */
  stillWanted: () => void = () => undefined
): Promise<void> {
  const origin = currentOrigin();
  const stored = readStoredRelayerSession(origin);
  if (stored === undefined) {
    throw new DisplayError("no browser session is stored for this site", "session_rejected");
  }
  if (stored.sessionId !== session.sessionId) {
    throw new DisplayError(pairingReplacedMessage, "display_failed");
  }
  const relayerBaseUrl = stored.relayerBaseUrl ?? options.relayerBaseUrl;
  if (relayerBaseUrl === undefined || relayerBaseUrl.trim().length === 0) {
    throw new Error("relayer base URL is required");
  }
  const castUrl = new URL("/api/cast", new URL(relayerBaseUrl).toString().replace(/\/$/, ""));
  const fetcher = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const req = plainRequest(options.playlist);
  const castBody = JSON.stringify({ command: "displayPlaylist", request: req });
  if (!fitsLegacyRelayerFrame(castBody)) {
    // FF OS 2.0.x would read past its frame bound, reconnect, and never
    // answer: the visitor would wait out the deadline for nothing.
    throw new DisplayError("the playlist is too large for this Art Computer; updating it may help", "playlist_too_large");
  }
  // One deadline, as for a grant's cast, over the request, its retry and the
  // body read. Each step races it, so a fetch that ignores the abort signal
  // still cannot hold the cast past it.
  const controller = new AbortController();
  const timedOut = (): DisplayError => new UnansweredError("the relayer did not answer in time");
  const pastDeadline = (): boolean => controller.signal.aborted;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timedOut());
    }, options.timeoutMs ?? castDeadline(req));
  });
  deadline.catch(() => undefined);
  const beforeDeadline = <T>(step: Promise<T>): Promise<T> => Promise.race([step, deadline]);
  const init: RequestInit = {
    method: "POST",
    headers: { authorization: `Bearer ${stored.token}`, "content-type": "application/json" },
    body: castBody,
    signal: controller.signal
  };
  let response: Response;
  let body: unknown;
  try {
    try {
      stillWanted();
      response = await beforeDeadline(fetcher(castUrl, init));
    } catch (error) {
      if (pastDeadline()) {
        throw timedOut();
      }
      // A page returning to the foreground can lose its first request to a
      // network that is still waking up. One retry covers that; a second
      // failure is real. Re-sending is safe: the cast replaces what is showing.
      if (!(error instanceof TypeError)) {
        throw error;
      }
      try {
        stillWanted();
        response = await beforeDeadline(fetcher(castUrl, init));
      } catch (retryError) {
        if (retryError instanceof SupersededError) {
          throw retryError;
        }
        if (pastDeadline()) {
          throw timedOut();
        }
        throw new UnansweredError("the relayer is unreachable");
      }
    }
    if (response.status === 401 || response.status === 403) {
      removeStoredRelayerSession(origin, stored.sessionId);
      throw new DisplayError("browser session rejected", "session_rejected");
    }
    body = await beforeDeadline(readJson(response));
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 400 && relayerErrorId(body) === relayerNoDeviceErrorId) {
    // Never cleared here: an old FF1 that is only offline answers the same,
    // and its session still works once it is back. Only the visitor's
    // "Pair again?" clears it.
    throw new DisplayError(relayerUnreachableMessage, "device_unrecognized");
  }
  if (!response.ok) {
    throw new DisplayError(`display request failed: ${String(response.status)}`, "display_failed");
  }
  if (replyOk(body) === false) {
    if (playerUnavailable(body)) {
      throw new DisplayError("the Art Computer's player could not take the playlist; try again", "display_failed");
    }
    throw new DisplayError("FF1 rejected display request", "display_rejected");
  }
}

/**
 * Best-effort self-revoke of a grant with the keys in `record`, whether or
 * not it is still the stored one. A failed revoke is acceptable: the owner
 * can remove the row under Paired sites.
 */
export async function revokeDisplayGrant(record: StoredDisplayGrant, ctr: number, socketFactory?: SocketFactory): Promise<void> {
  try {
    await sendCommand(record, "revokeController", { ctl: record.ctl }, () => Promise.resolve(ctr), revokeTimeoutMs, socketFactory);
  } catch {
    // Nothing to report: the grant is being abandoned either way.
  }
}

/**
 * Unpairs this site from its Art Computer: sends a best-effort self-revoke
 * with the stored keys, then deletes the grant and keys. A relayer session is
 * only forgotten: the browser cannot revoke it, and it stays under Paired
 * sites until it expires or the owner removes it. The next display request
 * pairs again.
 */
export async function unpairArtComputer(options: { socketFactory?: SocketFactory } = {}): Promise<void> {
  const origin = currentOrigin();
  removeStoredRelayerSession(origin);
  const record = await readStoredDisplayGrant(origin);
  if (record === undefined) {
    return;
  }
  // The counter is reserved through the store while the record is still
  // there, so a cast in another tab cannot reuse it.
  const reserved = await reserveCounter(origin, 1, record.ctl);
  if (reserved !== undefined) {
    await revokeDisplayGrant(reserved, reserved.ctr, options.socketFactory);
  }
  await deleteStoredDisplayGrant(origin, record.ctl);
}
