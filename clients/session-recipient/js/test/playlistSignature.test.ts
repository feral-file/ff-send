import { createHash, createPublicKey, verify } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signedPlaylist } from "../src/playlistSignature.js";

type Entry = { alg: string; kid: string; ts: string; payload_hash: string; role: string; sig: string };

const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Checks `entry` over `canonical` with Node's own Ed25519, the key read back out of the did:key. */
function verifies(entry: Entry, canonical: string): boolean {
  let n = 0n;
  for (const char of entry.kid.slice("did:key:z".length)) {
    n = n * 58n + BigInt(alphabet.indexOf(char));
  }
  const multikey = Buffer.from(n.toString(16), "hex");
  expect(multikey.subarray(0, 2).toString("hex")).toBe("ed01");
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: multikey.subarray(2).toString("base64url") }, format: "jwk" });
  const digest = createHash("sha256").update(`${canonical}\n`).digest();
  return entry.payload_hash === `sha256:${digest.toString("hex")}` && verify(null, digest, key, Buffer.from(entry.sig, "base64url"));
}

function onlyEntry(document: Record<string, unknown>): Entry {
  const signatures = document["signatures"] as [Entry];
  expect(signatures).toHaveLength(1);
  return signatures[0];
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("signedPlaylist", () => {
  it("adds one curator signature over the canonical document", async () => {
    // Capitals sort before lower case and é last, in every locale (RFC 8785).
    const playlist = { title: "é", items: [{ b: 1, a: 0.5 }], Zeta: true, "é": null, dropped: undefined };
    const signed = await signedPlaylist(playlist);
    const entry = onlyEntry(signed);
    expect(entry).toMatchObject({ alg: "ed25519", role: "curator" });
    expect(entry.ts).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(verifies(entry, '{"Zeta":true,"items":[{"a":0.5,"b":1}],"title":"é","é":null}')).toBe(true);
    expect(playlist).not.toHaveProperty("signatures");
  });

  it.each([{ signatures: [] }, { signature: "" }, { signature: null }])("signs a document whose signature is empty: %j", async (empty) => {
    const signed = await signedPlaylist({ title: "t", ...empty });
    expect(signed).not.toHaveProperty("signature");
    expect(verifies(onlyEntry(signed), '{"title":"t"}')).toBe(true);
  });

  it("uses a new key for every document", async () => {
    const [a, b] = await Promise.all([signedPlaylist({ title: "t" }), signedPlaylist({ title: "t" })]);
    expect(onlyEntry(a).kid).not.toBe(onlyEntry(b).kid);
  });

  it.each([
    ["a signature list", { title: "t", signatures: [{ role: "agent", sig: "x" }] }],
    ["a legacy signature", { title: "t", signature: "ed25519:00" }]
  ])("returns a document with %s untouched", async (_name, playlist) => {
    expect(await signedPlaylist(playlist)).toBe(playlist);
  });

  it("returns the document unsigned where the browser has no Ed25519", async () => {
    vi.spyOn(globalThis.crypto.subtle, "generateKey").mockRejectedValue(new DOMException("Unrecognized name.", "NotSupportedError"));
    const playlist = { title: "t" };
    expect(await signedPlaylist(playlist)).toBe(playlist);
  });
});
