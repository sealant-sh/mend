import net from "node:net";

import { WebSocket, type RawData } from "ws";

import {
  isWorkspaceHostedLocally,
  renewLocalLoopbackTicket,
  tryResolveLocalLoopbackTarget,
} from "./loopback-client.ts";

export interface SshProxyArgs {
  readonly check: boolean;
  readonly host?: string;
  readonly port?: number;
  readonly user?: string;
  readonly workspaceId?: string;
  readonly serverUrl?: string;
}

const SSH_LEASE_RENEW_INTERVAL_MS = 45_000;

/**
 * Extract the workspace ID from an OpenSSH username like `ws-<workspaceId>` (default prefix `ws`,
 * supporting any configured lowercase prefix followed by `-`).
 */
export const workspaceIdFromSshUser = (user: string): string | null => {
  const trimmed = user.trim();
  const dash = trimmed.indexOf("-");
  if (dash <= 0 || dash >= trimmed.length - 1) return null;
  return trimmed.slice(dash + 1);
};

export const parseSshProxyArgs = (args: ReadonlyArray<string>): SshProxyArgs => {
  let check = false;
  let host: string | undefined;
  let port: number | undefined;
  let user: string | undefined;
  let workspaceId: string | undefined;
  let serverUrl: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--host" && args[i + 1] !== undefined) {
      host = args[++i];
    } else if (arg === "--port" && args[i + 1] !== undefined) {
      const parsed = Number(args[++i]);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535) port = parsed;
    } else if (arg === "--user" && args[i + 1] !== undefined) {
      user = args[++i];
    } else if (arg === "--workspace" && args[i + 1] !== undefined) {
      workspaceId = args[++i];
    } else if (arg === "--server" && args[i + 1] !== undefined) {
      serverUrl = args[++i];
    }
  }

  return {
    check,
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    ...(user === undefined ? {} : { user }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(serverUrl === undefined ? {} : { serverUrl }),
  };
};

const findLocalSessionForWorkspace = async (input: {
  readonly serverUrl: string;
  readonly authHeaders: Readonly<Record<string, string>>;
  readonly workspaceId: string;
  readonly expectedNodeId: string;
}): Promise<{ readonly sessionId: string; readonly executorNodeId: string } | null> => {
  const base = input.serverUrl.replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/api/sessions`, {
      method: "GET",
      headers: input.authHeaders,
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const sessionsField =
      typeof body === "object" && body !== null ? Reflect.get(body, "sessions") : undefined;
    const list: ReadonlyArray<unknown> = Array.isArray(body)
      ? body
      : Array.isArray(sessionsField)
        ? sessionsField
        : [];
    for (const item of list) {
      if (typeof item !== "object" || item === null) continue;
      const wsId = Reflect.get(item, "sealantWorkspaceId");
      const nodeId = Reflect.get(item, "executorNodeId");
      const id = Reflect.get(item, "id");
      if (
        wsId === input.workspaceId &&
        nodeId === input.expectedNodeId &&
        typeof id === "string" &&
        id.length > 0
      ) {
        return { sessionId: id, executorNodeId: nodeId };
      }
    }
    return null;
  } catch {
    return null;
  }
};

const bridgeStdioToWebSocket = async (input: {
  readonly wsUrl: string;
  readonly stdin: NodeJS.ReadableStream;
  readonly stdout: NodeJS.WritableStream;
  readonly renew?: () => Promise<boolean>;
  readonly renewIntervalMs?: number;
}): Promise<number> => {
  const ws = new WebSocket(input.wsUrl);
  ws.binaryType = "nodebuffer";

  // Buffer any early server frames (such as the SSH-2.0 banner on fast 127.0.0.1 loopback)
  // that arrive before the open promise resolves.
  let openResolved = false;
  const earlyFrames: Array<Buffer> = [];
  const onWsMessage = (raw: RawData, isBinary: boolean) => {
    if (!isBinary) return;
    const buf = Buffer.isBuffer(raw)
      ? raw
      : Array.isArray(raw)
        ? Buffer.concat(raw)
        : Buffer.from(raw);
    if (openResolved) {
      input.stdout.write(buf);
    } else {
      earlyFrames.push(buf);
    }
  };
  ws.on("message", onWsMessage);

  const opened = await new Promise<boolean>((resolve) => {
    ws.once("open", () => resolve(true));
    ws.once("error", () => resolve(false));
    ws.once("close", () => resolve(false));
  });
  if (!opened) {
    ws.off("message", onWsMessage);
    try {
      ws.terminate();
    } catch {
      // ignore
    }
    return -1;
  }

  openResolved = true;
  for (const frame of earlyFrames.splice(0)) {
    input.stdout.write(frame);
  }

  let renewTimer: ReturnType<typeof setInterval> | null = null;
  if (input.renew !== undefined) {
    const renew = input.renew;
    renewTimer = setInterval(() => {
      void (async () => {
        const ok = await renew();
        if (!ok && ws.readyState === WebSocket.OPEN) {
          ws.close(4001, "ssh key validation failed");
        }
      })();
    }, input.renewIntervalMs ?? SSH_LEASE_RENEW_INTERVAL_MS);
    renewTimer.unref();
  }

  const { promise, resolve } = Promise.withResolvers<number>();
  let settled = false;
  const finish = (code: number) => {
    if (settled) return;
    settled = true;
    if (renewTimer !== null) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
    ws.off("message", onWsMessage);
    input.stdin.off("data", onStdinData);
    input.stdin.off("end", onStdinEnd);
    input.stdin.off("error", onStdinEnd);
    input.stdin.pause();
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(1000);
    }
    if (!input.stdout.writable) {
      resolve(code);
    } else {
      input.stdout.write(Buffer.alloc(0), () => resolve(code));
    }
  };

  const onStdinData = (chunk: Buffer | string) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    ws.send(buf, { binary: true });
  };
  const onStdinEnd = () => {
    finish(0);
  };

  ws.once("close", () => finish(0));
  ws.once("error", () => finish(1));

  input.stdin.on("data", onStdinData);
  input.stdin.once("end", onStdinEnd);
  input.stdin.once("error", onStdinEnd);

  return await promise;
};

const bridgeStdioToTcp = async (input: {
  readonly host: string;
  readonly port: number;
  readonly stdin: NodeJS.ReadableStream;
  readonly stdout: NodeJS.WritableStream;
}): Promise<number> =>
  await new Promise<number>((resolve) => {
    const sock = net.connect({ host: input.host, port: input.port });
    let settled = false;
    const onStdinData = (chunk: Buffer | string) => {
      if (!sock.destroyed && sock.writable) {
        sock.write(chunk);
      }
    };
    const onStdinEnd = () => {
      if (!sock.destroyed) sock.end();
    };
    const onStdinError = () => {
      finish(1);
    };
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      input.stdin.off("data", onStdinData);
      input.stdin.off("end", onStdinEnd);
      input.stdin.off("error", onStdinError);
      input.stdin.pause();
      if (!sock.destroyed) sock.destroy();
      if (!input.stdout.writable) {
        resolve(code);
      } else {
        input.stdout.write(Buffer.alloc(0), () => resolve(code));
      }
    };
    sock.on("data", (chunk: Buffer) => {
      input.stdout.write(chunk);
    });
    sock.once("connect", () => {
      input.stdin.on("data", onStdinData);
      input.stdin.once("end", onStdinEnd);
      input.stdin.once("error", onStdinError);
    });
    sock.once("end", () => finish(0));
    sock.once("close", () => finish(0));
    sock.once("error", () => finish(1));
  });

/**
 * Execute `mend ssh proxy` (ADR 0030 §7, SLNT-1587):
 * - With `--check`: exits 0 if the named workspace is hosted on this PC's running `mend node`
 *   (fast local check, zero server RTT), else exits 1 so OpenSSH connects straight to the server.
 * - Without `--check`: opens the loopback SSH fast path (`127.0.0.1:<port>/ssh?ticket=...`) with
 *   45s background lease renewal when hosted locally, or falls back seamlessly to direct TCP
 *   `<host>:<port>` (the Mend server SSH gateway) whenever remote, offline, or ticket fails.
 */
export const runSshProxyCommand = async (input: {
  readonly args: ReadonlyArray<string>;
  readonly defaultServerUrl?: string | null;
  readonly authHeaders?: Readonly<Record<string, string>> | null;
  readonly configPath?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: NodeJS.WritableStream;
  readonly renewIntervalMs?: number;
}): Promise<number> => {
  const parsed = parseSshProxyArgs(input.args);
  const workspaceId =
    parsed.workspaceId ?? (parsed.user === undefined ? null : workspaceIdFromSshUser(parsed.user));
  const serverUrl = parsed.serverUrl ?? input.defaultServerUrl ?? undefined;

  if (parsed.check) {
    if (workspaceId === null) return 1;
    const localState = await isWorkspaceHostedLocally({
      workspaceId,
      ...(serverUrl === undefined ? {} : { serverUrl }),
      ...(input.configPath === undefined ? {} : { configPath: input.configPath }),
      ...(input.stateDir === undefined ? {} : { stateDir: input.stateDir }),
      ...(input.env === undefined ? {} : { env: input.env }),
    });
    return localState !== null ? 0 : 1;
  }

  const stdin = input.stdin ?? process.stdin;
  const stdout = input.stdout ?? process.stdout;

  // Try the local loopback fast path first when workspace is hosted on this PC and credentials exist.
  if (
    workspaceId !== null &&
    serverUrl !== undefined &&
    input.authHeaders !== undefined &&
    input.authHeaders !== null
  ) {
    const localState = await isWorkspaceHostedLocally({
      workspaceId,
      serverUrl,
      ...(input.configPath === undefined ? {} : { configPath: input.configPath }),
      ...(input.stateDir === undefined ? {} : { stateDir: input.stateDir }),
      ...(input.env === undefined ? {} : { env: input.env }),
    });
    if (localState !== null) {
      const session = await findLocalSessionForWorkspace({
        serverUrl,
        authHeaders: input.authHeaders,
        workspaceId,
        expectedNodeId: localState.nodeId,
      });
      if (session !== null) {
        const target = await tryResolveLocalLoopbackTarget({
          serverUrl,
          authHeaders: input.authHeaders,
          sessionId: session.sessionId,
          executorNodeId: session.executorNodeId,
          workspaceId,
          kind: "ssh",
          ...(input.configPath === undefined ? {} : { configPath: input.configPath }),
          ...(input.stateDir === undefined ? {} : { stateDir: input.stateDir }),
          ...(input.env === undefined ? {} : { env: input.env }),
        });
        if (target !== null) {
          const authHeaders = input.authHeaders;
          const status = await bridgeStdioToWebSocket({
            wsUrl: target.wsUrl,
            stdin,
            stdout,
            renew: () =>
              renewLocalLoopbackTicket({
                serverUrl,
                authHeaders,
                sessionId: session.sessionId,
                ticketId: target.ticketId,
              }),
            ...(input.renewIntervalMs === undefined
              ? {}
              : { renewIntervalMs: input.renewIntervalMs }),
          });
          if (status >= 0) return status;
        }
      }
    }
  }

  // Seamless fallback to the Mend server's SSH gateway over TCP.
  if (parsed.host !== undefined && parsed.port !== undefined) {
    return await bridgeStdioToTcp({
      host: parsed.host,
      port: parsed.port,
      stdin,
      stdout,
    });
  }
  return 1;
};
