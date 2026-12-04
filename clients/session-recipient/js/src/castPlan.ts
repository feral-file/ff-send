import { MAX_ENVELOPE_COMPACT_BYTES } from "./control/codec.js";

/**
 * How one playlist travels to an Art Computer (feral-file/feral-file#3597),
 * from what the device advertises in its display-grant `getDeviceStatus`
 * reply (ff1-control-v1 §5.7, §11): the request forms it accepts
 * (`features`) and the playlist sizes it plays (`limits`). The rules are
 * ff-cli's (`src/utilities/control/cast-request.ts`) without its by-URL
 * route, which a display grant may not send (§5.7, the exact Play shape).
 *
 * Both members are unauthenticated hints in the device's eyes: it re-checks
 * everything, so a wrong value costs a refused cast, never a wrong one.
 */

/** The device accepts `dp1_call_gz` from a display grant (§10). */
export const featureDp1CallGz = "dp1_call_gz";

/**
 * What firmware that lists `dp1_call_gz` but advertises no `inlineBytes`
 * inflates (§10). An advertised `inlineBytes` replaces it, larger or smaller.
 */
export const defaultInflateCapBytes = 2_359_296;

/** Documents under this size go plain, with no status read: compression would save less than the read costs. */
export const compressFromBytes = 16 * 1024;

/**
 * The player caps of FF OS before feral-file#3597 step 3 (§11), the
 * firmware that refuses large playlists without advertising `limits`. Used
 * only to read a device's `playlist_invalid` refusal as "too large".
 */
const unadvertisedPlayerLimits = { playlistItems: 4096, playlistBytes: 1_048_576 } as const;

/**
 * What a sealed request adds beyond its `req`: claims, protected headers and
 * the tag. The request is base64url-encoded twice (JWS, then JWE), so the
 * compact is about 16/9 of the plaintext (§10); this is the allowance on
 * top. `sealRequest` still refuses an oversize compact exactly; this only
 * picks the form, so it errs toward "does not fit".
 */
const sealedOverheadBytes = 4096;

/**
 * The largest frame the FF1 reads from the legacy relayer (feral-controld
 * `relayer.MAX_MESSAGE_BYTES`); it reconnects on a larger one, so the cast
 * pairs, sends and never displays.
 */
export const legacyRelayerFrameBytes = 4 * 1024 * 1024;

/**
 * What the legacy relayer wraps around the posted `{command, request}` on
 * its way to the FF1 (`messageID`, `type`), with room to spare.
 */
const legacyRelayerWrapperBytes = 1024;

const intentNowDisplay = { action: "now_display" } as const;

/** The playlist sizes a device advertises (§11 `control.limits`). */
export type DeviceLimits = {
  playlistItems?: number;
  playlistBytes?: number;
  inlineBytes?: number;
};

/** What one verified status says about the cast forms. */
export type DeviceCapabilities = {
  features: string[];
  limits?: DeviceLimits;
};

/** A playlist measured once, as it will be sent. */
export type MeasuredPlaylist = {
  playlist: Record<string, unknown>;
  /** The document's compact JSON. */
  text: string;
  /** Its UTF-8 size. */
  bytes: number;
  items: number;
};

export type CastPlan =
  | { kind: "send"; req: Record<string, unknown>; compressed: boolean }
  | { kind: "too_large"; message: string };

const encoder = new TextEncoder();

export function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

export function measurePlaylist(playlist: Record<string, unknown>): MeasuredPlaylist {
  const text = JSON.stringify(playlist);
  const items = playlist["items"];
  return { playlist, text, bytes: utf8Bytes(text), items: Array.isArray(items) ? items.length : 0 };
}

/**
 * Reads `features` and `limits` from a display grant's verified
 * `getDeviceStatus` result. Unknown feature names are kept and ignored; a
 * limit that is not a positive integer is dropped, so it means "no check"
 * rather than a refusal.
 */
export function readCapabilities(res: unknown): DeviceCapabilities {
  const body = isRecord(res) ? res : {};
  const features = Array.isArray(body["features"]) ? body["features"].filter((name): name is string => typeof name === "string") : [];
  const limits = readLimits(body["limits"]);
  return limits === undefined ? { features } : { features, limits };
}

function readLimits(value: unknown): DeviceLimits | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const limits: DeviceLimits = {};
  for (const key of ["playlistItems", "playlistBytes", "inlineBytes"] as const) {
    const n = value[key];
    if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) {
      limits[key] = n;
    }
  }
  return Object.keys(limits).length > 0 ? limits : undefined;
}

/** The request every firmware accepts, and the one resent after a refused compressed request (§10 downgrade). */
export function plainRequest(playlist: Record<string, unknown>): Record<string, unknown> {
  return { intent: intentNowDisplay, dp1_call: playlist };
}

/** Whether a request should fit the sealed envelope once encrypted. */
export function fitsSealed(req: Record<string, unknown>): boolean {
  return Math.ceil((utf8Bytes(JSON.stringify(req)) * 16) / 9) + sealedOverheadBytes <= MAX_ENVELOPE_COMPACT_BYTES;
}

/**
 * The relay v2 chunk size (control/relay-client.ts CHUNK_SIZE): a request
 * sealed larger than this crosses the relay in several frames.
 */
const relayChunkBytes = 32_768;

/**
 * Whether a request, once sealed, crosses relay v2 in more than one frame:
 * the cast worth sending only to the FF1, over a connection a status read
 * has already pinned. Errs toward "more than one", like fitsSealed.
 */
export function spansRelayChunks(req: Record<string, unknown>): boolean {
  return Math.ceil((utf8Bytes(JSON.stringify(req)) * 16) / 9) + sealedOverheadBytes > relayChunkBytes;
}

/** Whether a relayer session's `/api/cast` body reaches an FF1 on FF OS 2.0.x in one frame. */
export function fitsLegacyRelayerFrame(body: string): boolean {
  return utf8Bytes(body) + legacyRelayerWrapperBytes <= legacyRelayerFrameBytes;
}

/**
 * Decides how a playlist travels: refused locally when it is over an
 * advertised limit; compressed when the device lists the feature, the
 * browser can compress, and the result is shorter and fits; else plain when
 * that fits the sealed envelope; else refused as too large to send.
 * `capabilities` undefined means none were read: plain, as before 0.7.0.
 */
export async function planCast(measured: MeasuredPlaylist, capabilities: DeviceCapabilities | undefined): Promise<CastPlan> {
  const overLimit = overLimits(measured, capabilities?.limits);
  if (overLimit !== undefined) {
    return { kind: "too_large", message: overLimit };
  }
  if (capabilities?.features.includes(featureDp1CallGz) === true && measured.bytes >= compressFromBytes) {
    const req = await compressedRequest(measured, capabilities.limits);
    if (req !== undefined) {
      return { kind: "send", req, compressed: true };
    }
  }
  const plain = plainRequest(measured.playlist);
  if (fitsSealed(plain)) {
    return { kind: "send", req: plain, compressed: false };
  }
  return { kind: "too_large", message: `the playlist is ${formatBytes(measured.bytes)}, too large to send to this Art Computer` };
}

function overLimits(measured: MeasuredPlaylist, limits: DeviceLimits | undefined): string | undefined {
  if (limits?.playlistItems !== undefined && measured.items > limits.playlistItems) {
    return `the playlist has ${String(measured.items)} works; this Art Computer plays at most ${String(limits.playlistItems)}`;
  }
  if (limits?.playlistBytes !== undefined && measured.bytes > limits.playlistBytes) {
    return `the playlist is ${formatBytes(measured.bytes)}; this Art Computer plays playlists up to ${formatBytes(limits.playlistBytes)}`;
  }
  return undefined;
}

/**
 * Whether a device's `playlist_invalid` refusal is about size: the playlist
 * is over the device's advertised limits, or, when it advertises none, over
 * the player caps of the firmware that refuses without advertising them.
 * The refusal itself does not say why (feral-controld drops the player's
 * reason on the way to a controller).
 */
export function refusedForSize(measured: MeasuredPlaylist, limits: DeviceLimits | undefined): boolean {
  return overLimits(measured, limits ?? unadvertisedPlayerLimits) !== undefined;
}

/**
 * The `dp1_call_gz` request (§10): standard padded base64 of the gzip of the
 * exact document JSON. Undefined when the document is over the inflate cap,
 * the browser has no `CompressionStream`, compressing fails, or the result
 * is not shorter than the plain JSON or does not fit the sealed envelope.
 */
async function compressedRequest(measured: MeasuredPlaylist, limits: DeviceLimits | undefined): Promise<Record<string, unknown> | undefined> {
  if (measured.bytes > (limits?.inlineBytes ?? defaultInflateCapBytes)) {
    return undefined;
  }
  const gz = await gzipBase64(measured.text);
  // Base64 is ASCII, so its length is its size in bytes.
  if (gz === undefined || gz.length >= measured.bytes) {
    return undefined;
  }
  const req = { intent: intentNowDisplay, dp1_call_gz: gz };
  return fitsSealed(req) ? req : undefined;
}

type OptionalCompressionGlobals = {
  CompressionStream?: typeof CompressionStream;
};

/** Gzips `text` with the browser's `CompressionStream` and returns standard padded base64; undefined where it is missing or fails. */
export async function gzipBase64(text: string): Promise<string | undefined> {
  const Compression = (globalThis as unknown as OptionalCompressionGlobals).CompressionStream;
  if (Compression === undefined) {
    return undefined;
  }
  try {
    const stream = new Blob([text]).stream().pipeThrough(new Compression("gzip"));
    return base64(new Uint8Array(await new Response(stream).arrayBuffer()));
  } catch {
    return undefined;
  }
}

function base64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const step = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += step) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, offset + step)));
  }
  return btoa(parts.join(""));
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${String(Math.ceil(bytes / 1024))} KB`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
