import { createHash, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Duplex } from "node:stream";

import { SealantClient, Signal, type Channel } from "@sealant/runtime-client";
import ssh2, { type AuthContext, type Connection, type ServerChannel } from "ssh2";

import type { ConsumedLocalTicket, LocalTicketAllowedSshKey } from "./loopback-grants.ts";

const SSH_HOST_KEY_FILENAME = "ssh_host_ed25519";

const RSA_SIG_ALGOS = new Set(["rsa-sha2-256", "rsa-sha2-512"]);

/** Compute the OpenSSH `SHA256:<base64-no-pad>` fingerprint matching Sealant's validator. */
export const computeOpenSshFingerprint = (blob: Uint8Array): string =>
  `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/u, "")}`;

const MAX_HOST_KEY_GENERATE_ATTEMPTS = 16;

const generateValidEd25519PrivateKey = (): string => {
  // Upstream ssh2 occasionally emits an OpenSSH Ed25519 blob its own parser rejects (~1/256);
  // mirror sealant's ssh-gateway host-key generator by validating before persisting.
  for (let attempt = 0; attempt < MAX_HOST_KEY_GENERATE_ATTEMPTS; attempt += 1) {
    const { private: privateKey } = ssh2.utils.generateKeyPairSync("ed25519");
    if (!(ssh2.utils.parseKey(privateKey) instanceof Error)) {
      return privateKey;
    }
  }
  throw new Error("Failed to generate a valid local Ed25519 SSH host key.");
};

/** Ensure one persistent local Ed25519 host key exists (`0600`) inside the scoped node state dir. */
export const ensureLocalSshHostKey = (scopedNodeStateDir: string): string => {
  fs.mkdirSync(scopedNodeStateDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(scopedNodeStateDir, SSH_HOST_KEY_FILENAME);
  try {
    const stat = fs.lstatSync(keyPath);
    if (!stat.isSymbolicLink() && stat.isFile()) {
      const existing = fs.readFileSync(keyPath, "utf8");
      if (!(ssh2.utils.parseKey(existing) instanceof Error)) {
        return existing;
      }
    }
  } catch {
    // Generate below.
  }
  const pem = generateValidEd25519PrivateKey();
  const tmp = `${keyPath}.tmp.${String(process.pid)}`;
  fs.writeFileSync(tmp, pem, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // Best-effort on non-POSIX.
  }
  fs.renameSync(tmp, keyPath);
  return pem;
};

const matchesAllowedKey = (
  offeredAlgo: string,
  offeredFingerprint: string,
  allowedKeys: ReadonlyArray<LocalTicketAllowedSshKey>,
): boolean => {
  const normalizedAlgo = RSA_SIG_ALGOS.has(offeredAlgo) ? "ssh-rsa" : offeredAlgo;
  const offeredBuf = Buffer.from(offeredFingerprint, "utf8");
  for (const allowed of allowedKeys) {
    if (allowed.algorithm !== normalizedAlgo && allowed.algorithm !== offeredAlgo) continue;
    const allowedBuf = Buffer.from(allowed.fingerprint, "utf8");
    if (allowedBuf.length === offeredBuf.length && timingSafeEqual(allowedBuf, offeredBuf)) {
      return true;
    }
  }
  return false;
};

const signalNameToProto = (name: string): Signal => {
  switch (name.toUpperCase()) {
    case "INT":
    case "SIGINT":
      return Signal.INT;
    case "TERM":
    case "SIGTERM":
      return Signal.TERM;
    case "KILL":
    case "SIGKILL":
      return Signal.KILL;
    case "HUP":
    case "SIGHUP":
      return Signal.HUP;
    default:
      return Signal.TERM;
  }
};

const bridgeBidirectionalChannel = (
  sshStream: Duplex,
  daemonChannel: Channel,
  onClose?: () => void,
  relayExitChannel?: ServerChannel,
): void => {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    onClose?.();
  };

  sshStream.on("data", (chunk: Buffer) => {
    if (daemonChannel.isOutboundClosed) return;
    try {
      daemonChannel.write(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    } catch {
      // Channel already closed.
    }
  });
  sshStream.on("end", () => {
    if (daemonChannel.isOutboundClosed) return;
    try {
      daemonChannel.end();
    } catch {
      // Channel already closed.
    }
  });
  sshStream.on("close", () => {
    try {
      daemonChannel.destroy();
    } catch {
      // ignore
    }
    finish();
  });
  sshStream.on("error", () => {
    try {
      daemonChannel.destroy();
    } catch {
      // ignore
    }
    finish();
  });

  void (async () => {
    try {
      for await (const chunk of daemonChannel) {
        if (sshStream.destroyed) break;
        const ok = sshStream.write(Buffer.from(chunk));
        if (!ok) {
          await new Promise<void>((resolve) => {
            sshStream.once("drain", resolve);
            sshStream.once("close", resolve);
          });
        }
      }
      if (relayExitChannel !== undefined && !relayExitChannel.destroyed) {
        const cause = daemonChannel.closeCause;
        const exitCode =
          cause?.kind === "remote" && cause.end.exitCode !== undefined ? cause.end.exitCode : 0;
        relayExitChannel.exit(exitCode);
      }
      if (!sshStream.destroyed) {
        sshStream.end();
      }
    } catch {
      if (!sshStream.destroyed) sshStream.destroy();
    } finally {
      finish();
    }
  })();
};

export interface LoopbackSshBridgeHandle {
  readonly close: (reason?: string) => void;
}

/**
 * Terminate one SSHv2 connection arriving over the loopback fast path (`WS /ssh`) using an
 * in-process `ssh2.Server` injected with the WebSocket Duplex stream, verifying the client's
 * registered SSH key signature and bridging shell, exec, SFTP, and direct-tcpip channels onto
 * the local workspace's `sealantd` control socket.
 */
export const attachLoopbackSshConnection = (input: {
  readonly transport: Duplex;
  readonly hostKeyPem: string;
  readonly ticket: ConsumedLocalTicket;
  readonly openControlDuplex: () => Promise<{
    readonly duplex: Duplex;
    readonly close: () => void;
  }>;
  readonly onEnded: () => void;
}): LoopbackSshBridgeHandle => {
  let ended = false;
  let activeConn: Connection | null = null;
  let controlHandle: { readonly duplex: Duplex; readonly close: () => void } | null = null;
  let sealantClient: SealantClient | null = null;
  let controlInit: Promise<SealantClient> | null = null;

  const ensureClient = async (): Promise<SealantClient> => {
    if (sealantClient !== null) return sealantClient;
    if (controlInit === null) {
      controlInit = (async () => {
        const opened = await input.openControlDuplex();
        controlHandle = opened;
        const client = SealantClient.fromStream(opened.duplex);
        sealantClient = client;
        return client;
      })();
    }
    return controlInit;
  };

  const cleanup = () => {
    if (ended) return;
    ended = true;
    try {
      sealantClient?.close();
    } catch {
      // ignore
    }
    sealantClient = null;
    try {
      controlHandle?.close();
    } catch {
      // ignore
    }
    controlHandle = null;
    try {
      activeConn?.end();
    } catch {
      // ignore
    }
    if (!input.transport.destroyed) {
      input.transport.destroy();
    }
    input.onEnded();
  };

  const server = new ssh2.Server({ hostKeys: [input.hostKeyPem] }, (client) => {
    activeConn = client;

    client.on("authentication", (ctx: AuthContext) => {
      if (ctx.method !== "publickey") {
        ctx.reject(["publickey"]);
        return;
      }
      const offeredFingerprint = computeOpenSshFingerprint(ctx.key.data);
      if (!matchesAllowedKey(ctx.key.algo, offeredFingerprint, input.ticket.allowedSshKeys)) {
        ctx.reject(["publickey"]);
        return;
      }
      if (ctx.signature !== undefined && ctx.blob !== undefined) {
        const parsed = ssh2.utils.parseKey(ctx.key.data);
        if (parsed instanceof Error || Array.isArray(parsed)) {
          ctx.reject(["publickey"]);
          return;
        }
        const verified: unknown = parsed.verify(ctx.blob, ctx.signature, ctx.hashAlgo);
        // ssh2's `verify()` may return an `Error` instance on crypto failure, which is truthy.
        if (verified !== true) {
          ctx.reject(["publickey"]);
          return;
        }
        input.ticket.bindSshKeyFingerprint(offeredFingerprint);
      }
      ctx.accept();
    });

    client.on("ready", () => {
      client.on("session", (acceptSession) => {
        const session = acceptSession();
        let ptyRequested = false;
        let ptyCols = 80;
        let ptyRows = 24;
        let ptyTerm = "xterm-256color";
        let activePtySessionId: string | null = null;
        const envList: Array<{ key: string; value: string }> = [];

        session.on("env", (acceptEnv, _rejectEnv, info) => {
          envList.push({ key: info.key, value: info.val });
          acceptEnv?.();
        });

        session.on("pty", (acceptPty, _rejectPty, info) => {
          ptyRequested = true;
          ptyCols = Math.max(1, info.cols || 80);
          ptyRows = Math.max(1, info.rows || 24);
          if (info.term && info.term.length > 0) ptyTerm = info.term;
          acceptPty?.();
        });

        session.on("window-change", (acceptWin, _rejectWin, info) => {
          ptyCols = Math.max(1, info.cols || ptyCols);
          ptyRows = Math.max(1, info.rows || ptyRows);
          if (activePtySessionId !== null && sealantClient !== null) {
            void sealantClient
              .resizePty(activePtySessionId, ptyCols, ptyRows)
              .catch(() => undefined);
          }
          acceptWin?.();
        });

        session.on("signal", (acceptSig, _rejectSig, info) => {
          if (activePtySessionId !== null && sealantClient !== null) {
            void sealantClient
              .signalSession(activePtySessionId, signalNameToProto(info.name))
              .catch(() => undefined);
          }
          acceptSig?.();
        });

        const runPtySession = async (
          channel: ServerChannel,
          args: ReadonlyArray<string>,
        ): Promise<void> => {
          const sc = await ensureClient();
          const opened = await sc.openSession({
            shell: "/bin/sh",
            args: [...args],
            cols: ptyCols,
            rows: ptyRows,
            term: ptyTerm,
            ...(envList.length === 0 ? {} : { env: envList }),
          });
          activePtySessionId = opened.sessionId;
          const attached = await sc.attachSession(opened.sessionId, { fromSequence: 0 });

          channel.on("data", (data: Buffer) => {
            void sc
              .writeSessionInput(
                opened.sessionId,
                new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
              )
              .catch(() => undefined);
          });
          channel.on("close", () => {
            attached.channel.destroy();
            void sc.closeSession(opened.sessionId).catch(() => undefined);
          });

          for await (const chunk of attached.channel) {
            if (channel.destroyed) break;
            channel.write(Buffer.from(chunk));
          }
          const closeCause = await attached.channel.closed;
          const exitCode =
            closeCause.kind === "remote" && closeCause.end.exitCode !== undefined
              ? closeCause.end.exitCode
              : 0;
          if (!channel.destroyed) {
            channel.exit(exitCode);
            channel.end();
          }
        };

        const runPipeExec = async (
          channel: ServerChannel,
          args: ReadonlyArray<string>,
        ): Promise<void> => {
          const sc = await ensureClient();
          const { result, channel: daemonChannel } = await sc.execAttached({
            executable: "/bin/sh",
            args: [...args],
            stdin: true,
            ...(envList.length === 0 ? {} : { env: envList }),
          });
          bridgeBidirectionalChannel(
            channel,
            daemonChannel,
            () => {
              const cause = daemonChannel.closeCause;
              if (cause?.kind === "remote") return;
              void sc.signalProcess(result.processId, 15).catch(() => undefined);
            },
            channel,
          );
        };

        session.on("shell", (acceptShell, rejectShell) => {
          const channel: ServerChannel | undefined = acceptShell();
          if (channel === undefined) {
            rejectShell?.();
            return;
          }
          void (async () => {
            try {
              if (ptyRequested) {
                await runPtySession(channel, ["-l"]);
              } else {
                // Honor no-PTY (`ssh -T`, scripted shells, Remote-SSH bootstrap): byte-clean pipe shell.
                await runPipeExec(channel, ["-l"]);
              }
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              if (!channel.destroyed) {
                channel.stderr.write(`mend local ssh: ${message}\n`);
                channel.exit(1);
                channel.end();
              }
            }
          })();
        });

        session.on("exec", (acceptExec, rejectExec, info) => {
          const channel: ServerChannel | undefined = acceptExec();
          if (channel === undefined) {
            rejectExec?.();
            return;
          }
          void (async () => {
            try {
              if (ptyRequested) {
                // Honor PTY-requested exec (`ssh -t host cmd`) by allocating a PTY.
                await runPtySession(channel, ["-lc", info.command]);
              } else {
                await runPipeExec(channel, ["-lc", info.command]);
              }
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              if (!channel.destroyed) {
                channel.stderr.write(`mend local ssh: ${message}\n`);
                channel.exit(1);
                channel.end();
              }
            }
          })();
        });

        session.on("subsystem", (acceptSubsystem, rejectSubsystem, info) => {
          if (info.name !== "sftp") {
            rejectSubsystem?.();
            return;
          }
          void (async () => {
            try {
              const sc = await ensureClient();
              const { result, channel: daemonChannel } = await sc.openSftp();
              const sftpStream = acceptSubsystem();
              bridgeBidirectionalChannel(sftpStream, daemonChannel, () => {
                void sc.closeSftp(result.channelId).catch(() => undefined);
              });
            } catch {
              rejectSubsystem?.();
            }
          })();
        });
      });

      client.on("tcpip", (acceptTcpip, rejectTcpip, info) => {
        void (async () => {
          try {
            const sc = await ensureClient();
            const host =
              info.destIP === "localhost" || info.destIP === "::1" ? "127.0.0.1" : info.destIP;
            const { result, channel: daemonChannel } = await sc.openForward(host, info.destPort);
            const stream = acceptTcpip();
            bridgeBidirectionalChannel(stream, daemonChannel, () => {
              void sc.closeForward(result.channelId).catch(() => undefined);
            });
          } catch {
            rejectTcpip();
          }
        })();
      });
    });

    client.on("close", cleanup);
    client.on("error", cleanup);
  });

  server.on("error", cleanup);
  input.transport.on("close", cleanup);
  input.transport.on("error", cleanup);

  // Inject the WebSocket Duplex stream straight into ssh2.Server (zero extra TCP hop).
  // At runtime ssh2's `injectSocket` emits `'connection'` on its internal net.Server with any
  // Duplex stream; `@types/ssh2` narrows its parameter type to `net.Socket`.
  const injectSocket: unknown = Reflect.get(server, "injectSocket");
  if (typeof injectSocket === "function") {
    Reflect.apply(injectSocket, server, [input.transport]);
  }

  return {
    close: () => {
      cleanup();
    },
  };
};
