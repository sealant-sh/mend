import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { Duplex } from "node:stream";

/** Strictly typed subset of `ws.WebSocket` used by `mend node up`. */
export interface NodeWsSocket {
  readonly readyState: number;
  readonly protocol: string;
  readonly bufferedAmount: number;
  send(
    data: Uint8Array,
    options: { readonly binary: true },
    callback: (error?: Error | null) => void,
  ): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  pause?: () => void;
  resume?: () => void;
  on(
    event: "message",
    listener: (data: Buffer | ArrayBuffer | Array<Buffer>, isBinary: boolean) => void,
  ): this;
  on(event: "error", listener: (error: Error) => void): this;
  once(event: "open", listener: () => void): this;
  once(event: "close", listener: (code: number, reason: Buffer) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
  once(
    event: "unexpected-response",
    listener: (request: unknown, response: IncomingMessage) => void,
  ): this;
  off(
    event: "message",
    listener: (data: Buffer | ArrayBuffer | Array<Buffer>, isBinary: boolean) => void,
  ): this;
  off(event: "close", listener: (code: number, reason: Buffer) => void): this;
  off(event: "error", listener: (error: Error) => void): this;
}

export interface NodeWsDialOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly handshakeTimeout: number;
  readonly maxPayload: number;
  readonly ca?: string;
  readonly cert?: string;
  readonly key?: string;
  readonly servername?: string;
  readonly rejectUnauthorized?: boolean;
}

export const WS_READY_STATE_CONNECTING = 0 as const;
export const WS_READY_STATE_OPEN = 1 as const;

type WsConstructor = new (
  url: string,
  protocols: ReadonlyArray<string>,
  options: NodeWsDialOptions,
) => NodeWsSocket;

const isWsConstructor = (value: unknown): value is WsConstructor => typeof value === "function";

const loadWsConstructor = (): WsConstructor => {
  const require = createRequire(import.meta.url);
  const loaded: unknown = require("ws");
  const candidate =
    typeof loaded === "object" && loaded !== null && "WebSocket" in loaded
      ? Reflect.get(loaded, "WebSocket")
      : loaded;
  if (!isWsConstructor(candidate)) {
    throw new Error("Could not load WebSocket constructor from 'ws'.");
  }
  return candidate;
};

let cachedWsConstructor: WsConstructor | undefined;

/** Open an outbound `ws` client connection with custom headers, subprotocol, and `maxPayload`. */
export const createNodeWebSocket = (
  url: string,
  protocols: ReadonlyArray<string>,
  options: NodeWsDialOptions,
): NodeWsSocket => {
  cachedWsConstructor ??= loadWsConstructor();
  return new cachedWsConstructor(url, [...protocols], options);
};

/** Wrap an already-open binary `NodeWsSocket` as a Node `Duplex` byte stream with backpressure. */
export const createWebSocketDuplex = (ws: NodeWsSocket): Duplex => {
  const duplex = new Duplex({
    read() {
      ws.resume?.();
    },
    write(chunk, _encoding, callback) {
      if (ws.readyState !== WS_READY_STATE_OPEN) {
        callback(new Error("Control WebSocket is closed."));
        return;
      }
      const bytes = Buffer.isBuffer(chunk)
        ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : chunk instanceof Uint8Array
          ? chunk
          : new TextEncoder().encode(String(chunk));
      ws.send(bytes, { binary: true }, (error) => {
        callback(error ?? undefined);
      });
    },
    final(callback) {
      if (ws.readyState === WS_READY_STATE_OPEN || ws.readyState === WS_READY_STATE_CONNECTING) {
        ws.close(1000, "stream closed");
      }
      callback();
    },
    destroy(error, callback) {
      ws.off("message", onMessage);
      ws.off("close", onClose);
      ws.off("error", onError);
      if (ws.readyState === WS_READY_STATE_OPEN || ws.readyState === WS_READY_STATE_CONNECTING) {
        ws.terminate();
      }
      callback(error);
    },
  });

  const onMessage = (raw: Buffer | ArrayBuffer | Array<Buffer>) => {
    const buf = Buffer.isBuffer(raw)
      ? raw
      : Array.isArray(raw)
        ? Buffer.concat(raw)
        : Buffer.from(raw);
    if (!duplex.push(buf)) {
      ws.pause?.();
    }
  };
  const onClose = () => {
    duplex.push(null);
  };
  const onError = (error: Error) => {
    duplex.destroy(error);
  };

  ws.on("message", onMessage);
  ws.once("close", onClose);
  ws.once("error", onError);
  return duplex;
};
