import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { displayDp1Playlist, getDeviceStatus, unpairArtComputer } from "../src/cast.js";
import { ephemeralBrowserSessionStorageKey, type DisplayGrantSession, type RelayerSession } from "../src/client.js";
import { installLocalStorage, uninstallLocalStorage } from "./localStorage.js";
import { thumbprint } from "../src/control/jwk.js";
import type { SocketFactory } from "../src/control/relay-client.js";
import type { DisplayError } from "../src/errors.js";
import { readStoredDisplayGrant, replaceStoredDisplayGrant, type StoredCapabilities, type StoredDisplayGrant } from "../src/grantStore.js";
import { FakeFF1, type FakeAnswer, type Jwk } from "./control-device.js";
import { captureError, requestUrl } from "./fakeBroker.js";
import { fakeRelay, type FakePeer, type FakeSocket } from "./fakeRelay.js";
import { FakeVisibility } from "./fakeVisibility.js";
import { fixtureDevice } from "./fixtures.js";
import { deviceOnRelay, plainOnlyCapabilities, resetIndexedDb, seedGrant } from "./grants.js";

const testOrigin = "https://nft.example";
const playlist = { dpVersion: "1.0.0", title: "cast", items: [] };

/** An unsigned playlist as it is sent: the same document plus one signature. */
function signedForm(document: Record<string, unknown>): Record<string, unknown> {
  return { ...document, signatures: [expect.objectContaining({ role: "curator" })] };
}

beforeEach(() => {
  resetIndexedDb();
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: testOrigin } });
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "location");
});

/** The session the page holds; `seeded` points it at the grant it writes. */
const session: DisplayGrantSession = { kind: "displayGrant", deviceId: "FF1-FIXTURE1", ctl: "", persistent: true };

async function seeded(overrides: Partial<StoredDisplayGrant> = {}): Promise<{ ctl: string; sig: Jwk; grants: Record<string, Jwk>; keyed: string }> {
  const { record, sig } = await seedGrant(testOrigin, overrides);
  session.ctl = record.ctl;
  return { ctl: record.ctl, sig, grants: { [record.ctl]: sig }, keyed: await thumbprint(record.profile.sig) };
}

/**
 * Two stub channels on one relay: each connection goes to the stub its URL
 * names, and `dialed` lists the channels in the order they were connected to.
 */
function relayChannels(byChannel: Record<string, SocketFactory>): { socketFactory: SocketFactory; dialed: string[] } {
  const dialed: string[] = [];
  const socketFactory: SocketFactory = (url) => {
    const channel = /^\/v2\/channels\/([^/]+)\/connections$/.exec(new URL(url).pathname)?.[1] ?? "";
    const open = byChannel[channel];
    if (open === undefined) {
      throw new Error(`unexpected relay channel in ${url}`);
    }
    if (dialed.at(-1) !== channel) {
      dialed.push(channel);
    }
    return open(url);
  };
  return { socketFactory, dialed };
}

describe("getDeviceStatus over relay v2", () => {
  it("reads a changed device value with fresh envelopes and closes each connection", async () => {
    const { grants } = await seeded();
    let screenRotation = "landscape";
    const relay = deviceOnRelay(grants, () => ({ ok: true, res: { screenRotation } }));
    await expect(getDeviceStatus({ session, socketFactory: relay.socketFactory })).resolves.toEqual({ screenRotation: "landscape" });
    screenRotation = "portrait";
    await expect(getDeviceStatus({ session, socketFactory: relay.socketFactory })).resolves.toEqual({ screenRotation: "portrait" });
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "getDeviceStatus"]);
    expect(relay.ff1.seen.map((claims) => claims["ctr"])).toEqual([1, 2]);
    expect(relay.ff1.seen[0]?.["rid"]).not.toBe(relay.ff1.seen[1]?.["rid"]);
    expect(relay.sockets.every((socket) => socket.closed)).toBe(true);
  });

  it("returns only the rotation from the verified FF1 reply", async () => {
    const { grants } = await seeded();
    const relay = deviceOnRelay(grants, () => ({ ok: true, res: { screenRotation: "portrait", connectedWifi: "private" } }));
    await expect(getDeviceStatus({ session, socketFactory: relay.socketFactory })).resolves.toEqual({ screenRotation: "portrait" });
    expect(relay.ff1.seen).toHaveLength(1);
    expect(relay.ff1.seen[0]).toMatchObject({ cmd: "getDeviceStatus", req: {}, ctr: 1 });
    expect(relay.sockets[0]?.closed).toBe(true);
  });

  it("keeps the grant when older FF OS refuses the query", async () => {
    const { grants } = await seeded();
    const relay = deviceOnRelay(grants, () => ({ ok: false, code: "permission_denied" }));
    await expect(getDeviceStatus({ session, socketFactory: relay.socketFactory })).rejects.toMatchObject({ code: "device_unsupported" });
    expect(await readStoredDisplayGrant(testOrigin)).toBeDefined();
  });

  it("rejects a legacy session before opening a relay connection", async () => {
    const socketFactory = vi.fn();
    const legacy: RelayerSession = { kind: "relayerSession", sessionId: "legacy", persistent: true };
    await expect(getDeviceStatus({ session: legacy, socketFactory })).rejects.toMatchObject({ code: "device_unsupported" });
    expect(socketFactory).not.toHaveBeenCalled();
  });
});

describe("displayDp1Playlist over relay v2", () => {
  it("seals displayPlaylist in the Play shape under the stored keys, fans it out, and closes the socket", async () => {
    const { ctl, grants, keyed } = await seeded();
    const relay = deviceOnRelay(grants);
    await displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory });

    expect(relay.ff1.seen).toHaveLength(1);
    const claims = relay.ff1.seen[0];
    expect(claims).toMatchObject({
      v: 1,
      dev: "FF1-FIXTURE1",
      ctl,
      ctr: 1,
      op: "cmd",
      cmd: "displayPlaylist",
      req: { intent: { action: "now_display" }, dp1_call: playlist }
    });
    expect((claims?.["exp"] as number) - (claims?.["iat"] as number)).toBe(60);
    expect(relay.frames.map((frame) => frame.to)).toEqual(["peers"]);
    expect(relay.sockets).toHaveLength(1);
    expect(relay.sockets[0]?.url).toBe(`wss://relay.example/v2/channels/${keyed}/connections`);
    expect(relay.sockets[0]?.closed).toBe(true);
    expect((await readStoredDisplayGrant(testOrigin))?.ctr).toBe(1);
  });

  it("sends a playlist that already carries a signature exactly as given", async () => {
    const { grants } = await seeded();
    const relay = deviceOnRelay(grants);
    const signed = { ...playlist, signatures: [{ role: "feed", sig: "theirs" }] };
    await displayDp1Playlist({ session, playlist: signed, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen[0]?.["req"]).toEqual({ intent: { action: "now_display" }, dp1_call: signed });
  });

  it("seals a fresh envelope with a new counter and rid for every cast", async () => {
    const { grants } = await seeded();
    const relay = deviceOnRelay(grants);
    await displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory });
    await displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["ctr"])).toEqual([1, 2]);
    expect(relay.ff1.seen[0]?.["rid"]).not.toBe(relay.ff1.seen[1]?.["rid"]);
    expect(relay.sockets).toHaveLength(2);
  });

  it("chunks a playlist over 32 KiB and the FF1 still opens it", async () => {
    const { grants } = await seeded({ capabilities: plainOnlyCapabilities() });
    const relay = deviceOnRelay(grants);
    const big = { ...playlist, items: Array.from({ length: 400 }, (_, index) => ({ id: String(index), source: `https://art.example/${"x".repeat(100)}` })) };
    await displayDp1Playlist({ session, playlist: big, socketFactory: relay.socketFactory });
    // The status read pins the FF1 (one frame), then the cast goes chunk by chunk.
    const cast = relay.frames.slice(1);
    expect(cast.length).toBeGreaterThan(1);
    expect(cast.every((frame) => frame.payload["relayChunk"] !== undefined)).toBe(true);
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist"]);
    expect((relay.ff1.seen[1]?.["req"] as { dp1_call: unknown }).dp1_call).toEqual(signedForm(big));
  });

  it("sends a chunked cast to the FF1 alone on the connection its status read pinned, and closes it after", async () => {
    const { grants } = await seeded({ capabilities: plainOnlyCapabilities() });
    const app: FakePeer = { id: "conn_app" };
    const relay = deviceOnRelay(grants, undefined, [app]);
    const big = { ...playlist, items: Array.from({ length: 400 }, (_, index) => ({ id: String(index), source: `https://art.example/${"x".repeat(100)}` })) };
    await displayDp1Playlist({ session, playlist: big, socketFactory: relay.socketFactory });
    expect(relay.sockets).toHaveLength(1);
    expect(relay.sockets[0]?.closed).toBe(true);
    expect(relay.frames[0]?.to).toBe("peers");
    expect(relay.frames.slice(1).every((frame) => frame.to === "conn_ff1")).toBe(true);
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist"]);
  });

  it("casts on a fresh connection, fanned out, when the status read that would pin the FF1 goes unanswered", async () => {
    const { grants } = await seeded({ capabilities: plainOnlyCapabilities() });
    const ff1 = new FakeFF1(fixtureDevice(), grants);
    // The FF1 takes the status read and drops its reply; it answers the cast.
    const relay = fakeRelay({
      peers: [{ id: "conn_ff1", respond: (message) => {
        const answer = ff1.handle(message);
        return ff1.seen.at(-1)?.["cmd"] === "getDeviceStatus" ? undefined : answer;
      } }]
    });
    const big = { ...playlist, items: Array.from({ length: 400 }, (_, index) => ({ id: String(index), source: `https://art.example/${"x".repeat(100)}` })) };
    await displayDp1Playlist({ session, playlist: big, socketFactory: relay.socketFactory, timeoutMs: 800 });
    expect(ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist"]);
    // The unanswered read retired its socket; the cast opened another and, with nothing pinned, fanned out.
    expect(relay.sockets).toHaveLength(2);
    expect(relay.sockets.every((socket) => socket.closed)).toBe(true);
    expect(relay.frames.slice(1).every((frame) => frame.to === "peers")).toBe(true);
  });

  it("moves the counter past a replay answer to the pinning status read, and the cast seals fresh", async () => {
    const { grants } = await seeded({ capabilities: plainOnlyCapabilities() });
    const relay = deviceOnRelay(grants, (claims) => (claims["cmd"] === "getDeviceStatus" ? { ok: false, code: "replay" } : { ok: true, res: { ok: true } }));
    const big = { ...playlist, items: Array.from({ length: 400 }, (_, index) => ({ id: String(index), source: `https://art.example/${"x".repeat(100)}` })) };
    await displayDp1Playlist({ session, playlist: big, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist"]);
    expect(relay.ff1.seen[1]?.["ctr"]).toBeGreaterThan((relay.ff1.seen[0]?.["ctr"] as number) + 1000);
    // A verified refusal pins all the same: the cast went to the FF1 alone, on the same socket.
    expect(relay.sockets).toHaveLength(1);
    expect(relay.frames.slice(1).every((frame) => frame.to === "conn_ff1")).toBe(true);
  });

  it("casts a playlist of one chunk on one connection with no status read, as before", async () => {
    const { grants } = await seeded({ capabilities: plainOnlyCapabilities() });
    const relay = deviceOnRelay(grants);
    await displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["displayPlaylist"]);
    expect(relay.sockets).toHaveLength(1);
    expect(relay.sockets[0]?.closed).toBe(true);
  });

  it("ignores a stranger's unverifiable reply and takes the FF1's", async () => {
    const { grants } = await seeded();
    const relay = deviceOnRelay(grants, undefined, [{ id: "conn_stranger", respond: () => ({ v: 1, jwe: "not.a.real.jwe" }) }]);
    await expect(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory })).resolves.toBeUndefined();
  });

  it.each([
    { name: "a verified command_failed", answer: { ok: false as const, code: "command_failed" } },
    { name: "a verified permission_denied", answer: { ok: false as const, code: "permission_denied" } },
    { name: "a verified ok with a player refusal", answer: { ok: true as const, res: { ok: false } } }
  ])("maps $name to display_rejected and keeps the grant", async ({ answer }) => {
    const { grants } = await seeded();
    const relay = deviceOnRelay(grants, () => answer);
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory }));
    expect((error as DisplayError).code).toBe("display_rejected");
    expect(await readStoredDisplayGrant(testOrigin)).toBeDefined();
  });

  it.each(["access_revoked", "expired"])("maps a verified %s to session_rejected and deletes the grant", async (code) => {
    const { grants } = await seeded();
    const relay = deviceOnRelay(grants, () => ({ ok: false, code }));
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory }));
    expect((error as DisplayError).code).toBe("session_rejected");
    expect(await readStoredDisplayGrant(testOrigin)).toBeUndefined();
  });

  it("maps a verified replay to display_failed, jumps the counter by 1024 and does not resend", async () => {
    const { grants } = await seeded();
    const relay = deviceOnRelay(grants, () => ({ ok: false, code: "replay" }));
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory }));
    expect((error as DisplayError).code).toBe("display_failed");
    expect(relay.ff1.seen).toHaveLength(1);
    expect((await readStoredDisplayGrant(testOrigin))?.ctr).toBe(1 + 1024);
  });

  it.each(["invalid_request", "rate_limited", "locked"])("maps a verified %s to display_failed", async (code) => {
    const { grants } = await seeded();
    const relay = deviceOnRelay(grants, () => ({ ok: false, code }));
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory }));
    expect((error as DisplayError).code).toBe("display_failed");
  });

  it.each(["unknown_controller", "bad_envelope"])("maps an unverified public %s with no verified reply to device_unrecognized and keeps the grant", async (code) => {
    await seeded();
    // The FF1 after a factory reset: it does not know the ctl. Nothing can
    // verify the body, so the grant is kept and the visitor decides.
    const relay = fakeRelay({ peers: [{ id: "conn_ff1", respond: () => ({ error: { code } }) }] });
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory, timeoutMs: 300 }));
    expect((error as DisplayError).code).toBe("device_unrecognized");
    expect(await readStoredDisplayGrant(testOrigin)).toBeDefined();
  });

  it("maps a deadline passed in silence to display_failed", async () => {
    await seeded();
    const relay = fakeRelay({ peers: [{ id: "conn_ff1" }] });
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory, timeoutMs: 300 }));
    expect((error as DisplayError).code).toBe("display_failed");
    expect(await readStoredDisplayGrant(testOrigin)).toBeDefined();
  });

  it("sends once more when the visitor is back, after a request went unanswered while the page was hidden", async () => {
    const page = new FakeVisibility().install();
    try {
      const { grants } = await seeded();
      // The first connection reaches a channel that answers nothing (the tab
      // was frozen mid-send); the second reaches the FF1.
      const silent = fakeRelay({ peers: [{ id: "conn_ff1" }] });
      const live = deviceOnRelay(grants);
      let opened = 0;
      const socketFactory = (url: string): WebSocket => {
        opened += 1;
        return opened === 1 ? silent.socketFactory(url) : live.socketFactory(url);
      };
      page.hide();
      const displayed = displayDp1Playlist({ session, playlist, socketFactory, timeoutMs: 200 });
      // The first request has failed once its socket is closed.
      await vi.waitFor(() => {
        expect(silent.sockets[0]?.closed).toBe(true);
      }, { timeout: 4_000 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Past the deadline and still hidden: nothing is resent until the visitor returns.
      expect(opened).toBe(1);
      page.show();
      await displayed;
      expect(opened).toBe(2);
      expect(live.ff1.seen).toHaveLength(1);
      expect(live.ff1.seen[0]).toMatchObject({ cmd: "displayPlaylist", ctr: 2 });
      expect(page.listenerCount).toBe(0);
    } finally {
      page.uninstall();
    }
  });

  it("does not resend over a newer display request from this page", async () => {
    const page = new FakeVisibility().install();
    try {
      const { grants } = await seeded();
      const silent = fakeRelay({ peers: [{ id: "conn_ff1" }] });
      const live = deviceOnRelay(grants);
      page.hide();
      const first = captureError(displayDp1Playlist({ session, playlist, socketFactory: silent.socketFactory, timeoutMs: 100 }));
      await vi.waitFor(() => {
        expect(silent.sockets[0]?.closed).toBe(true);
      }, { timeout: 4_000 });
      // The visitor's next request, begun while the first waits for the page.
      const newer = { ...playlist, title: "newer" };
      await displayDp1Playlist({ session, playlist: newer, socketFactory: live.socketFactory });
      page.show();
      expect(((await first) as DisplayError).code).toBe("display_failed");
      expect(silent.sockets).toHaveLength(1);
      expect(live.ff1.seen).toHaveLength(1);
      expect(live.ff1.seen[0]).toMatchObject({ req: { dp1_call: newer } });
    } finally {
      page.uninstall();
    }
  });

  it("does not resend when the visitor returns after the resend window", async () => {
    const page = new FakeVisibility().install();
    try {
      await seeded();
      const silent = fakeRelay({ peers: [{ id: "conn_ff1" }] });
      page.hide();
      const first = captureError(displayDp1Playlist({ session, playlist, socketFactory: silent.socketFactory, timeoutMs: 100 }));
      await vi.waitFor(() => {
        expect(silent.sockets[0]?.closed).toBe(true);
      }, { timeout: 4_000 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 11 * 60_000);
      page.show();
      const error = await first;
      clock.mockRestore();
      expect((error as DisplayError).code).toBe("display_failed");
      expect(silent.sockets).toHaveLength(1);
    } finally {
      page.uninstall();
    }
  });

  it("counts the time a page spent frozen against the resend window", async () => {
    const page = new FakeVisibility().install();
    try {
      await seeded();
      const silent = fakeRelay({ peers: [{ id: "conn_ff1" }] });
      page.hide();
      const first = captureError(displayDp1Playlist({ session, playlist, socketFactory: silent.socketFactory, timeoutMs: 100 }));
      // The tab freezes with the request in flight and wakes eleven minutes
      // later: its overdue deadline fires only now.
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
      await vi.waitFor(() => {
        expect(silent.sockets[0]?.closed).toBe(true);
      }, { timeout: 4_000 });
      // The window has closed: the failure is reported without waiting for
      // the page to be shown, and nothing is resent when it is.
      const error = await first;
      clock.mockRestore();
      page.show();
      expect((error as DisplayError).code).toBe("display_failed");
      expect(silent.sockets).toHaveLength(1);
      expect(page.listenerCount).toBe(0);
    } finally {
      page.uninstall();
    }
  });

  it("does not transmit a resend that a newer display request overtook while it connected", async () => {
    const page = new FakeVisibility().install();
    try {
      const { grants } = await seeded();
      const silent = fakeRelay({ peers: [{ id: "conn_ff1" }] });
      let releaseHello = (): void => undefined;
      const slowHello = new Promise<void>((resolve) => {
        releaseHello = resolve;
      });
      const slow = deviceOnRelay(grants, undefined, [], { helloAfter: slowHello });
      const live = deviceOnRelay(grants);
      let opened = 0;
      // 1: the request that goes unanswered. 2: its resend, slow to connect.
      const firstFactory = (url: string): WebSocket => {
        opened += 1;
        return opened === 1 ? silent.socketFactory(url) : slow.socketFactory(url);
      };
      page.hide();
      const first = captureError(displayDp1Playlist({ session, playlist, socketFactory: firstFactory, timeoutMs: 300 }));
      await vi.waitFor(() => {
        expect(silent.sockets[0]?.closed).toBe(true);
      }, { timeout: 4_000 });
      page.show();
      await vi.waitFor(() => {
        expect(opened).toBe(2);
      }, { timeout: 4_000 });
      // The visitor picks something else while the resend is still connecting.
      const newer = { ...playlist, title: "newer" };
      await displayDp1Playlist({ session, playlist: newer, socketFactory: live.socketFactory });
      releaseHello();
      expect(((await first) as DisplayError).code).toBe("display_failed");
      expect(slow.ff1.seen).toHaveLength(0);
      expect(slow.frames).toHaveLength(0);
      expect(live.ff1.seen).toHaveLength(1);
      expect(live.ff1.seen[0]).toMatchObject({ req: { dp1_call: newer } });
    } finally {
      page.uninstall();
    }
  });

  it("does not resend an unanswered request when the page stayed visible", async () => {
    const page = new FakeVisibility().install();
    try {
      await seeded();
      const relay = fakeRelay({ peers: [{ id: "conn_ff1" }] });
      const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory, timeoutMs: 200 }));
      expect((error as DisplayError).code).toBe("display_failed");
      expect(relay.sockets).toHaveLength(1);
      expect(page.listenerCount).toBe(0);
    } finally {
      page.uninstall();
    }
  });

  it("resends at most once, and never after a refusal the FF1 signed", async () => {
    const page = new FakeVisibility().install();
    try {
      const { grants } = await seeded();
      const silent = fakeRelay({ peers: [{ id: "conn_ff1" }] });
      page.hide();
      const twice = captureError(displayDp1Playlist({ session, playlist, socketFactory: silent.socketFactory, timeoutMs: 100 }));
      await vi.waitFor(() => {
        expect(silent.sockets[0]?.closed).toBe(true);
      }, { timeout: 4_000 });
      page.show();
      expect(((await twice) as DisplayError).code).toBe("display_failed");
      expect(silent.sockets).toHaveLength(2);

      page.hide();
      const refusing = deviceOnRelay(grants, () => ({ ok: false, code: "command_failed" }));
      const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: refusing.socketFactory }));
      expect((error as DisplayError).code).toBe("display_rejected");
      expect(refusing.sockets).toHaveLength(1);
    } finally {
      page.uninstall();
    }
  });

  it("maps an empty channel (RelayUndeliveredError) to display_failed as offline", async () => {
    await seeded();
    const relay = fakeRelay({ peers: [] });
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory }));
    expect((error as DisplayError).code).toBe("display_failed");
    expect((error as DisplayError).message).toMatch(/offline/);
    expect(await readStoredDisplayGrant(testOrigin)).toBeDefined();
  });

  it("maps a connection the relay refuses before hello (429 capacity or rate limited) to display_failed as too many casts, not offline", async () => {
    await seeded();
    const relay = fakeRelay({ peers: [{ id: "conn_ff1" }], failConnect: 1006 });
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory }));
    expect((error as DisplayError).code).toBe("display_failed");
    expect((error as DisplayError).message).toMatch(/Too many casts/);
    expect((error as DisplayError).message).not.toMatch(/offline/);
    // Every connect attempt was refused, on the keyed channel and then on
    // the device-ID one; nothing was sent and the grant is kept.
    expect(relay.sockets).toHaveLength(6);
    expect(relay.frames).toHaveLength(0);
    expect(await readStoredDisplayGrant(testOrigin)).toBeDefined();
  });

  it("maps a connection that drops after the send (RelayAmbiguousError) to display_failed without resending", async () => {
    await seeded();
    let socket: FakeSocket | undefined;
    const relay = fakeRelay({
      peers: [{
        id: "conn_ff1",
        respond: () => {
          socket?.closeWith(1006);
          return undefined;
        }
      }]
    });
    const socketFactory = (url: string): WebSocket => {
      const created = relay.socketFactory(url);
      socket = created as unknown as FakeSocket;
      return created;
    };
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory }));
    expect((error as DisplayError).code).toBe("display_failed");
    expect(relay.frames).toHaveLength(1);
    expect(relay.sockets).toHaveLength(1);
  });

  it("fails with display_failed, taking no counter, when another tab replaced the grant before the seal", async () => {
    const { grants } = await seeded();
    const relay = deviceOnRelay(grants);
    const replacement = await seedGrant("https://other.example");
    // The read of the stale record has happened; the replacement lands before the socket is ready.
    const socketFactory = (url: string): WebSocket => {
      void replaceStoredDisplayGrant({ ...replacement.record, origin: testOrigin });
      return relay.socketFactory(url);
    };
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory }));
    expect((error as DisplayError).code).toBe("display_failed");
    expect(relay.ff1.seen).toHaveLength(0);
    expect((await readStoredDisplayGrant(testOrigin))?.ctr).toBe(0);
  });

  it("refuses to cast with a session that is not the stored grant, leaving the newer grant alone", async () => {
    const { grants } = await seeded();
    const relay = deviceOnRelay(grants);
    for (const stale of [{ ...session, ctl: "stale-ctl" }, { ...session, deviceId: "FF1-OTHER" }]) {
      const error = await captureError(displayDp1Playlist({ session: stale, playlist, socketFactory: relay.socketFactory }));
      expect((error as DisplayError).code).toBe("display_failed");
      expect((error as DisplayError).message).toMatch(/replaced/);
    }
    expect(relay.sockets).toHaveLength(0);
    expect((await readStoredDisplayGrant(testOrigin))?.ctr).toBe(0);
  });

  it("throws session_rejected without a stored grant", async () => {
    const relay = fakeRelay({ peers: [] });
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory }));
    expect((error as DisplayError).code).toBe("session_rejected");
    expect(relay.sockets).toHaveLength(0);
  });

  it("throws session_rejected and deletes a grant past its expiry without opening a socket", async () => {
    await seedGrant(testOrigin, { expiresAt: "2000-01-01T00:00:00.000Z", persistent: false });
    const relay = fakeRelay({ peers: [] });
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory }));
    expect((error as DisplayError).code).toBe("session_rejected");
    expect(relay.sockets).toHaveLength(0);
    expect(await readStoredDisplayGrant(testOrigin)).toBeUndefined();
  });
});

describe("the relay channel a display grant's request goes to", () => {
  const deviceChannel = "FF1-FIXTURE1";

  it("connects to the channel named by the thumbprint of the pinned signing key, and to no other when the FF1 is there", async () => {
    const { grants, keyed } = await seeded();
    const onKeyed = deviceOnRelay(grants);
    const onDeviceId = fakeRelay({ peers: [] });
    const relay = relayChannels({ [keyed]: onKeyed.socketFactory, [deviceChannel]: onDeviceId.socketFactory });
    await displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory });

    expect(keyed).toHaveLength(43);
    expect(onKeyed.sockets.map((socket) => socket.url)).toEqual([`wss://relay.example/v2/channels/${keyed}/connections`]);
    expect(onKeyed.ff1.seen).toHaveLength(1);
    expect(onDeviceId.sockets).toHaveLength(0);
  });

  it("sends a fresh envelope on the device-ID channel when the keyed channel has no peer", async () => {
    const { grants, keyed } = await seeded();
    const onKeyed = fakeRelay({ peers: [] });
    // An FF1 on firmware that dials only the device-ID channel.
    const onDeviceId = deviceOnRelay(grants);
    const relay = relayChannels({ [keyed]: onKeyed.socketFactory, [deviceChannel]: onDeviceId.socketFactory });
    await displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory });

    expect(relay.dialed).toEqual([keyed, deviceChannel]);
    expect(onDeviceId.sockets.map((socket) => socket.url)).toEqual([`wss://relay.example/v2/channels/${deviceChannel}/connections`]);
    // The first envelope took counter 1 and reached no one; the FF1 sees
    // only the second, sealed anew under the next counter.
    expect(onKeyed.frames).toHaveLength(1);
    expect(onDeviceId.ff1.seen).toHaveLength(1);
    expect(onDeviceId.ff1.seen[0]).toMatchObject({ cmd: "displayPlaylist", ctr: 2 });
    expect((await readStoredDisplayGrant(testOrigin))?.ctr).toBe(2);
    expect([...onKeyed.sockets, ...onDeviceId.sockets].every((socket) => socket.closed)).toBe(true);
  });

  it("falls back to the device-ID channel when the relay refuses the keyed connection", async () => {
    const { grants, keyed } = await seeded();
    const onKeyed = fakeRelay({ peers: [], failConnect: 1006 });
    const onDeviceId = deviceOnRelay(grants);
    const relay = relayChannels({ [keyed]: onKeyed.socketFactory, [deviceChannel]: onDeviceId.socketFactory });
    await displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory });

    expect(relay.dialed).toEqual([keyed, deviceChannel]);
    expect(onKeyed.frames).toHaveLength(0);
    // Nothing was sealed for the refused connection, so no counter was spent on it.
    expect(onDeviceId.ff1.seen[0]).toMatchObject({ cmd: "displayPlaylist", ctr: 1 });
  });

  it("reports the device-ID channel's failure when both channels are empty", async () => {
    const { keyed } = await seeded();
    const onKeyed = fakeRelay({ peers: [] });
    const onDeviceId = fakeRelay({ peers: [] });
    const relay = relayChannels({ [keyed]: onKeyed.socketFactory, [deviceChannel]: onDeviceId.socketFactory });
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory }));

    expect((error as DisplayError).message).toMatch(/offline/);
    expect(relay.dialed).toEqual([keyed, deviceChannel]);
    // Once each: the fallback is a single second attempt, never a loop.
    expect(onKeyed.sockets).toHaveLength(1);
    expect(onDeviceId.sockets).toHaveLength(1);
  });

  // The request may have reached a peer on the keyed channel, or the FF1
  // answered it: a second copy on another channel could run it twice.
  const noFallback: { name: string; keyedPeers: (ff1: FakePeer) => FakePeer[]; decide?: () => FakeAnswer; code: string }[] = [
    { name: "a peer took the request and never answered (deadline)", keyedPeers: () => [{ id: "conn_stranger" }], code: "display_failed" },
    { name: "a peer was sent the request and its ACK never came", keyedPeers: () => [{ id: "conn_stranger", acks: false }], code: "display_failed" },
    { name: "the FF1 signed a refusal", keyedPeers: (ff1) => [ff1], decide: () => ({ ok: false, code: "command_failed" }), code: "display_rejected" }
  ];
  it.each(noFallback)("does not fall back when $name", async ({ keyedPeers, decide, code }) => {
    const { grants, keyed } = await seeded();
    const ff1 = new FakeFF1(fixtureDevice(), grants, decide);
    const onKeyed = fakeRelay({ peers: keyedPeers({ id: "conn_ff1", respond: (message) => ff1.handle(message) }) });
    const onDeviceId = deviceOnRelay(grants);
    const relay = relayChannels({ [keyed]: onKeyed.socketFactory, [deviceChannel]: onDeviceId.socketFactory });
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory, timeoutMs: 300 }));

    expect((error as DisplayError).code).toBe(code);
    expect(relay.dialed).toEqual([keyed]);
    expect(onDeviceId.ff1.seen).toHaveLength(0);
  });

  it("does not fall back once the deadline passed while the keyed channel was still connecting", async () => {
    const { grants, keyed } = await seeded();
    const onKeyed = fakeRelay({ peers: [], helloAfter: new Promise(() => undefined) });
    const onDeviceId = deviceOnRelay(grants);
    const relay = relayChannels({ [keyed]: onKeyed.socketFactory, [deviceChannel]: onDeviceId.socketFactory });
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory, timeoutMs: 100 }));

    expect((error as DisplayError).code).toBe("display_failed");
    expect(relay.dialed).toEqual([keyed]);
  });

  it("gives the fallback only what is left of the request's deadline", async () => {
    const { keyed } = await seeded();
    const onKeyed = fakeRelay({ peers: [], failConnect: 1006 });
    // A peer that takes the request and never answers.
    const onDeviceId = fakeRelay({ peers: [{ id: "conn_stranger" }] });
    const relay = relayChannels({ [keyed]: onKeyed.socketFactory, [deviceChannel]: onDeviceId.socketFactory });
    const started = Date.now();
    const error = await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory, timeoutMs: 1500 }));

    expect((error as DisplayError).code).toBe("display_failed");
    expect(relay.dialed).toEqual([keyed, deviceChannel]);
    // The refused connects took a few hundred ms of the 1.5 s; a fallback
    // with a deadline of its own would end near 2 s.
    expect(Date.now() - started).toBeLessThan(1800);
  });

  it("revokes over the device-ID channel when the keyed channel is empty", async () => {
    const { ctl, grants, keyed } = await seeded();
    const onKeyed = fakeRelay({ peers: [] });
    const onDeviceId = deviceOnRelay(grants);
    const relay = relayChannels({ [keyed]: onKeyed.socketFactory, [deviceChannel]: onDeviceId.socketFactory });
    await unpairArtComputer({ socketFactory: relay.socketFactory });

    expect(onDeviceId.ff1.seen[0]).toMatchObject({ ctl, cmd: "revokeController", req: { ctl } });
    expect(await readStoredDisplayGrant(testOrigin)).toBeUndefined();
  });
});

describe("unpairArtComputer", () => {
  it("sends a self-revoke with the stored keys, then deletes the grant", async () => {
    const { ctl, grants } = await seeded();
    const relay = deviceOnRelay(grants);
    await unpairArtComputer({ socketFactory: relay.socketFactory });
    expect(relay.ff1.seen).toHaveLength(1);
    expect(relay.ff1.seen[0]).toMatchObject({ ctl, cmd: "revokeController", req: { ctl } });
    expect(await readStoredDisplayGrant(testOrigin)).toBeUndefined();
    expect(relay.sockets[0]?.closed).toBe(true);
  });

  it("deletes the grant even when the FF1 is offline", async () => {
    await seeded();
    const relay = fakeRelay({ peers: [] });
    await unpairArtComputer({ socketFactory: relay.socketFactory });
    expect(await readStoredDisplayGrant(testOrigin)).toBeUndefined();
  });

  it("is a no-op without a stored grant", async () => {
    const relay = fakeRelay({ peers: [] });
    await unpairArtComputer({ socketFactory: relay.socketFactory });
    expect(relay.sockets).toHaveLength(0);
  });

  it("forgets a stored relayer session", async () => {
    const entries = installLocalStorage([[ephemeralBrowserSessionStorageKey(testOrigin), storedSession()]]);
    try {
      await unpairArtComputer();
      expect(entries.size).toBe(0);
    } finally {
      uninstallLocalStorage();
    }
  });
});

/** A relayer session as 0.4 (and 0.6, for older FF OS) stores it. */
function storedSession(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ origin: testOrigin, token: "relayer-token-secret", sessionId: "sess_1", persistent: true, ...overrides });
}

const relayerSession: RelayerSession = { kind: "relayerSession", sessionId: "sess_1", persistent: true };

function relayerAnswer(status: number, body: unknown): ReturnType<typeof vi.fn<typeof fetch>> {
  return vi.fn<typeof fetch>(() => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })));
}

describe("displayDp1Playlist with a relayer session", () => {
  let entries: Map<string, string>;
  beforeEach(() => {
    entries = installLocalStorage([[ephemeralBrowserSessionStorageKey(testOrigin), storedSession()]]);
  });
  afterEach(() => {
    uninstallLocalStorage();
  });

  it("POSTs the playlist to /api/cast on the integrator's relayer with the stored token as bearer", async () => {
    const fetchImpl = relayerAnswer(200, { message: { ok: true } });
    await displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example/", fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url === undefined ? undefined : requestUrl(url)).toBe("https://relayer.example/api/cast");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({ authorization: "Bearer relayer-token-secret" });
    expect(JSON.parse(init?.body as string)).toEqual({ command: "displayPlaylist", request: { intent: { action: "now_display" }, dp1_call: signedForm(playlist) } });
  });

  it("prefers the relayer the session names over the option", async () => {
    entries.set(ephemeralBrowserSessionStorageKey(testOrigin), storedSession({ relayerBaseUrl: "https://named.example" }));
    const fetchImpl = relayerAnswer(200, { ok: true });
    await displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl });
    expect(requestUrl(fetchImpl.mock.calls[0]?.[0] ?? "")).toBe("https://named.example/api/cast");
  });

  it("fails without a relayer from the session or the option, sending nothing", async () => {
    const fetchImpl = relayerAnswer(200, { ok: true });
    await expect(displayDp1Playlist({ session: relayerSession, playlist, fetchImpl })).rejects.toThrow("relayer base URL is required");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps the relayer's 400 1003 (no FF1 on the topic) to device_unrecognized and keeps the session", async () => {
    const fetchImpl = relayerAnswer(400, { error: { id: 1003, message: "device not connected" } });
    const error = await captureError(displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl }));
    expect((error as DisplayError).code).toBe("device_unrecognized");
    expect(String(error)).not.toMatch(/secret/);
    // An old FF1 that is only off answers the same: never cleared here.
    expect(entries.has(ephemeralBrowserSessionStorageKey(testOrigin))).toBe(true);
  });

  it.each([
    { name: "another 400", status: 400, body: { error: { id: 1001 } } },
    { name: "a 502", status: 502, body: { error: { id: 1003 } } }
  ])("maps $name to display_failed and keeps the session", async ({ status, body }) => {
    const fetchImpl = relayerAnswer(status, body);
    const error = await captureError(displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl }));
    expect((error as DisplayError).code).toBe("display_failed");
    expect(entries.has(ephemeralBrowserSessionStorageKey(testOrigin))).toBe(true);
  });

  it.each([401, 403])("maps %i to session_rejected and removes the session", async (status) => {
    const fetchImpl = relayerAnswer(status, { error: { id: 1 } });
    const error = await captureError(displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl }));
    expect((error as DisplayError).code).toBe("session_rejected");
    expect(entries.size).toBe(0);
  });

  it.each([{ ok: false }, { message: { ok: false } }])("maps a refused reply %j to display_rejected", async (body) => {
    const error = await captureError(displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl: relayerAnswer(200, body) }));
    expect((error as DisplayError).code).toBe("display_rejected");
  });

  it("fails with display_failed at timeoutMs when the relayer answers late, even if fetch ignores the abort", async () => {
    const late = vi.fn<typeof fetch>(() => new Promise((resolve) => setTimeout(() => {
      resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    }, 250)));
    const started = Date.now();
    const error = await captureError(displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl: late, timeoutMs: 20 }));
    expect((error as DisplayError).code).toBe("display_failed");
    expect(Date.now() - started).toBeLessThan(200);
    expect(late.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(entries.has(ephemeralBrowserSessionStorageKey(testOrigin))).toBe(true);
  });

  it("holds one deadline over the retry and the body read", async () => {
    // First attempt fails at once, the retry answers with a body that never ends.
    const stalledBody = new Response(new ReadableStream({ start: () => undefined }), { status: 200 });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(stalledBody);
    const started = Date.now();
    const error = await captureError(displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl, timeoutMs: 30 }));
    expect((error as DisplayError).code).toBe("display_failed");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(Date.now() - started).toBeLessThan(200);
  });

  it("retries once after a network failure", async () => {
    const answer = relayerAnswer(200, { ok: true });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementation(answer);
    await displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("sends a relayer session's request once more when the visitor is back, after it went unanswered while the page was hidden", async () => {
    const page = new FakeVisibility().install();
    try {
      const answer = relayerAnswer(200, { ok: true });
      let calls = 0;
      const fetchImpl = vi.fn<typeof fetch>((input, init) => {
        calls += 1;
        // The first request never answers: the tab was frozen with it in flight.
        return calls === 1 ? new Promise<Response>(() => undefined) : answer(input, init);
      });
      page.hide();
      const displayed = displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl, timeoutMs: 20 });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(calls).toBe(1);
      page.show();
      await displayed;
      expect(calls).toBe(2);
      expect(page.listenerCount).toBe(0);
    } finally {
      page.uninstall();
    }
  });

  it("does not retry a relayer session's resend over the network once a newer display request has begun", async () => {
    const page = new FakeVisibility().install();
    try {
      const answer = relayerAnswer(200, { ok: true });
      const posted: string[] = [];
      let failHeld = (): void => undefined;
      const fetchImpl = vi.fn<typeof fetch>((input, init) => {
        const sent = typeof init?.body === "string" ? init.body : "{}";
        const title = (JSON.parse(sent) as { request: { dp1_call: { title: string } } }).request.dp1_call.title;
        posted.push(title);
        if (posted.length === 1) {
          // The first request never answers: the tab froze with it in flight.
          return new Promise<Response>(() => undefined);
        }
        if (posted.length === 2) {
          // The resend is held in flight, then fails as a network error.
          return new Promise<Response>((_resolve, reject) => {
            failHeld = () => {
              reject(new TypeError("Failed to fetch"));
            };
          });
        }
        return answer(input, init);
      });
      page.hide();
      const first = captureError(displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl, timeoutMs: 40 }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      page.show();
      await vi.waitFor(() => {
        expect(posted).toHaveLength(2);
      }, { timeout: 4_000 });
      const newer = { ...playlist, title: "newer" };
      await displayDp1Playlist({ session: relayerSession, playlist: newer, relayerBaseUrl: "https://relayer.example", fetchImpl });
      failHeld();
      expect(((await first) as DisplayError).code).toBe("display_failed");
      // The old playlist is not posted again after the newer one.
      expect(posted).toEqual([playlist.title, playlist.title, "newer"]);
    } finally {
      page.uninstall();
    }
  });

  it("refuses to cast with a session that is not the stored one, leaving the stored one alone", async () => {
    const fetchImpl = relayerAnswer(200, { ok: true });
    const error = await captureError(displayDp1Playlist({ session: { ...relayerSession, sessionId: "sess_stale" }, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl }));
    expect((error as DisplayError).code).toBe("display_failed");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(entries.has(ephemeralBrowserSessionStorageKey(testOrigin))).toBe(true);
  });

  it("throws session_rejected without a stored session", async () => {
    entries.clear();
    const fetchImpl = relayerAnswer(200, { ok: true });
    const error = await captureError(displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl }));
    expect((error as DisplayError).code).toBe("session_rejected");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

/** A playlist over 16 KiB that compresses well: what a series page sends. */
const series = { ...playlist, items: Array.from({ length: 400 }, (_, index) => ({ id: String(index), source: `https://art.example/${String(index)}/${"x".repeat(100)}` })) };
const advertisesGz = { features: ["dp1_call_gz"], limits: { playlistItems: 10_000, playlistBytes: 16_777_216, inlineBytes: 16_777_216 } };

/** A stub FF1 that answers status with `status` and every cast with `cast`. */
function largeCastDevice(
  grants: Record<string, Jwk>,
  status: () => FakeAnswer,
  cast: (req: Record<string, unknown>) => FakeAnswer = () => ({ ok: true, res: { ok: true } })
): ReturnType<typeof deviceOnRelay> {
  return deviceOnRelay(grants, (claims) =>
    claims["cmd"] === "getDeviceStatus" ? status() : cast(claims["req"] as Record<string, unknown>)
  );
}

function inflated(req: unknown): unknown {
  const gz = (req as { dp1_call_gz?: unknown }).dp1_call_gz;
  return typeof gz === "string" ? JSON.parse(gunzipSync(Buffer.from(gz, "base64")).toString("utf8")) : undefined;
}

describe("displayDp1Playlist: compressed casts and the FF1's limits (feral-file#3597)", () => {
  it("reads the FF1's capabilities once, sends a large playlist compressed, and reuses the cached read", async () => {
    const { grants } = await seeded();
    const relay = largeCastDevice(grants, () => ({ ok: true, res: { screenRotation: "landscape", ...advertisesGz } }));
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory });
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory });

    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist", "displayPlaylist"]);
    for (const claims of relay.ff1.seen.slice(1)) {
      expect(Object.keys(claims["req"] as object).sort()).toEqual(["dp1_call_gz", "intent"]);
      expect(inflated(claims["req"])).toEqual(signedForm(series));
    }
    expect((await readStoredDisplayGrant(testOrigin))?.capabilities).toMatchObject(advertisesGz);
  });

  it("sends a small playlist plain with no status read", async () => {
    const { grants } = await seeded();
    const relay = largeCastDevice(grants, () => ({ ok: true, res: advertisesGz }));
    await displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["displayPlaylist"]);
    expect(relay.ff1.seen[0]?.["req"]).toEqual({ intent: { action: "now_display" }, dp1_call: signedForm(playlist) });
  });

  it("resends plain once when the FF1 refuses the compressed form it advertised, and stops compressing for it", async () => {
    const { grants } = await seeded();
    const relay = largeCastDevice(
      grants,
      () => ({ ok: true, res: advertisesGz }),
      (req) => ("dp1_call_gz" in req ? { ok: false, code: "permission_denied" } : { ok: true, res: { ok: true } })
    );
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist", "displayPlaylist"]);
    expect(relay.ff1.seen[1]?.["req"]).toHaveProperty("dp1_call_gz");
    expect(relay.ff1.seen[2]?.["req"]).toEqual({ intent: { action: "now_display" }, dp1_call: signedForm(series) });
    expect(relay.ff1.seen[2]?.["ctr"]).toBe((relay.ff1.seen[1]?.["ctr"] as number) + 1);
    expect((await readStoredDisplayGrant(testOrigin))?.capabilities?.features).toEqual([]);

    // Plain, the playlist takes several chunks: a status read pins the FF1 first, and the FF1 still
    // advertising compression does not undo the downgrade.
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["cmd"]).slice(3)).toEqual(["getDeviceStatus", "displayPlaylist"]);
    expect(relay.ff1.seen[4]?.["req"]).toHaveProperty("dp1_call");
    expect((await readStoredDisplayGrant(testOrigin))?.capabilities?.features).toEqual([]);
  });

  it("reports a second refusal after the plain resend as display_rejected", async () => {
    const { grants } = await seeded();
    const relay = largeCastDevice(grants, () => ({ ok: true, res: advertisesGz }), () => ({ ok: false, code: "permission_denied" }));
    const error = (await captureError(displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory }))) as DisplayError;
    expect(error.code).toBe("display_rejected");
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist", "displayPlaylist"]);
  });

  it("casts plain when FF OS refuses the status read, re-asks for capabilities only after a day, and pins the FF1 before each chunked cast", async () => {
    const { grants } = await seeded();
    const statusReads: string[] = [];
    const relay = largeCastDevice(grants, () => {
      statusReads.push("read");
      return { ok: false, code: "permission_denied" };
    });
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory });
    const firstReadAt = (await readStoredDisplayGrant(testOrigin))?.capabilities?.readAt;
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist", "getDeviceStatus", "displayPlaylist"]);
    expect(relay.ff1.seen[1]?.["req"]).toHaveProperty("dp1_call");
    expect(relay.ff1.seen[3]?.["req"]).toHaveProperty("dp1_call");
    // The second read only pinned the FF1: the cached answer was not rewritten.
    expect((await readStoredDisplayGrant(testOrigin))?.capabilities?.readAt).toBe(firstReadAt);
    // A refused read is a verified reply too: it pins the FF1, and the cast goes to it alone.
    expect(relay.frames.filter((frame) => frame.payload["relayChunk"] !== undefined && frame.to === "peers")).toEqual([]);

    const record = await readStoredDisplayGrant(testOrigin);
    if (record === undefined) {
      throw new Error("the grant is gone");
    }
    await replaceStoredDisplayGrant({ ...record, capabilities: { features: [], readAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString() } });
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["cmd"]).slice(4)).toEqual(["getDeviceStatus", "displayPlaylist"]);
    // After a day the read is a capabilities read again: the cache is rewritten.
    expect((await readStoredDisplayGrant(testOrigin))?.capabilities?.readAt).not.toBe(record.capabilities?.readAt);
  });

  it("does not cast when a channel peer answers the status read that the FF1 does not know this pairing", async () => {
    const { grants } = await seeded();
    const relay = largeCastDevice(grants, () => ({ publicCode: "bad_envelope" }));
    const error = (await captureError(displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory, timeoutMs: 300 }))) as DisplayError;
    expect(error.code).toBe("device_unrecognized");
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus"]);
  });

  it("casts plain when the status read gets no answer, and asks again next time", async () => {
    const { grants } = await seeded();
    const ff1 = new FakeFF1(fixtureDevice(), grants);
    let answerStatus = false;
    const relay = fakeRelay({
      peers: [
        {
          id: "conn_ff1",
          respond: (message) => {
            const answer = ff1.handle(message);
            return ff1.seen.at(-1)?.["cmd"] === "getDeviceStatus" && !answerStatus ? undefined : answer;
          }
        }
      ]
    });
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory, timeoutMs: 300 });
    expect(ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist"]);
    expect(ff1.seen[1]?.["req"]).toEqual({ intent: { action: "now_display" }, dp1_call: signedForm(series) });
    expect((await readStoredDisplayGrant(testOrigin))?.capabilities).toBeUndefined();

    answerStatus = true;
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory, timeoutMs: 300 });
    expect(ff1.seen.map((claims) => claims["cmd"]).slice(2)).toEqual(["getDeviceStatus", "displayPlaylist"]);
  });

  it("casts plain when the FF1 refuses the status read for a passing reason, and keeps nothing", async () => {
    const { grants } = await seeded();
    const relay = largeCastDevice(grants, () => ({ ok: false, code: "rate_limited" }));
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist"]);
    expect(relay.ff1.seen[1]?.["req"]).toHaveProperty("dp1_call");
    expect((await readStoredDisplayGrant(testOrigin))?.capabilities).toBeUndefined();
  });

  it("treats the storm gate's refusal of a status read as passing: keeps nothing, and reports it for a playlist that fits only compressed", async () => {
    const { grants } = await seeded();
    const stormed = (): FakeAnswer => ({ ok: false, code: "command_failed", res: { ok: false, error: "rate_limited", command: "getDeviceStatus", message: "storm protection: rate limited" } });
    const relay = largeCastDevice(grants, stormed);
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist"]);
    expect(relay.ff1.seen[1]?.["req"]).toHaveProperty("dp1_call");
    expect((await readStoredDisplayGrant(testOrigin))?.capabilities).toBeUndefined();

    const onlyCompressed = { ...playlist, items: Array.from({ length: 20_000 }, (_, index) => ({ id: String(index), source: `https://art.example/${String(index)}/${"x".repeat(100)}` })) };
    const error = (await captureError(displayDp1Playlist({ session, playlist: onlyCompressed, socketFactory: relay.socketFactory }))) as DisplayError;
    expect(error.code).toBe("display_failed");
  });

  it("jumps the counter past a replayed status read, then casts on a fresh one", async () => {
    const { grants } = await seeded();
    const relay = largeCastDevice(grants, () => ({ ok: false, code: "replay" }));
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist"]);
    expect(relay.ff1.seen[0]?.["ctr"]).toBe(1);
    expect(relay.ff1.seen[1]?.["ctr"]).toBe(1 + 1024 + 1);
  });

  it("reports a failed status read, not too large, for a playlist that fits only compressed", async () => {
    const { grants } = await seeded();
    const onlyCompressed = { ...playlist, items: Array.from({ length: 20_000 }, (_, index) => ({ id: String(index), source: `https://art.example/${String(index)}/${"x".repeat(100)}` })) };
    const silent = new FakeFF1(fixtureDevice(), grants);
    const relay = fakeRelay({ peers: [{ id: "conn_ff1", respond: (message) => { silent.handle(message); return undefined; } }] });
    const unanswered = (await captureError(displayDp1Playlist({ session, playlist: onlyCompressed, socketFactory: relay.socketFactory, timeoutMs: 300 }))) as DisplayError;
    expect(unanswered.code).toBe("display_failed");
    expect(silent.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus"]);

    const limited = largeCastDevice(grants, () => ({ ok: false, code: "rate_limited" }));
    const refused = (await captureError(displayDp1Playlist({ session, playlist: onlyCompressed, socketFactory: limited.socketFactory }))) as DisplayError;
    expect(refused.code).toBe("display_failed");
    expect(refused.message).toMatch(/rate_limited/);
    expect(limited.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus"]);
  });

  it("deletes the grant and does not cast when the status read finds it revoked", async () => {
    const { grants } = await seeded();
    const relay = largeCastDevice(grants, () => ({ ok: false, code: "access_revoked" }));
    const error = (await captureError(displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory }))) as DisplayError;
    expect(error.code).toBe("session_rejected");
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus"]);
    expect(await readStoredDisplayGrant(testOrigin)).toBeUndefined();
  });

  it("reads the FF1 again instead of trusting a cached read in a shape this release did not write", async () => {
    const { grants } = await seeded({ capabilities: { readAt: new Date().toISOString() } as unknown as StoredCapabilities });
    const relay = largeCastDevice(grants, () => ({ ok: true, res: advertisesGz }));
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist"]);
    expect(inflated(relay.ff1.seen[1]?.["req"])).toEqual(signedForm(series));
  });

  it("refuses a playlist over the FF1's advertised limits before sending it", async () => {
    const { grants } = await seeded();
    const relay = largeCastDevice(grants, () => ({ ok: true, res: { features: ["dp1_call_gz"], limits: { playlistItems: 4096, playlistBytes: 30_000 } } }));
    const error = (await captureError(displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory }))) as DisplayError;
    expect(error.code).toBe("playlist_too_large");
    expect(error.message).toMatch(/plays playlists up to/);
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus"]);
  });

  it("reads the FF1 again before refusing on cached limits, so an update that raised them is seen", async () => {
    const { grants } = await seeded({ capabilities: { features: ["dp1_call_gz"], limits: { playlistItems: 10 }, readAt: new Date().toISOString() } });
    const relay = largeCastDevice(grants, () => ({ ok: true, res: advertisesGz }));
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus", "displayPlaylist"]);
    expect(inflated(relay.ff1.seen[1]?.["req"])).toEqual(signedForm(series));
    expect((await readStoredDisplayGrant(testOrigin))?.capabilities?.limits).toEqual(advertisesGz.limits);
  });

  it("reads the player's refusal inside a reply that verified, instead of reporting success", async () => {
    const { grants } = await seeded();
    const relay = deviceOnRelay(grants, () => ({ ok: true, res: { message: { ok: false, code: "playlist_invalid" } } }));
    const error = (await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory }))) as DisplayError;
    expect(error.code).toBe("display_rejected");
  });

  it("reads a native player that could not take the playlist as a failure to retry, and a content block as a refusal", async () => {
    const { grants } = await seeded();
    const unavailable = deviceOnRelay(grants, () => ({ ok: true, res: { message: { ok: false, code: "unavailable", error: "Native player is unavailable" } } }));
    const failed = (await captureError(displayDp1Playlist({ session, playlist, socketFactory: unavailable.socketFactory }))) as DisplayError;
    expect(failed.code).toBe("display_failed");
    const blocked = deviceOnRelay(grants, () => ({ ok: true, res: { message: { ok: false, code: "content_blocked", error: "contentBlocked" } } }));
    const rejected = (await captureError(displayDp1Playlist({ session, playlist, socketFactory: blocked.socketFactory }))) as DisplayError;
    expect(rejected.code).toBe("display_rejected");
  });

  it("reads the player's refusal of a playlist past the unadvertised caps as too large", async () => {
    const { grants } = await seeded();
    const manyItems = { ...playlist, items: Array.from({ length: 4097 }, (_, index) => ({ id: String(index) })) };
    const relay = largeCastDevice(grants, () => ({ ok: true, res: { features: [] } }), () => ({ ok: true, res: { message: { ok: false, code: "playlist_invalid" } } }));
    const error = (await captureError(displayDp1Playlist({ session, playlist: manyItems, socketFactory: relay.socketFactory }))) as DisplayError;
    expect(error.code).toBe("playlist_too_large");
  });

  it("reads the FF1 again when it refuses the compressed value, and sends once more in the form that read allows", async () => {
    const { grants } = await seeded({ capabilities: { ...advertisesGz, readAt: new Date().toISOString() } });
    const relay = largeCastDevice(
      grants,
      () => ({ ok: true, res: { features: ["dp1_call_gz"], limits: { playlistItems: 4096, playlistBytes: 1_048_576, inlineBytes: 30_000 } } }),
      (req) =>
        "dp1_call_gz" in req
          ? { ok: false, code: "command_failed", res: { ok: false, error: "failed", command: "displayPlaylist", message: "invalid dp1_call_gz: document exceeds 30000 bytes" } }
          : { ok: true, res: { ok: true } }
    );
    await displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory });
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["displayPlaylist", "getDeviceStatus", "displayPlaylist"]);
    expect(relay.ff1.seen[0]?.["req"]).toHaveProperty("dp1_call_gz");
    expect(relay.ff1.seen[2]?.["req"]).toEqual({ intent: { action: "now_display" }, dp1_call: signedForm(series) });
  });

  it("keeps the cached limits when the read before a refusal cannot tell, and refuses locally", async () => {
    const { grants } = await seeded({ capabilities: { features: ["dp1_call_gz"], limits: { playlistBytes: 30_000 }, readAt: new Date().toISOString() } });
    const relay = largeCastDevice(grants, () => ({ ok: false, code: "command_failed", res: { ok: false, error: "rate_limited", command: "getDeviceStatus", message: "rate limited" } }));
    const error = (await captureError(displayDp1Playlist({ session, playlist: series, socketFactory: relay.socketFactory }))) as DisplayError;
    expect(error.code).toBe("playlist_too_large");
    expect(relay.ff1.seen.map((claims) => claims["cmd"])).toEqual(["getDeviceStatus"]);
  });

  it("does not call a refusal too large after a status read that failed", async () => {
    const { grants } = await seeded();
    const manyItems = { ...playlist, items: Array.from({ length: 4097 }, (_, index) => ({ id: String(index) })) };
    const relay = largeCastDevice(grants, () => ({ ok: false, code: "rate_limited" }), () => ({ ok: true, res: { message: { ok: false, code: "playlist_invalid" } } }));
    const error = (await captureError(displayDp1Playlist({ session, playlist: manyItems, socketFactory: relay.socketFactory }))) as DisplayError;
    expect(error.code).toBe("display_rejected");
  });

  it("keeps a schema refusal of a small playlist as display_rejected", async () => {
    const { grants } = await seeded();
    const relay = deviceOnRelay(grants, () => ({ ok: false, code: "command_failed", res: { ok: false, error: "playlistInvalid", command: "displayPlaylist", message: "playlistInvalid: at /items/0" } }));
    const error = (await captureError(displayDp1Playlist({ session, playlist, socketFactory: relay.socketFactory }))) as DisplayError;
    expect(error.code).toBe("display_rejected");
  });
});

describe("displayDp1Playlist with a relayer session: the FF1's frame", () => {
  beforeEach(() => {
    installLocalStorage([[ephemeralBrowserSessionStorageKey(testOrigin), storedSession()]]);
  });
  afterEach(() => {
    uninstallLocalStorage();
  });

  it("reads the player that could not take the playlist as a failure to retry, as the grant path does", async () => {
    const fetchImpl = relayerAnswer(200, { message: { ok: false, error: "Player is not ready" } });
    const error = (await captureError(displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl }))) as DisplayError;
    expect(error.code).toBe("display_failed");
  });

  it.each(["playlistInvalid", "sourceUnreachable", "contentBlocked"])("keeps feral-controld's nested %s refusal a refusal, not a failure to retry", async (verdict) => {
    const fetchImpl = relayerAnswer(200, { message: { ok: false, error: verdict, command: "displayPlaylist", message: "refused" } });
    const error = (await captureError(displayDp1Playlist({ session: relayerSession, playlist, relayerBaseUrl: "https://relayer.example", fetchImpl }))) as DisplayError;
    expect(error.code).toBe("display_rejected");
  });

  it("refuses a playlist over the 4 MiB frame of FF OS 2.0.x before posting it", async () => {
    const fetchImpl = relayerAnswer(200, { ok: true });
    const huge = { ...playlist, items: [{ id: "0", source: `https://art.example/${"x".repeat(4 * 1024 * 1024)}` }] };
    const error = (await captureError(displayDp1Playlist({ session: relayerSession, playlist: huge, relayerBaseUrl: "https://relayer.example", fetchImpl }))) as DisplayError;
    expect(error.code).toBe("playlist_too_large");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
