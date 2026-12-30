import type { Dp1Playlist } from "./cast.js";
import { canonicalJson, type JsonValue } from "./canonicalJson.js";
import { base64UrlEncode, getCrypto, sha256 } from "./crypto.js";

/**
 * The playlist as it is sent. An Art Computer that checks signatures plays
 * only a document signed as `feed` or `curator` (DP-1 core §7.1), so one that
 * carries no signature is signed here as `curator`, with a key made for this
 * document and then forgotten. The signature shows the document arrived as
 * the page sent it; it does not say who the page is.
 *
 * A document that already carries a signature is returned untouched, valid or
 * not: it is someone's statement, not this library's to replace. (An Art
 * Computer that checks signatures refuses a displayed document whose only
 * signature is the legacy `signature` string.) So is any document where the browser has no Ed25519 (Chrome before 137, Firefox
 * before 129, Safari before 17), since an Art Computer that does not check
 * signatures still plays it.
 */
export async function signedPlaylist(playlist: Dp1Playlist): Promise<Dp1Playlist> {
  const { signature, signatures, ...payload } = JSON.parse(JSON.stringify(playlist)) as Record<string, JsonValue>;
  if ((typeof signature === "string" && signature !== "") || (Array.isArray(signatures) && signatures.length > 0)) {
    return playlist;
  }
  let keys: CryptoKeyPair;
  try {
    keys = await getCrypto().subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  } catch {
    return playlist;
  }
  const digest = await sha256(`${canonicalJson(payload)}\n`);
  const publicKey = new Uint8Array(await getCrypto().subtle.exportKey("raw", keys.publicKey));
  const sig = new Uint8Array(await getCrypto().subtle.sign("Ed25519", keys.privateKey, digest as BufferSource));
  return {
    ...payload,
    signatures: [
      {
        alg: "ed25519",
        kid: didKey(publicKey),
        ts: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
        payload_hash: `sha256:${hex(digest)}`,
        role: "curator",
        sig: base64UrlEncode(sig)
      }
    ]
  };
}

const base58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** `did:key` of an Ed25519 public key: base58btc of multicodec 0xed01 and the key. */
function didKey(publicKey: Uint8Array): string {
  // The prefix is never zero, so base58's leading-zero rule does not apply.
  let rest = BigInt(`0xed01${hex(publicKey)}`);
  let encoded = "";
  while (rest > 0n) {
    encoded = base58Alphabet.charAt(Number(rest % 58n)) + encoded;
    rest /= 58n;
  }
  return `did:key:z${encoded}`;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
