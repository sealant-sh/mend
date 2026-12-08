import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Duplex, PassThrough } from "node:stream";

import {
  ControlResponseSchema,
  ForwardOpenedSchema,
  ProcessAttachedSchema,
  ResponseOutcomeSchema,
  SCHEMA_VERSION,
  ServerMessageSchema,
  SessionOpenedSchema,
  StreamAttachedSchema,
  StreamEndSchema,
  StreamFrameSchema,
  create,
  encodeFrame,
  encodeServer,
} from "@sealant/runtime-protocol";
import ssh2, { Client as SshClient } from "ssh2";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, type RawData } from "ws";

import { resolveScopedNodeStateDir } from "./config.ts";
import { createLocalTicketRegistry } from "./loopback-grants.ts";
import { startNodeLoopbackServer, type LoopbackWorkspaceControl } from "./loopback-server.ts";
import { runSshProxyCommand } from "./loopback-ssh-proxy.ts";
import { computeOpenSshFingerprint } from "./loopback-ssh.ts";
import {
  discoverLocalNodeLoopbackState,
  removeLoopbackState,
  writeLoopbackState,
} from "./loopback-state.ts";

const rawToBuffer = (raw: RawData): Buffer => {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
};

const sendServerMsg = (duplex: Duplex, msg: Parameters<typeof encodeServer>[0]): void => {
  duplex.push(encodeFrame(encodeServer(msg)));
};

const openWsAsDuplex = (wsUrl: string): Promise<Duplex> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.once("error", reject);
    ws.once("open", () => {
      const stream = new Duplex({
        read() {},
        write(chunk: Buffer, _enc, cb) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(chunk, { binary: true }, () => cb());
          } else {
            cb();
          }
        },
        final(cb) {
          ws.close();
          cb();
        },
      });
      ws.on("message", (raw: RawData) => {
        stream.push(rawToBuffer(raw));
      });
      ws.once("close", () => {
        stream.push(null);
        stream.destroy();
      });
      resolve(stream);
    });
  });

const sha256Hex = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

/** Minimal protobuf wire reader sufficient for fake sealantd control requests in tests. */
const readVarint = (
  buf: Buffer,
  offset: number,
): { readonly value: number; readonly next: number } => {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++] ?? 0;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, next: pos };
    shift += 7;
  }
  return { value: result, next: pos };
};

const readProtoFields = (
  buf: Buffer,
): ReadonlyArray<{
  readonly field: number;
  readonly wireType: number;
  readonly bytes?: Buffer;
  readonly varint?: number;
}> => {
  const out: Array<{ field: number; wireType: number; bytes?: Buffer; varint?: number }> = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.next;
    const field = tag.value >>> 3;
    const wireType = tag.value & 0x07;
    if (wireType === 0) {
      const v = readVarint(buf, pos);
      pos = v.next;
      out.push({ field, wireType, varint: v.value });
    } else if (wireType === 2) {
      const len = readVarint(buf, pos);
      pos = len.next;
      const bytes = buf.subarray(pos, pos + len.value);
      pos += len.value;
      out.push({ field, wireType, bytes });
    } else if (wireType === 5) {
      pos += 4;
    } else if (wireType === 1) {
      pos += 8;
    } else {
      break;
    }
  }
  return out;
};

/**
 * Fake `sealantd` control Duplex speaking genuine `@sealant/runtime-protocol` framing:
 * handles `attachSession`, `writeStdin` (PTY input), `resizePty`, `openForward`, `openSession`,
 * `closeSession`, `detachSession`, `closeForward`, and channel `StreamFrame` echoes.
 */
const createFakeSealantdDuplex = (hooks?: {
  readonly onPtyInput?: (data: string) => void;
  readonly onResize?: () => void;
  readonly onForwardData?: (data: string) => void;
  readonly onForwardEof?: () => void;
}): Duplex => {
  let rxBuf = Buffer.alloc(0);
  let nextChannel = 1;
  let activeTtyChannelId: string | null = null;
  let activeForwardChannelId: string | null = null;
  let activeExecChannelId: string | null = null;

  const duplex = new Duplex({
    read() {
      // Driven by push() on incoming requests.
    },
    write(chunk: Buffer, _encoding, callback) {
      rxBuf = Buffer.concat([rxBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      while (rxBuf.length >= 4) {
        const frameLen = rxBuf.readUInt32BE(0);
        if (rxBuf.length < 4 + frameLen) break;
        const body = rxBuf.subarray(4, 4 + frameLen);
        rxBuf = rxBuf.subarray(4 + frameLen);
        handleClientFrame(body);
      }
      callback();
    },
  });

  const handleClientFrame = (body: Buffer): void => {
    const outer = readProtoFields(body);
    // ClientMessage: field 1 = ControlRequest, field 2 = StreamFrame.
    const reqField = outer.find((f) => f.field === 1 && f.bytes !== undefined);
    if (reqField?.bytes !== undefined) {
      const reqFields = readProtoFields(reqField.bytes);
      const requestId =
        reqFields.find((f) => f.field === 2 && f.bytes !== undefined)?.bytes?.toString("utf8") ??
        "";
      const cmdBytes = reqFields.find((f) => f.field === 3 && f.bytes !== undefined)?.bytes;
      const cmdField = cmdBytes === undefined ? undefined : readProtoFields(cmdBytes)[0];
      const cmdNumber = cmdField?.field ?? 0;

      if (cmdNumber === 7) {
        // exec (used by SSH execAttached) -> ProcessAttached + stdout + exitCode 0
        const channelId = `ch-exec-${String(nextChannel++)}`;
        const processId = `proc-${String(nextChannel)}`;
        sendServerMsg(
          duplex,
          create(ServerMessageSchema, {
            message: {
              case: "response",
              value: create(ControlResponseSchema, {
                schemaVersion: SCHEMA_VERSION,
                requestId,
                outcome: create(ResponseOutcomeSchema, {
                  outcome: {
                    case: "ok",
                    value: {
                      result: {
                        case: "processAttached",
                        value: create(ProcessAttachedSchema, { processId, channelId }),
                      },
                    },
                  },
                }),
              }),
            },
          }),
        );
        setImmediate(() => {
          sendServerMsg(
            duplex,
            create(ServerMessageSchema, {
              message: {
                case: "stream",
                value: create(StreamFrameSchema, {
                  channelId,
                  seq: 1n,
                  payload: { case: "data", value: Buffer.from("exec-loopback-ok\n") },
                }),
              },
            }),
          );
          sendServerMsg(
            duplex,
            create(ServerMessageSchema, {
              message: {
                case: "stream",
                value: create(StreamFrameSchema, {
                  channelId,
                  seq: 2n,
                  payload: { case: "end", value: create(StreamEndSchema, { exitCode: 0 }) },
                }),
              },
            }),
          );
        });
        return;
      }

      if (cmdNumber === 19) {
        // attachSession -> StreamAttached + initial greeting frame
        const channelId = `ch-tty-${String(nextChannel++)}`;
        activeTtyChannelId = channelId;
        sendServerMsg(
          duplex,
          create(ServerMessageSchema, {
            message: {
              case: "response",
              value: create(ControlResponseSchema, {
                schemaVersion: SCHEMA_VERSION,
                requestId,
                outcome: create(ResponseOutcomeSchema, {
                  outcome: {
                    case: "ok",
                    value: {
                      result: {
                        case: "streamAttached",
                        value: create(StreamAttachedSchema, { channelId }),
                      },
                    },
                  },
                }),
              }),
            },
          }),
        );
        // Send initial PTY output frame immediately.
        setImmediate(() => {
          sendServerMsg(
            duplex,
            create(ServerMessageSchema, {
              message: {
                case: "stream",
                value: create(StreamFrameSchema, {
                  channelId,
                  seq: 1n,
                  payload: { case: "data", value: Buffer.from("hello-from-local-pty\n") },
                }),
              },
            }),
          );
        });
        return;
      }

      if (cmdNumber === 11) {
        // writeStdin -> echo on activeTtyChannelId (and close if input contains "EXIT")
        const stdinFields = cmdField?.bytes === undefined ? [] : readProtoFields(cmdField.bytes);
        const data =
          stdinFields
            .find((f) => f.field === 3 && f.bytes !== undefined)
            ?.bytes?.toString("utf8") ?? "";
        hooks?.onPtyInput?.(data);
        sendServerMsg(
          duplex,
          create(ServerMessageSchema, {
            message: {
              case: "response",
              value: create(ControlResponseSchema, {
                schemaVersion: SCHEMA_VERSION,
                requestId,
                outcome: create(ResponseOutcomeSchema, {
                  outcome: { case: "ok", value: { result: { case: undefined } } },
                }),
              }),
            },
          }),
        );
        if (activeTtyChannelId !== null) {
          const chId = activeTtyChannelId;
          sendServerMsg(
            duplex,
            create(ServerMessageSchema, {
              message: {
                case: "stream",
                value: create(StreamFrameSchema, {
                  channelId: chId,
                  seq: 2n,
                  payload: { case: "data", value: Buffer.from(`echo:${data}`) },
                }),
              },
            }),
          );
          if (data.includes("EXIT")) {
            sendServerMsg(
              duplex,
              create(ServerMessageSchema, {
                message: {
                  case: "stream",
                  value: create(StreamFrameSchema, {
                    channelId: chId,
                    seq: 3n,
                    payload: { case: "end", value: create(StreamEndSchema, { exitCode: 0 }) },
                  }),
                },
              }),
            );
          }
        }
        return;
      }

      if (cmdNumber === 15) {
        hooks?.onResize?.();
        sendServerMsg(
          duplex,
          create(ServerMessageSchema, {
            message: {
              case: "response",
              value: create(ControlResponseSchema, {
                schemaVersion: SCHEMA_VERSION,
                requestId,
                outcome: create(ResponseOutcomeSchema, {
                  outcome: { case: "ok", value: { result: { case: undefined } } },
                }),
              }),
            },
          }),
        );
        return;
      }

      if (cmdNumber === 21) {
        // openForward -> ForwardOpened
        const channelId = `ch-fwd-${String(nextChannel++)}`;
        activeForwardChannelId = channelId;
        sendServerMsg(
          duplex,
          create(ServerMessageSchema, {
            message: {
              case: "response",
              value: create(ControlResponseSchema, {
                schemaVersion: SCHEMA_VERSION,
                requestId,
                outcome: create(ResponseOutcomeSchema, {
                  outcome: {
                    case: "ok",
                    value: {
                      result: {
                        case: "forwardOpened",
                        value: create(ForwardOpenedSchema, { channelId }),
                      },
                    },
                  },
                }),
              }),
            },
          }),
        );
        return;
      }

      if (cmdNumber === 13) {
        // openSession (used by SSH exec/shell) -> SessionOpened
        const sessionId = `exec-sess-${String(nextChannel++)}`;
        sendServerMsg(
          duplex,
          create(ServerMessageSchema, {
            message: {
              case: "response",
              value: create(ControlResponseSchema, {
                schemaVersion: SCHEMA_VERSION,
                requestId,
                outcome: create(ResponseOutcomeSchema, {
                  outcome: {
                    case: "ok",
                    value: {
                      result: {
                        case: "sessionOpened",
                        value: create(SessionOpenedSchema, { sessionId, pid: 1234 }),
                      },
                    },
                  },
                }),
              }),
            },
          }),
        );
        // When SSH attaches this session next, send output and end (unless it's a sleep test).
        const openFields = cmdField?.bytes === undefined ? [] : readProtoFields(cmdField.bytes);
        const argsTexts = openFields
          .filter((f) => f.field === 2 && f.bytes !== undefined)
          .map((f) => f.bytes?.toString("utf8") ?? "");
        const joined = argsTexts.join(" ");
        if (joined.includes("HOLD_OPEN")) {
          activeExecChannelId = "HOLD_OPEN";
        } else {
          activeExecChannelId = `OUTPUT:${joined}`;
        }
        return;
      }

      // Default OK for detachSession/closeSession/closeForward/etc.
      sendServerMsg(
        duplex,
        create(ServerMessageSchema, {
          message: {
            case: "response",
            value: create(ControlResponseSchema, {
              schemaVersion: SCHEMA_VERSION,
              requestId,
              outcome: create(ResponseOutcomeSchema, {
                outcome: { case: "ok", value: { result: { case: undefined } } },
              }),
            }),
          },
        }),
      );
      return;
    }

    // ClientMessage field 2 = StreamFrame
    const streamField = outer.find((f) => f.field === 2 && f.bytes !== undefined);
    if (streamField?.bytes !== undefined) {
      const sfFields = readProtoFields(streamField.bytes);
      const chId =
        sfFields.find((f) => f.field === 1 && f.bytes !== undefined)?.bytes?.toString("utf8") ?? "";
      const dataBytes = sfFields.find((f) => f.field === 3 && f.bytes !== undefined)?.bytes;
      const endField = sfFields.find((f) => f.field === 5);

      if (chId === activeForwardChannelId) {
        if (dataBytes !== undefined) {
          const text = dataBytes.toString("utf8");
          hooks?.onForwardData?.(text);
          sendServerMsg(
            duplex,
            create(ServerMessageSchema, {
              message: {
                case: "stream",
                value: create(StreamFrameSchema, {
                  channelId: chId,
                  seq: 1n,
                  payload: { case: "data", value: Buffer.from(`svc-echo:${text}`) },
                }),
              },
            }),
          );
        }
        if (endField !== undefined) {
          hooks?.onForwardEof?.();
          sendServerMsg(
            duplex,
            create(ServerMessageSchema, {
              message: {
                case: "stream",
                value: create(StreamFrameSchema, {
                  channelId: chId,
                  seq: 2n,
                  payload: { case: "end", value: create(StreamEndSchema, {}) },
                }),
              },
            }),
          );
        }
      }
    }

    // Emit exec output immediately when an exec session is attached (activeExecChannelId marker).
    if (
      activeExecChannelId !== null &&
      activeTtyChannelId !== null &&
      activeExecChannelId.startsWith("OUTPUT:")
    ) {
      const text = activeExecChannelId.slice("OUTPUT:".length);
      const chId = activeTtyChannelId;
      activeExecChannelId = null;
      sendServerMsg(
        duplex,
        create(ServerMessageSchema, {
          message: {
            case: "stream",
            value: create(StreamFrameSchema, {
              channelId: chId,
              seq: 10n,
              payload: { case: "data", value: Buffer.from(`exec-ok:${text}\n`) },
            }),
          },
        }),
      );
      sendServerMsg(
        duplex,
        create(ServerMessageSchema, {
          message: {
            case: "stream",
            value: create(StreamFrameSchema, {
              channelId: chId,
              seq: 11n,
              payload: { case: "end", value: create(StreamEndSchema, { exitCode: 0 }) },
            }),
          },
        }),
      );
    }
  };

  return duplex;
};

/** Generate an Ed25519 key pair in OpenSSH format compatible with ssh2 Client + SHA256 fingerprint. */
const makeTestSshKey = (): { readonly privateKey: string; readonly fingerprint: string } => {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const { private: privateKey } = ssh2.utils.generateKeyPairSync("ed25519");
    const parsed = ssh2.utils.parseKey(privateKey);
    if (!(parsed instanceof Error) && !Array.isArray(parsed)) {
      const pubBlob = parsed.getPublicSSH();
      return {
        privateKey,
        fingerprint: computeOpenSshFingerprint(pubBlob),
      };
    }
  }
  throw new Error("failed to parse generated ed25519 private key");
};

const tempDirs: Array<string> = [];
const cleanups: Array<() => Promise<void> | void> = [];

const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-loopback-test-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) {
    await fn();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("loopback state discovery and ticket registry", () => {
  it("writes 0600 loopback.json and matches expectedServerUrl / expectedNodeId", () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "node.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        nodeId: "node-1",
        serverUrl: "https://mend.example.test",
      }),
      { mode: 0o600 },
    );

    const scopedDir = resolveScopedNodeStateDir(dir, "node-1");
    const filePath = writeLoopbackState(scopedDir, {
      version: 1,
      host: "127.0.0.1",
      port: 43210,
      nodeId: "node-1",
      serverUrl: "https://mend.example.test/",
      probeToken: "probe-secret-123",
      pid: process.pid,
      startedAt: new Date().toISOString(),
    });
    const mode = fs.statSync(filePath).mode & 0o777;
    expect(mode).toBe(0o600);

    const found = discoverLocalNodeLoopbackState({
      configPath,
      stateDir: dir,
      expectedServerUrl: "https://mend.example.test",
      expectedNodeId: "node-1",
    });
    expect(found?.port).toBe(43210);
    expect(found?.probeToken).toBe("probe-secret-123");

    // Wrong server URL or nodeId fails closed.
    expect(
      discoverLocalNodeLoopbackState({
        configPath,
        stateDir: dir,
        expectedServerUrl: "https://other.example.test",
      }),
    ).toBeNull();
    expect(
      discoverLocalNodeLoopbackState({
        configPath,
        stateDir: dir,
        expectedNodeId: "node-other",
      }),
    ).toBeNull();

    removeLoopbackState(scopedDir);
    expect(discoverLocalNodeLoopbackState({ configPath, stateDir: dir })).toBeNull();
  });

  it("enforces single-use consumption, expiry, kind/target matching, and lease revocation", async () => {
    const registry = createLocalTicketRegistry();
    cleanups.push(() => {
      registry.clearAll("test-cleanup");
    });

    const raw = "mlt_single_use_secret";
    registry.grant({
      ticketId: "t-1",
      ticketHash: sha256Hex(raw),
      kind: "tty",
      runId: "run-1",
      workspaceId: "ws-1",
      clientSessionId: "sess-1",
      target: "tty",
      expiresAt: new Date(Date.now() + 20_000).toISOString(),
    });

    // Wrong kind or wrong target is rejected.
    expect(
      registry.consume({ rawTicket: raw, kind: "service", onRevoke: () => undefined }),
    ).toBeNull();
    expect(
      registry.consume({
        rawTicket: raw,
        kind: "tty",
        expectedTarget: "process:other",
        onRevoke: () => undefined,
      }),
    ).toBeNull();
    // First valid consume succeeds.
    const first = registry.consume({ rawTicket: raw, kind: "tty", onRevoke: () => undefined });
    expect(first).not.toBeNull();
    // Replay is rejected!
    expect(registry.consume({ rawTicket: raw, kind: "tty", onRevoke: () => undefined })).toBeNull();

    // Expired ticket is rejected.
    const rawExpired = "mlt_expired_secret";
    registry.grant({
      ticketId: "t-expired",
      ticketHash: sha256Hex(rawExpired),
      kind: "service",
      runId: "run-1",
      workspaceId: "ws-1",
      clientSessionId: "sess-1",
      target: "port:3000",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(
      registry.consume({ rawTicket: rawExpired, kind: "service", onRevoke: () => undefined }),
    ).toBeNull();

    // Short SSH lease auto-expires and closes the bound connection.
    const rawSsh = "mlt_ssh_lease";
    registry.grant({
      ticketId: "t-ssh",
      ticketHash: sha256Hex(rawSsh),
      kind: "ssh",
      runId: "run-1",
      workspaceId: "ws-1",
      clientSessionId: "sess-1",
      target: "ssh",
      expiresAt: new Date(Date.now() + 20_000).toISOString(),
      leaseExpiresAt: new Date(Date.now() + 120).toISOString(),
      allowedSshKeys: [{ fingerprint: "SHA256:abc", algorithm: "ssh-ed25519" }],
    });
    let closedReason: string | null = null;
    const consumedSsh = registry.consume({
      rawTicket: rawSsh,
      kind: "ssh",
      onRevoke: (reason) => {
        closedReason = reason;
      },
    });
    expect(consumedSsh).not.toBeNull();
    consumedSsh?.bindSshKeyFingerprint("SHA256:abc");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(closedReason).toBe("ssh-key-lease-expired");
  });
});

describe("startNodeLoopbackServer end-to-end", () => {
  it("authenticates /local-check and bridges /tty and /service over 127.0.0.1", async () => {
    const dir = makeTempDir();
    const registry = createLocalTicketRegistry();
    const ptyInputs: Array<string> = [];
    let resized = false;
    const forwardInputs: Array<string> = [];
    let forwardEof = false;

    const control: LoopbackWorkspaceControl = {
      locateLocalContainer: async (query) =>
        query.workspaceId === "ws-1" || query.runId === "run-1"
          ? { resourceId: "container-1", runId: "run-1", workspaceId: "ws-1" }
          : null,
      openControlDuplex: async () => {
        const duplex = createFakeSealantdDuplex({
          onPtyInput: (text) => ptyInputs.push(text),
          onResize: () => {
            resized = true;
          },
          onForwardData: (text) => forwardInputs.push(text),
          onForwardEof: () => {
            forwardEof = true;
          },
        });
        return { duplex, close: () => duplex.destroy() };
      },
    };

    const server = await startNodeLoopbackServer({
      nodeId: "node-1",
      serverUrl: "https://mend.example.test",
      scopedNodeStateDir: dir,
      registry,
      control,
    });
    cleanups.push(() => server.close());

    // 1. /local-check rejects unauthenticated requests, answers true/false with probeToken.
    const unauth = await fetch(
      `http://127.0.0.1:${String(server.state.port)}/local-check?workspaceId=ws-1`,
    );
    expect(unauth.status).toBe(401);

    const hosted = await fetch(
      `http://127.0.0.1:${String(server.state.port)}/local-check?workspaceId=ws-1`,
      {
        headers: { "x-mend-probe-token": server.state.probeToken },
      },
    );
    expect(hosted.status).toBe(200);
    expect(await hosted.json()).toMatchObject({ local: true, nodeId: "node-1" });

    const missing = await fetch(
      `http://127.0.0.1:${String(server.state.port)}/local-check?workspaceId=ws-other`,
      {
        headers: { "x-mend-probe-token": server.state.probeToken },
      },
    );
    expect(await missing.json()).toMatchObject({ local: false });

    // 2. /tty rejects invalid ticket, accepts valid ticket, relays bytes + resize + end, rejects replay.
    const badWs = new WebSocket(`ws://127.0.0.1:${String(server.state.port)}/tty?ticket=mlt_bogus`);
    const badStatus = await new Promise<number>((resolve) => {
      badWs.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      badWs.once("error", () => resolve(401));
    });
    expect(badStatus).toBe(401);

    const ttyTicket = "mlt_tty_live_1";
    registry.grant({
      ticketId: "t-tty-1",
      ticketHash: sha256Hex(ttyTicket),
      kind: "tty",
      runId: "run-1",
      workspaceId: "ws-1",
      clientSessionId: "sess-1",
      sessionId: "slnt-pty-1",
      target: "tty",
      expiresAt: new Date(Date.now() + 25_000).toISOString(),
    });

    const ttyWs = new WebSocket(
      `ws://127.0.0.1:${String(server.state.port)}/tty?ticket=${encodeURIComponent(ttyTicket)}`,
    );
    const ttyOutput: Array<string> = [];
    let sawEnd = false;
    await new Promise<void>((resolve, reject) => {
      ttyWs.once("error", reject);
      ttyWs.on("message", (data: RawData, isBinary: boolean) => {
        if (isBinary) {
          const text = rawToBuffer(data).toString("utf8");
          ttyOutput.push(text);
          if (text.includes("hello-from-local-pty")) {
            ttyWs.send(JSON.stringify({ t: "resize", cols: 120, rows: 40 }));
            ttyWs.send(Buffer.from("EXIT"), { binary: true });
          }
        } else {
          const parsed: unknown = JSON.parse(rawToBuffer(data).toString("utf8"));
          if (typeof parsed === "object" && parsed !== null && Reflect.get(parsed, "t") === "end") {
            sawEnd = true;
          }
        }
      });
      ttyWs.once("close", () => resolve());
    });
    expect(ttyOutput.join("")).toContain("hello-from-local-pty");
    expect(ttyOutput.join("")).toContain("echo:EXIT");
    expect(ptyInputs).toContain("EXIT");
    expect(resized).toBe(true);
    expect(sawEnd).toBe(true);

    // Replay of consumed TTY ticket is refused with 401.
    const replayWs = new WebSocket(
      `ws://127.0.0.1:${String(server.state.port)}/tty?ticket=${encodeURIComponent(ttyTicket)}`,
    );
    const replayStatus = await new Promise<number>((resolve) => {
      replayWs.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      replayWs.once("error", () => resolve(401));
    });
    expect(replayStatus).toBe(401);

    // 3. /service relays bidirectional bytes + {"t":"eof"} + clean 1000 close.
    const svcTicket = "mlt_svc_live_1";
    registry.grant({
      ticketId: "t-svc-1",
      ticketHash: sha256Hex(svcTicket),
      kind: "service",
      runId: "run-1",
      workspaceId: "ws-1",
      clientSessionId: "sess-1",
      target: "port:3000",
      expiresAt: new Date(Date.now() + 25_000).toISOString(),
    });
    const svcWs = new WebSocket(
      `ws://127.0.0.1:${String(server.state.port)}/service?ticket=${encodeURIComponent(svcTicket)}`,
    );
    const svcReceived: Array<string> = [];
    const closeCode = await new Promise<number>((resolve, reject) => {
      svcWs.once("error", reject);
      svcWs.once("open", () => {
        svcWs.send(Buffer.from("ping-service"), { binary: true });
      });
      svcWs.on("message", (data: RawData, isBinary: boolean) => {
        if (isBinary) {
          svcReceived.push(rawToBuffer(data).toString("utf8"));
          svcWs.send(JSON.stringify({ t: "eof" }));
        }
      });
      svcWs.once("close", (code) => resolve(code));
    });
    expect(forwardInputs).toContain("ping-service");
    expect(svcReceived.join("")).toBe("svc-echo:ping-service");
    expect(forwardEof).toBe(true);
    expect(closeCode).toBe(1000);
  });

  it("authenticates real ssh2.Client on /ssh, rejects unregistered keys, and cuts live SSH on key revocation", async () => {
    const dir = makeTempDir();
    const registry = createLocalTicketRegistry();
    const registeredKey = makeTestSshKey();
    const unregisteredKey = makeTestSshKey();

    const control: LoopbackWorkspaceControl = {
      locateLocalContainer: async () => ({
        resourceId: "container-1",
        runId: "run-1",
        workspaceId: "ws-1",
      }),
      openControlDuplex: async () => {
        const duplex = createFakeSealantdDuplex();
        return { duplex, close: () => duplex.destroy() };
      },
    };

    const server = await startNodeLoopbackServer({
      nodeId: "node-1",
      serverUrl: "https://mend.example.test",
      scopedNodeStateDir: dir,
      registry,
      control,
    });
    cleanups.push(() => server.close());

    // 1. Registered key authenticates and executes a command cleanly.
    const sshTicket1 = "mlt_ssh_ok_1";
    registry.grant({
      ticketId: "t-ssh-1",
      ticketHash: sha256Hex(sshTicket1),
      kind: "ssh",
      runId: "run-1",
      workspaceId: "ws-1",
      clientSessionId: "sess-1",
      target: "ssh",
      expiresAt: new Date(Date.now() + 25_000).toISOString(),
      leaseExpiresAt: new Date(Date.now() + 55_000).toISOString(),
      allowedSshKeys: [{ fingerprint: registeredKey.fingerprint, algorithm: "ssh-ed25519" }],
    });

    const sock1 = await openWsAsDuplex(
      `ws://127.0.0.1:${String(server.state.port)}/ssh?ticket=${encodeURIComponent(sshTicket1)}`,
    );
    const execOut = await new Promise<string>((resolve, reject) => {
      const client = new SshClient();
      client
        .on("ready", () => {
          client.exec("echo hi-loopback", (err, stream) => {
            if (err) {
              client.end();
              reject(err);
              return;
            }
            let buf = "";
            stream.on("data", (d: Buffer) => {
              buf += d.toString("utf8");
            });
            stream.on("close", () => {
              client.end();
              resolve(buf);
            });
          });
        })
        .on("error", reject)
        .connect({
          sock: sock1,
          username: "ws-ws-1",
          privateKey: registeredKey.privateKey,
        });
    });
    expect(execOut).toContain("exec-loopback-ok");

    // 2. Unregistered key is rejected during SSH authentication.
    const sshTicket2 = "mlt_ssh_unreg_2";
    registry.grant({
      ticketId: "t-ssh-2",
      ticketHash: sha256Hex(sshTicket2),
      kind: "ssh",
      runId: "run-1",
      workspaceId: "ws-1",
      clientSessionId: "sess-1",
      target: "ssh",
      expiresAt: new Date(Date.now() + 25_000).toISOString(),
      leaseExpiresAt: new Date(Date.now() + 55_000).toISOString(),
      allowedSshKeys: [{ fingerprint: registeredKey.fingerprint, algorithm: "ssh-ed25519" }],
    });

    const sock2 = await openWsAsDuplex(
      `ws://127.0.0.1:${String(server.state.port)}/ssh?ticket=${encodeURIComponent(sshTicket2)}`,
    );
    const authFailed = await new Promise<boolean>((resolve) => {
      const client = new SshClient();
      client
        .on("ready", () => {
          client.end();
          resolve(false);
        })
        .on("error", () => resolve(true))
        .connect({
          sock: sock2,
          username: "ws-ws-1",
          privateKey: unregisteredKey.privateKey,
        });
    });
    expect(authFailed).toBe(true);

    // 3. Revoking the SSH key fingerprint kills an active open SSH connection immediately.
    const sshTicket3 = "mlt_ssh_revoke_3";
    registry.grant({
      ticketId: "t-ssh-3",
      ticketHash: sha256Hex(sshTicket3),
      kind: "ssh",
      runId: "run-1",
      workspaceId: "ws-1",
      clientSessionId: "sess-1",
      target: "ssh",
      expiresAt: new Date(Date.now() + 25_000).toISOString(),
      leaseExpiresAt: new Date(Date.now() + 55_000).toISOString(),
      allowedSshKeys: [{ fingerprint: registeredKey.fingerprint, algorithm: "ssh-ed25519" }],
    });
    const sock3 = await openWsAsDuplex(
      `ws://127.0.0.1:${String(server.state.port)}/ssh?ticket=${encodeURIComponent(sshTicket3)}`,
    );
    const closedOnRevoke = await new Promise<boolean>((resolve, reject) => {
      const client = new SshClient();
      client
        .on("ready", () => {
          const revoked = registry.revoke({
            sshKeyFingerprint: registeredKey.fingerprint,
            reason: "ssh-key-removed",
          });
          expect(revoked.revokedCount).toBeGreaterThanOrEqual(1);
        })
        .on("close", () => resolve(true))
        .on("error", () => resolve(true))
        .connect({
          sock: sock3,
          username: "ws-ws-1",
          privateKey: registeredKey.privateKey,
        });
      setTimeout(() => reject(new Error("SSH connection did not close on revocation")), 3000);
    });
    expect(closedOnRevoke).toBe(true);
  });

  it("runSshProxyCommand enforces server-matched auth on --check, exits 255 without TCP fallback on failure, and bridges local SSH", async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "node.json");
    const registry = createLocalTicketRegistry();
    let locateCalls = 0;

    const control: LoopbackWorkspaceControl = {
      locateLocalContainer: async (query) => {
        locateCalls += 1;
        if (query.workspaceId === "ws-local") {
          return { resourceId: "container-1", runId: "run-1" };
        }
        if (query.workspaceId === "ws-person-layout") {
          return { resourceId: "container-2", runId: "run-2", customSshUser: true };
        }
        return null;
      },
      openControlDuplex: async () => {
        const duplex = createFakeSealantdDuplex();
        return { duplex, close: () => duplex.destroy() };
      },
    };

    const scopedDir = resolveScopedNodeStateDir(dir, "node-1");
    const loopback = await startNodeLoopbackServer({
      nodeId: "node-1",
      serverUrl: "http://127.0.0.1:9999",
      scopedNodeStateDir: scopedDir,
      registry,
      control,
    });
    cleanups.push(() => loopback.close());

    fs.writeFileSync(
      configPath,
      JSON.stringify({ nodeId: "node-1", serverUrl: "http://127.0.0.1:9999" }),
      { mode: 0o600 },
    );

    // --check returns 1 when logged out or when signed in to a different Mend server.
    const loggedOutCode = await runSshProxyCommand({
      args: ["--check", "--user", "ws-ws-local", "--server", "http://127.0.0.1:9999"],
      configPath,
      stateDir: dir,
    });
    expect(loggedOutCode).toBe(1);

    const wrongServerCode = await runSshProxyCommand({
      args: ["--check", "--user", "ws-ws-local", "--server", "http://127.0.0.1:9999"],
      configuredServerUrl: "https://other.mend.example",
      authHeaders: { authorization: "Bearer other-server-token" },
      configPath,
      stateDir: dir,
    });
    expect(wrongServerCode).toBe(1);

    // --check returns 0 for locally hosted workspace when signed in to matching server, 1 for remote.
    const localCode = await runSshProxyCommand({
      args: ["--check", "--user", "ws-ws-local", "--server", "http://127.0.0.1:9999"],
      configuredServerUrl: "http://127.0.0.1:9999/",
      authHeaders: { authorization: "Bearer test-token" },
      configPath,
      stateDir: dir,
    });
    expect(localCode).toBe(0);

    const remoteCode = await runSshProxyCommand({
      args: ["--check", "--user", "ws-ws-remote", "--server", "http://127.0.0.1:9999"],
      configuredServerUrl: "http://127.0.0.1:9999",
      authHeaders: { authorization: "Bearer test-token" },
      configPath,
      stateDir: dir,
    });
    expect(remoteCode).toBe(1);

    // Custom launcher Unix identity (ADR 0016 person layout) fails closed on `--check` (exit 1)
    // so OpenSSH skips Match and connects cleanly through the Mend server SSH gateway.
    const personLayoutCode = await runSshProxyCommand({
      args: ["--check", "--user", "ws-ws-person-layout", "--server", "http://127.0.0.1:9999"],
      configuredServerUrl: "http://127.0.0.1:9999",
      authHeaders: { authorization: "Bearer test-token" },
      configPath,
      stateDir: dir,
    });
    expect(personLayoutCode).toBe(1);

    // Once in proxy mode (post-Match with HostKeyAlias <alias>-local), NEVER fall back over raw TCP
    // to --host/--port: print diagnostic on stderr and exit 255 to avoid known_hosts poisoning.
    const tcpServer = net.createServer((sock) => {
      sock.write(Buffer.from("should-never-connect-over-tcp"));
      sock.end();
    });
    await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => tcpServer.close(() => resolve())));
    const tcpAddr = tcpServer.address();
    const tcpPort = typeof tcpAddr === "object" && tcpAddr !== null ? tcpAddr.port : 0;

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    stdout.on("data", (d: Buffer) => stdoutChunks.push(d));
    stderr.on("data", (d: Buffer) => stderrChunks.push(d));

    const proxyFailCode = await runSshProxyCommand({
      args: [
        "--host",
        "127.0.0.1",
        "--port",
        String(tcpPort),
        "--user",
        "ws-ws-remote",
        "--server",
        "http://127.0.0.1:9999",
      ],
      configuredServerUrl: "https://other.mend.example",
      authHeaders: { authorization: "Bearer wrong-server-token" },
      configPath,
      stateDir: dir,
      stdin,
      stdout,
      stderr,
    });
    expect(proxyFailCode).toBe(255);
    expect(Buffer.concat(stdoutChunks).length).toBe(0);
    expect(Buffer.concat(stderrChunks).toString("utf8")).toContain("not signed in to");

    // Local WS proxy mode calls `/api/sessions?retained=1`, mints ticket, skips redundant Docker
    // re-probe before upgrade, and bridges straight to loopback /ssh.
    const seenSessionUrls: Array<string> = [];
    const mockMend = http.createServer((req, res) => {
      if (req.url === "/api/sessions?retained=1") {
        seenSessionUrls.push(req.url);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            { id: "sess-local", sealantWorkspaceId: "ws-local", executorNodeId: "node-1" },
          ]),
        );
        return;
      }
      if (req.url === "/api/sessions/sess-local/local-ticket") {
        const rawTicket = "mlt_proxy_ssh_ticket";
        const key = makeTestSshKey();
        registry.grant({
          ticketId: "t-proxy-1",
          ticketHash: sha256Hex(rawTicket),
          kind: "ssh",
          runId: "run-1",
          workspaceId: "ws-local",
          clientSessionId: "sess-local",
          target: "ssh",
          expiresAt: new Date(Date.now() + 25_000).toISOString(),
          leaseExpiresAt: new Date(Date.now() + 55_000).toISOString(),
          allowedSshKeys: [{ fingerprint: key.fingerprint, algorithm: "ssh-ed25519" }],
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ticketId: "t-proxy-1",
            ticket: rawTicket,
            nodeId: "node-1",
            sessionId: "sess-local",
            workspaceId: "ws-local",
            kind: "ssh",
            target: "ssh",
            expiresAt: new Date(Date.now() + 25_000).toISOString(),
            leaseExpiresAt: new Date(Date.now() + 55_000).toISOString(),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockMend.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => mockMend.close(() => resolve())));
    const mendAddr = mockMend.address();
    const mendPort = typeof mendAddr === "object" && mendAddr !== null ? mendAddr.port : 0;
    const mendUrl = `http://127.0.0.1:${String(mendPort)}`;
    fs.writeFileSync(configPath, JSON.stringify({ nodeId: "node-1", serverUrl: mendUrl }), {
      mode: 0o600,
    });
    writeLoopbackState(scopedDir, {
      ...loopback.state,
      serverUrl: mendUrl,
    });

    const locateCallsBeforeProxy = locateCalls;
    const sshStdin = new PassThrough();
    const sshStdout = new PassThrough();
    const bannerChunks: Array<Buffer> = [];
    const sawBanner = new Promise<string>((resolve) => {
      sshStdout.on("data", (d: Buffer) => {
        bannerChunks.push(d);
        const text = Buffer.concat(bannerChunks).toString("utf8");
        if (text.includes("SSH-2.0-")) {
          resolve(text);
          sshStdin.end();
        }
      });
    });

    const localProxyPromise = runSshProxyCommand({
      args: [
        "--host",
        "127.0.0.1",
        "--port",
        String(tcpPort),
        "--user",
        "ws-ws-local",
        "--server",
        mendUrl,
      ],
      configuredServerUrl: mendUrl,
      authHeaders: { authorization: "Bearer test-token" },
      configPath,
      stateDir: dir,
      stdin: sshStdin,
      stdout: sshStdout,
    });

    const banner = await sawBanner;
    expect(banner).toContain("SSH-2.0-");
    await localProxyPromise;
    expect(seenSessionUrls).toEqual(["/api/sessions?retained=1"]);
    // Only one locateLocalContainer call (during WS /ssh pre-upgrade), zero redundant client `/local-check`.
    expect(locateCalls - locateCallsBeforeProxy).toBe(1);
  });

  it("rejects named process TTY tickets pre-upgrade (404) instead of falling back to the main PTY", async () => {
    const dir = makeTempDir();
    const registry = createLocalTicketRegistry();

    const control: LoopbackWorkspaceControl = {
      locateLocalContainer: async () => ({
        resourceId: "container-1",
        runId: "run-main",
        workspaceId: "ws-local",
      }),
      openControlDuplex: async () => {
        const duplex = createFakeSealantdDuplex();
        return { duplex, close: () => duplex.destroy() };
      },
    };

    const loopback = await startNodeLoopbackServer({
      nodeId: "node-1",
      serverUrl: "http://127.0.0.1:9999",
      scopedNodeStateDir: resolveScopedNodeStateDir(dir, "node-1"),
      registry,
      control,
    });
    cleanups.push(() => loopback.close());

    const rawTicket = "mlt_missing_process_pty";
    registry.grant({
      ticketId: "t-proc-missing",
      ticketHash: sha256Hex(rawTicket),
      kind: "tty",
      runId: "run-main",
      workspaceId: "ws-local",
      clientSessionId: "sess-1",
      sessionId: "run-nonexistent-shell",
      target: "process:proc-missing",
      expiresAt: new Date(Date.now() + 25_000).toISOString(),
    });

    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${String(loopback.state.port)}/tty?ticket=${encodeURIComponent(rawTicket)}`,
      );
      ws.once("unexpected-response", (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.once("open", () => {
        ws.close();
        reject(new Error("expected HTTP 404 rejection before WS upgrade"));
      });
      ws.once("error", () => undefined);
    });
    expect(status).toBe(404);
  });
});
