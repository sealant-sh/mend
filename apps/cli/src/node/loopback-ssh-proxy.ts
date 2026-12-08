import { WebSocket, type RawData } from "ws";

import {
  isWorkspaceHostedLocally,
  renewLocalLoopbackTicket,
  tryResolveLocalLoopbackTarget,
} from "./loopback-client.ts";
import { discoverLocalNodeLoopbackState } from "./loopback-state.ts";

export interface SshProxyArgs {
  readonly check: boolean;
  readonly host?: string;
  readonly port?: number;
  readonly user?: string;
  readonly workspaceId?: string;
  readonly serverUrl?: string;
}

const SSH_LEASE_RENEW_INTERVAL_MS = 45_000;

/** Normalize a Mend server base URL so cross-server comparisons ignore trailing slashes and host case. */
export const normalizeProxyServerUrl = (raw: string): string => {
  const trimmed = raw.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname}`;
  } catch {
    return trimmed;
  }
};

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
    // Include retained sessions so settled sessions with resumed shells/Services work over local SSH.
    const res = await fetch(`${base}/api/sessions?retained=1`, {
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

const rawDataToBuffer = (raw: RawData): Buffer =>
  Buffer.isBuffer(raw)
    ? raw
    : Array.isArray(raw)
      ? Buffer.concat(raw)
      : Buffer.from(new Uint8Array(raw));

const bridgeStdioToWebSocket = async (input: {
  readonly wsUrl: string;
  readonly stdin: NodeJS.ReadableStream;
  readonly stdout: NodeJS.WritableStream;
  readonly renew?: () => Promise<boolean>;
  readonly renewIntervalMs?: number;
}): Promise<number> => {
  const ws = new WebSocket(input.wsUrl);
  ws.binaryType = "nodebuffer";

  // Attach message listener immediately so server SSH banner bytes arriving in the same tick as
  // WebSocket open are never lost before `await opened` resumes.
  let openResolved = false;
  const earlyMessages: Array<Buffer> = [];
  const onWsMessage = (raw: RawData) => {
    const buf = rawDataToBuffer(raw);
    if (!openResolved) {
      earlyMessages.push(buf);
      return;
    }
    input.stdout.write(buf);
  };
  ws.on("message", onWsMessage);

  const opened = await new Promise<boolean>((resolve) => {
    const onOpen = () => {
      ws.off("error", onErr);
      ws.off("close", onClose);
      resolve(true);
    };
    const onErr = () => {
      ws.off("open", onOpen);
      ws.off("close", onClose);
      resolve(false);
    };
    const onClose = () => {
      ws.off("open", onOpen);
      ws.off("error", onErr);
      resolve(false);
    };
    ws.once("open", onOpen);
    ws.once("error", onErr);
    ws.once("close", onClose);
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
  for (const buf of earlyMessages) {
    input.stdout.write(buf);
  }
  earlyMessages.length = 0;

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

const resolveMatchingAuthHeaders = (input: {
  readonly targetServerUrl?: string;
  readonly configuredServerUrl?: string | null;
  readonly authHeaders?: Readonly<Record<string, string>> | null;
}): Readonly<Record<string, string>> | null => {
  if (input.authHeaders === undefined || input.authHeaders === null) return null;
  if (
    input.targetServerUrl !== undefined &&
    input.configuredServerUrl !== undefined &&
    input.configuredServerUrl !== null &&
    normalizeProxyServerUrl(input.targetServerUrl) !==
      normalizeProxyServerUrl(input.configuredServerUrl)
  ) {
    // Never send a bearer token minted for one Mend server to a different `--server` URL.
    return null;
  }
  return input.authHeaders;
};

/**
 * Execute `mend ssh proxy` (ADR 0030 §7, SLNT-1587):
 * - With `--check`: exits 0 only when the user has matching Mend credentials for `--server` and
 *   the named workspace is hosted on this PC's running `mend node` (zero server RTT); otherwise
 *   exits 1 so OpenSSH connects straight to the Mend server gateway under `Host <alias>`.
 * - Without `--check`: OpenSSH has already matched `Match host <alias>` and selected
 *   `HostKeyAlias <alias>-local`, so proxy mode strictly opens the local loopback SSH WebSocket
 *   (`127.0.0.1:<port>/ssh?ticket=...`) with 45s lease renewal and NEVER falls back to raw TCP
 *   against the server gateway (which would present a different host key under `<alias>-local`).
 */
export const runSshProxyCommand = async (input: {
  readonly args: ReadonlyArray<string>;
  readonly defaultServerUrl?: string | null;
  readonly configuredServerUrl?: string | null;
  readonly authHeaders?: Readonly<Record<string, string>> | null;
  readonly configPath?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: NodeJS.WritableStream;
  readonly stderr?: NodeJS.WritableStream;
  readonly renewIntervalMs?: number;
}): Promise<number> => {
  const parsed = parseSshProxyArgs(input.args);
  const workspaceId =
    parsed.workspaceId ?? (parsed.user === undefined ? null : workspaceIdFromSshUser(parsed.user));
  const serverUrl = parsed.serverUrl ?? input.defaultServerUrl ?? undefined;
  const authHeaders = resolveMatchingAuthHeaders({
    ...(serverUrl === undefined ? {} : { targetServerUrl: serverUrl }),
    configuredServerUrl: input.configuredServerUrl ?? input.defaultServerUrl ?? null,
    authHeaders: input.authHeaders ?? null,
  });

  if (parsed.check) {
    // Fail closed (exit 1 -> OpenSSH uses server gateway) when logged out, logged into a
    // different Mend server, or when this PC does not host the workspace locally.
    if (workspaceId === null || authHeaders === null) return 1;
    const localState = await isWorkspaceHostedLocally({
      workspaceId,
      kind: "ssh",
      ...(serverUrl === undefined ? {} : { serverUrl }),
      ...(input.configPath === undefined ? {} : { configPath: input.configPath }),
      ...(input.stateDir === undefined ? {} : { stateDir: input.stateDir }),
      ...(input.env === undefined ? {} : { env: input.env }),
    });
    return localState !== null ? 0 : 1;
  }

  const stdin = input.stdin ?? process.stdin;
  const stdout = input.stdout ?? process.stdout;
  const stderr = input.stderr ?? process.stderr;
  const failProxy = (message: string): number => {
    stderr.write(`mend ssh proxy: ${message}\n`);
    return 255;
  };

  if (workspaceId === null) {
    return failProxy("missing workspace id (--user ws-<id> or --workspace <id>).");
  }
  if (serverUrl === undefined) {
    return failProxy("missing Mend server URL (--server <url>).");
  }
  if (authHeaders === null) {
    return failProxy(
      `not signed in to ${serverUrl}; run \`mend login\` for that server or connect via the server gateway.`,
    );
  }

  // `--check` already verified local placement; read loopback state directly without re-probing Docker.
  const localState = discoverLocalNodeLoopbackState({
    expectedServerUrl: serverUrl,
    ...(input.configPath === undefined ? {} : { configPath: input.configPath }),
    ...(input.stateDir === undefined ? {} : { stateDir: input.stateDir }),
    ...(input.env === undefined ? {} : { env: input.env }),
  });
  if (localState === null) {
    return failProxy("local paired computer loopback listener is not running.");
  }

  const session = await findLocalSessionForWorkspace({
    serverUrl,
    authHeaders,
    workspaceId,
    expectedNodeId: localState.nodeId,
  });
  if (session === null) {
    return failProxy(
      `no local session found for workspace ${workspaceId} on paired node ${localState.nodeId}.`,
    );
  }

  const target = await tryResolveLocalLoopbackTarget({
    serverUrl,
    authHeaders,
    sessionId: session.sessionId,
    executorNodeId: session.executorNodeId,
    workspaceId,
    kind: "ssh",
    skipLocalProbe: true,
    ...(input.configPath === undefined ? {} : { configPath: input.configPath }),
    ...(input.stateDir === undefined ? {} : { stateDir: input.stateDir }),
    ...(input.env === undefined ? {} : { env: input.env }),
  });
  if (target === null) {
    return failProxy(
      "could not mint a local SSH attach ticket (check your registered SSH keys and session state).",
    );
  }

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
    ...(input.renewIntervalMs === undefined ? {} : { renewIntervalMs: input.renewIntervalMs }),
  });
  if (status < 0) {
    return failProxy("failed to open local loopback SSH connection to mend node.");
  }
  return status;
};
