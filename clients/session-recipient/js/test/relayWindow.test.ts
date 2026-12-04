import { describe, expect, it } from "vitest";
import { RelayClient, encodeRelayFrame, sendWindowFrom, type SocketFactory } from "../src/control/relay-client.js";
import { RelaySession, type V2Client } from "../src/control/relay-session.js";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

type Written = { to: string; index: number | undefined; unacked: number };

/**
 * A relay channel with one FF1 (`conn_ff1`) and optionally a silent peer.
 * `ackMs` must exceed the client's own pacing (about 44 ms for a 32 KiB
 * chunk at 750 KB/s), or every ACK is in before the next frame is due.
 * Every frame to the FF1 is ACKed after `ackMs`; the FF1 answers a request
 * once its last chunk is in. `unacked` records how many of this socket's
 * frames still awaited an ACK when each frame was written: the send window.
 */
function channel(options: { ackMs: number; limits?: Record<string, unknown>; silentPeer?: boolean }) {
  const written: Written[] = [];
  const sockets: { closed: boolean }[] = [];
  const socketFactory: SocketFactory = () => {
    const target = new EventTarget() as EventTarget & { binaryType: string; readyState: number; send: (data: string | Uint8Array) => void; close: () => void };
    const state = { closed: false };
    sockets.push(state);
    let unacked = 0;
    // The request's messageID is at the start of its body: in chunk 0, or the whole frame.
    let messageID: string | undefined;
    const emit = (data: string | ArrayBuffer, after: number): void => {
      setTimeout(() => {
        if (!state.closed) {
          target.dispatchEvent(new MessageEvent("message", { data }));
        }
      }, after);
    };
    target.binaryType = "arraybuffer";
    target.readyState = 1;
    target.close = () => { state.closed = true; };
    target.send = (data) => {
      if (typeof data === "string") {
        if (data === "ping") {
          emit("pong", 0);
        }
        return;
      }
      // Outbound frames carry no `from`, so they are read here, not with decodeRelayFrame.
      const size = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint16(0);
      const header = JSON.parse(decoder.decode(data.subarray(2, 2 + size))) as { id: string; to: string };
      const body = JSON.parse(decoder.decode(data.subarray(2 + size))) as { relayChunk?: { index: number; count: number; data: string }; messageID?: string };
      written.push({ to: header.to, index: body.relayChunk?.index, unacked });
      if (header.to !== "peers" && header.to !== "conn_ff1") {
        return;
      }
      unacked++;
      setTimeout(() => { unacked--; }, options.ackMs);
      emit(JSON.stringify({ type: "ack", from: "conn_ff1", id: header.id }), options.ackMs);
      const chunk = body.relayChunk;
      if (chunk === undefined) {
        messageID = body.messageID;
      } else if (chunk.index === 0) {
        messageID = /"messageID":"([^"]+)"/.exec(atob(chunk.data).slice(0, 200))?.[1];
      }
      const last = chunk === undefined || chunk.index === chunk.count - 1;
      if (!last) {
        return;
      }
      const frame = encodeRelayFrame({ v: 2, id: crypto.randomUUID(), to: "conn_browser", from: "conn_ff1" }, encoder.encode(JSON.stringify({ type: "RPC", messageID, message: { ok: true } })));
      emit(frame.slice().buffer, options.ackMs);
    };
    const peers = options.silentPeer === true ? ["conn_ff1", "conn_app"] : ["conn_ff1"];
    emit(JSON.stringify({ type: "hello", connectionId: "conn_browser", peers, ...(options.limits === undefined ? {} : { limits: options.limits }) }), 0);
    return target as unknown as WebSocket;
  };
  return { socketFactory, written, sockets };
}

/** One request whose envelope is `bytes` long; the reply verifies by its messageID alone. */
function request(client: RelayClient, bytes: number): Promise<unknown> {
  return client.requestPrepared(
    () => Promise.resolve({ command: "ff1Envelope", request: { v: 1, jwe: "a".repeat(bytes) }, verify: (body) => Promise.resolve(typeof body["messageID"] === "string") }),
    60_000
  );
}

const relayLimits = { pendingMessages: 4, pendingBytes: 262_144, perSourceMessages: 2 };

describe("sendWindowFrom", () => {
  it("is min(2, perSourceMessages), and 1 when the relay announces no usable limit", () => {
    expect(sendWindowFrom(undefined)).toBe(1);
    expect(sendWindowFrom({})).toBe(1);
    expect(sendWindowFrom({ perSourceMessages: 0 })).toBe(1);
    expect(sendWindowFrom({ perSourceMessages: 1.5 })).toBe(1);
    expect(sendWindowFrom({ perSourceMessages: "2" })).toBe(1);
    expect(sendWindowFrom({ perSourceMessages: 1 })).toBe(1);
    expect(sendWindowFrom({ perSourceMessages: 2 })).toBe(2);
    expect(sendWindowFrom({ perSourceMessages: 8 })).toBe(2);
  });
});

describe("a unicast upload to the pinned FF1", () => {
  it("sends chunk 0 alone, then keeps two chunks in flight, and the FF1 still gets the whole body", async () => {
    const relay = channel({ ackMs: 150, limits: relayLimits });
    const client = new RelayClient("https://relay.example", "chan", relay.socketFactory);
    try {
      await request(client, 100);
      const started = relay.written.length;
      await request(client, 8 * 32_768);
      const cast = relay.written.slice(started);
      expect(cast.every((frame) => frame.to === "conn_ff1")).toBe(true);
      expect(cast.map((frame) => frame.index)).toEqual([...Array(cast.length).keys()]);
      expect(cast[1]?.unacked).toBe(0);
      expect(Math.max(...cast.map((frame) => frame.unacked))).toBe(1);
    } finally {
      client.close();
    }
  });

  it("waits for each chunk's ACK when the relay announces no limits", async () => {
    const relay = channel({ ackMs: 150 });
    const client = new RelayClient("https://relay.example", "chan", relay.socketFactory);
    try {
      await request(client, 100);
      const started = relay.written.length;
      await request(client, 4 * 32_768);
      expect(Math.max(...relay.written.slice(started).map((frame) => frame.unacked))).toBe(0);
    } finally {
      client.close();
    }
  });

  it("keeps a fan-out to every peer one chunk at a time", async () => {
    const relay = channel({ ackMs: 150, limits: relayLimits });
    const client = new RelayClient("https://relay.example", "chan", relay.socketFactory);
    try {
      await request(client, 4 * 32_768);
      const fanout = relay.written.filter((frame) => frame.to === "peers");
      expect(fanout.length).toBeGreaterThan(1);
      expect(Math.max(...fanout.map((frame) => frame.unacked))).toBe(0);
    } finally {
      client.close();
    }
  });

  it("cuts the time of a long upload by more than a quarter at the same round trip", async () => {
    const time = async (limits: Record<string, unknown> | undefined): Promise<number> => {
      const relay = channel({ ackMs: 150, ...(limits === undefined ? {} : { limits }) });
      const client = new RelayClient("https://relay.example", "chan", relay.socketFactory);
      try {
        await request(client, 100);
        const started = Date.now();
        await request(client, 12 * 32_768);
        return Date.now() - started;
      } finally {
        client.close();
      }
    };
    const stopAndWait = await time(undefined);
    const windowed = await time(relayLimits);
    expect(windowed).toBeLessThan(stopAndWait * 0.75);
  });
});

describe("RelaySession", () => {
  const fake = (): V2Client & { closes: number } => {
    const client: V2Client & { closes: number; isClosed: boolean } = {
      closes: 0,
      isClosed: false,
      requestPrepared: () => Promise.resolve({}),
      close(): void {
        client.closes++;
        client.isClosed = true;
      }
    };
    return client;
  };

  it("hands out one client per endpoint and channel until it closes itself", () => {
    const made: (V2Client & { closes: number })[] = [];
    const create = (): V2Client => {
      const client = fake();
      made.push(client);
      return client;
    };
    const session = new RelaySession();
    const first = session.client("https://relay.example", "keyed", undefined, create);
    expect(session.client("https://relay.example", "keyed", undefined, create)).toBe(first);
    expect(session.client("https://relay.example", "device", undefined, create)).not.toBe(first);
    first.close();
    expect(session.client("https://relay.example", "keyed", undefined, create)).not.toBe(first);
    expect(made).toHaveLength(3);
  });

  it("retires a client at once, and the next request opens a new one", () => {
    const session = new RelaySession();
    const first = fake();
    session.client("https://relay.example", "keyed", undefined, () => first);
    session.retire(first);
    expect(first.closes).toBe(1);
    expect(session.client("https://relay.example", "keyed", undefined, fake)).not.toBe(first);
  });

  it("closes every client when it closes, and refuses later requests", () => {
    const session = new RelaySession();
    const a = fake();
    const b = fake();
    session.client("https://relay.example", "keyed", undefined, () => a);
    session.client("https://relay.example", "device", undefined, () => b);
    session.close();
    expect([a.closes, b.closes]).toEqual([1, 1]);
    expect(() => session.client("https://relay.example", "keyed", undefined, fake)).toThrow("Relay session closed");
  });
});
