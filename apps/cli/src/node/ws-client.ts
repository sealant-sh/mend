import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";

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
  readonly headers: Readonly<Record<string, string>>;
  readonly handshakeTimeout: number;
  readonly maxPayload: number;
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
