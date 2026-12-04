import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  compressFromBytes,
  defaultInflateCapBytes,
  fitsLegacyRelayerFrame,
  fitsSealed,
  legacyRelayerFrameBytes,
  measurePlaylist,
  planCast,
  readCapabilities,
  refusedForSize,
  spansRelayChunks,
  type CastPlan
} from "../src/castPlan.js";

const gz = { features: ["dp1_call_gz"] };

/** A playlist of `count` items, about 140 bytes each, that compresses well. */
function playlistOf(count: number, source = (index: number) => `https://art.example/${String(index)}/${"x".repeat(100)}`): Record<string, unknown> {
  return { dpVersion: "1.0.0", title: "plan", items: Array.from({ length: count }, (_, index) => ({ id: String(index), source: source(index) })) };
}

/**
 * The same shape with random printable sources (about 6.5 bits a character),
 * which gzip cannot shrink by the quarter base64 adds back.
 */
function incompressible(count: number): Record<string, unknown> {
  const printable = Array.from({ length: 0x7f - 0x20 }, (_, index) => String.fromCharCode(0x20 + index)).filter((char) => char !== '"' && char !== "\\");
  return playlistOf(count, () => [...randomBytes(400)].map((byte) => printable[byte % printable.length]).join(""));
}

function sent(plan: CastPlan): Record<string, unknown> {
  if (plan.kind !== "send") {
    throw new Error(`expected a request, got ${plan.message}`);
  }
  return plan.req;
}

function inflate(req: Record<string, unknown>): string {
  return gunzipSync(Buffer.from(req["dp1_call_gz"] as string, "base64")).toString("utf8");
}

describe("readCapabilities", () => {
  it("reads an absent or malformed status as no features and no limits", () => {
    expect(readCapabilities(undefined)).toEqual({ features: [] });
    expect(readCapabilities({ screenRotation: "landscape" })).toEqual({ features: [] });
    expect(readCapabilities({ features: "dp1_call_gz", limits: [4096] })).toEqual({ features: [] });
  });

  it("keeps unknown feature names and only positive integer limits", () => {
    expect(
      readCapabilities({
        screenRotation: "portrait",
        features: ["dp1_call_gz", "something_new", 3],
        limits: { playlistItems: 10000, playlistBytes: -1, inlineBytes: 1.5, other: 7 }
      })
    ).toEqual({ features: ["dp1_call_gz", "something_new"], limits: { playlistItems: 10000 } });
  });

  it("drops a limits object with no usable member", () => {
    expect(readCapabilities({ features: [], limits: { playlistItems: 0 } })).toEqual({ features: [] });
  });
});

describe("planCast", () => {
  it("sends plain when no capabilities were read", async () => {
    const playlist = playlistOf(400);
    expect(sent(await planCast(measurePlaylist(playlist), undefined))).toEqual({ intent: { action: "now_display" }, dp1_call: playlist });
  });

  it("compresses a playlist of 16 KiB or more when the FF1 lists the feature, to exactly the document's JSON", async () => {
    const measured = measurePlaylist(playlistOf(400));
    expect(measured.bytes).toBeGreaterThanOrEqual(compressFromBytes);
    const req = sent(await planCast(measured, gz));
    expect(Object.keys(req).sort()).toEqual(["dp1_call_gz", "intent"]);
    expect(req["intent"]).toEqual({ action: "now_display" });
    expect(req["dp1_call_gz"]).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(inflate(req)).toBe(measured.text);
  });

  it("sends a playlist under 16 KiB plain even when the FF1 compresses", async () => {
    const measured = measurePlaylist(playlistOf(20));
    expect(measured.bytes).toBeLessThan(compressFromBytes);
    expect(sent(await planCast(measured, gz))).toHaveProperty("dp1_call");
  });

  it("sends plain where gzip does not make the request shorter", async () => {
    expect(sent(await planCast(measurePlaylist(incompressible(200)), gz))).toHaveProperty("dp1_call");
  });

  it("sends plain in a browser without CompressionStream", async () => {
    const original = globalThis.CompressionStream;
    Reflect.deleteProperty(globalThis, "CompressionStream");
    try {
      expect(sent(await planCast(measurePlaylist(playlistOf(400)), gz))).toHaveProperty("dp1_call");
    } finally {
      globalThis.CompressionStream = original;
    }
  });

  it("compresses only up to the advertised inlineBytes, or the default inflate cap when none is advertised", async () => {
    const measured = measurePlaylist(playlistOf(400));
    expect(sent(await planCast(measured, { ...gz, limits: { inlineBytes: measured.bytes } }))).toHaveProperty("dp1_call_gz");
    expect(sent(await planCast(measured, { ...gz, limits: { inlineBytes: measured.bytes - 1 } }))).toHaveProperty("dp1_call");
    const overDefault = measurePlaylist(playlistOf(Math.ceil(defaultInflateCapBytes / 120)));
    expect(overDefault.bytes).toBeGreaterThan(defaultInflateCapBytes);
    expect(await planCast(overDefault, gz)).toMatchObject({ kind: "too_large" });
    expect(sent(await planCast(overDefault, { ...gz, limits: { inlineBytes: 16 * 1024 * 1024 } }))).toHaveProperty("dp1_call_gz");
  });

  it("refuses a playlist over the advertised item or byte limit before choosing a form", async () => {
    const measured = measurePlaylist(playlistOf(400));
    expect(await planCast(measured, { ...gz, limits: { playlistItems: 399 } })).toEqual({
      kind: "too_large",
      message: "the playlist has 400 works; this Art Computer plays at most 399"
    });
    expect(await planCast(measured, { features: [], limits: { playlistBytes: measured.bytes - 1 } })).toMatchObject({ kind: "too_large" });
    expect(sent(await planCast(measured, { ...gz, limits: { playlistItems: 400, playlistBytes: measured.bytes } }))).toHaveProperty("dp1_call_gz");
  });

  it("refuses a playlist neither form fits in the sealed envelope", async () => {
    const huge = measurePlaylist(playlistOf(20_000));
    expect(fitsSealed({ dp1_call: huge.playlist })).toBe(false);
    expect(await planCast(huge, { features: [] })).toMatchObject({ kind: "too_large" });
    expect(await planCast(huge, undefined)).toMatchObject({ kind: "too_large" });
  });
});

describe("size checks", () => {
  it("bounds a relayer session's cast body by the FF1's 4 MiB frame, less the relayer's wrapper", () => {
    expect(fitsLegacyRelayerFrame("x".repeat(legacyRelayerFrameBytes - 1024))).toBe(true);
    expect(fitsLegacyRelayerFrame("x".repeat(legacyRelayerFrameBytes - 1023))).toBe(false);
  });

  it("reads a request as several relay chunks once its sealed estimate passes 32 KiB", () => {
    // 16/9 of the request plus 4 KiB: about 16 KiB of request fills one chunk.
    const request = (bytes: number) => ({ dp1_call: "x".repeat(bytes - JSON.stringify({ dp1_call: "" }).length) });
    expect(spansRelayChunks(request(16_128))).toBe(false);
    expect(spansRelayChunks(request(16_130))).toBe(true);
  });

  it("counts UTF-8 bytes, not UTF-16 units", () => {
    expect(fitsLegacyRelayerFrame("é".repeat((legacyRelayerFrameBytes - 1024) / 2))).toBe(true);
    expect(fitsLegacyRelayerFrame("é".repeat((legacyRelayerFrameBytes - 1024) / 2 + 1))).toBe(false);
  });

  it("reads a player refusal as one of size only past the FF1's sizes, or the unadvertised caps of the firmware before them", () => {
    const small = measurePlaylist(playlistOf(10));
    const manyItems = measurePlaylist(playlistOf(4097, (index) => String(index)));
    expect(refusedForSize(small, undefined)).toBe(false);
    expect(refusedForSize(manyItems, undefined)).toBe(true);
    expect(refusedForSize(manyItems, { playlistItems: 10_000 })).toBe(false);
    expect(refusedForSize(small, { playlistItems: 9 })).toBe(true);
  });
});

afterEach(() => {
  expect(globalThis.CompressionStream).toBeDefined();
});
