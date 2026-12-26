import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { Duplex } from "node:stream";

import { type ComputeNodeRuntime, NODE_IMAGE_PROJECT_ENV } from "@mend/domain/workbench";
import { HOST_VM_LABEL } from "@sealant/sdk/host-vm/runner";
import { Effect, Redacted, Schema, type Scope } from "effect";

import {
  BULK_CACHE_DEFAULT_ENV,
  bulkCacheMountSpec,
  removeBulkCacheVolumeArgs,
} from "./bulk-cache.ts";
import { isNodeDraining, resolveScopedNodeStateDir } from "./config.ts";
import {
  type ControlClientTls,
  generateControlTlsMaterial,
  readStagedClientTls,
  stageControlTlsFiles,
} from "./control-tls.ts";
import { createFencedPreservationManager } from "./fenced-preservation.ts";
import {
  buildLaunchHomeCredentialScript,
  isHomeCredentialProvider,
  isHomeScriptSuccessExit,
} from "./home-credentials.ts";
import type { HostVmAvailability, HostVmNodeExecutor } from "./host-vm-runtime.ts";
import {
  type LoadedImage,
  loadedImageReference,
  loadedImagesLedgerPath,
  readLoadedImages,
  supersededLoadedImages,
  writeLoadedImages,
} from "./loaded-images.ts";
import {
  createTarDigestVerifier,
  parseNormalizedContainerConfig,
  type VerifiedArchiveConfig,
  type VerifiedContainerConfig,
} from "./oci-tar-verify.ts";
import {
  type NodeCapabilitiesPayload,
  type NodeEventPayload,
  NodeImageManifestPayload,
  NodeLaunchResourceTunnelMetadata,
} from "./protocol.ts";
import {
  type ActiveWorkspaceTunnelInfo,
  createResourceTunnelManager,
  type OutboundResourceDatagramSender,
  RESOURCE_TUNNEL_GATEWAY_IP_LABEL,
  RESOURCE_TUNNEL_NETWORK_LABEL,
  RESOURCE_TUNNEL_REACH_SUBNET_LABEL,
} from "./resource-tunnel.ts";
import {
  createNodeWebSocket,
  createWebSocketDuplex,
  type NodeWsSocket,
  WS_READY_STATE_CONNECTING,
  WS_READY_STATE_OPEN,
} from "./ws-client.ts";

const STRICT_SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const CONTROL_SCOPE_LABEL = "sealant.control.scope";
const STOP_GRACE_LABEL = "sealant.stop.grace";
const NODE_MANAGED_LABEL = "mend.node.managed";
const NODE_ID_LABEL = "mend.node.node_id";
const NODE_RUN_ID_LABEL = "mend.node.run_id";
const NODE_WORKSPACE_ID_LABEL = "mend.node.workspace_id";
const NODE_CUSTOM_SSH_USER_LABEL = "mend.node.custom_ssh_user";
/** The Mend host a VM's capture relay serves, so a restarted daemon can serve it again. */
const NODE_CAPTURE_HOST_LABEL = "mend.node.capture_host";
const RECOVERY_MARKER_NAME = ".sealantd-recovery";
const SEALANTD_EXIT_NOTHING_TO_SAVE = 74;

const DEFAULT_STOP_GRACE_SECONDS = 30;
const CAPTURE_STOP_GRACE_SECONDS = 120;
const CONTAINER_STOP_TIMEOUT_SECONDS = 30;
const DEFAULT_READINESS_TIMEOUT_MS = 120_000;
const READINESS_POLL_INTERVAL_MS = 200;
const DAEMON_SHUTDOWN_GRACE_MS = 10_000;
const MAX_IMAGE_PULL_ATTEMPTS = 3;
const CONTROL_WSS_CONTAINER_PORT = 7443;
const CONTROL_WSS_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

const HARNESS_LAUNCH_COMMANDS: Readonly<Record<string, string>> = {
  opencode: "opencode",
  codex: "codex",
  "claude-code": "claude",
  pi: "pi",
  antigravity: "agy",
};

const CAPTURE_SOURCE_ONLY_ENV: ReadonlySet<string> = new Set(["SEALANT_CAPTURE_OWNER_MAP"]);

const defaultMaxWorkspaces = (totalMemBytes: number): number => {
  const gib = totalMemBytes / 1024 ** 3;
  if (gib <= 8) return 1;
  return Math.max(1, Math.min(32, Math.floor((gib - 4) / 4)));
};

const readCpuLoad1m = (): number => {
  const [load1m] = os.loadavg();
  return load1m !== undefined && Number.isFinite(load1m) && load1m >= 0
    ? Math.round(load1m * 100) / 100
    : 0;
};

export class NodeRuntimeError extends Schema.TaggedError<NodeRuntimeError>()("NodeRuntimeError", {
  code: Schema.NonEmptyString,
  message: Schema.String,
}) {}

export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface CommandOptions {
  readonly input?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly allowNonZero?: boolean;
}

export type CommandRunner = (
  command: string,
  args: ReadonlyArray<string>,
  options?: CommandOptions,
) => Promise<CommandResult>;

export interface ImagePullClient {
  readonly serverUrl: string;
  readonly nodeToken: Redacted.Redacted;
  readonly fetchImpl?: typeof fetch;
}

export interface DockerNodeRuntimeOptions {
  readonly nodeId: string;
  readonly stateDir: string;
  readonly agentVersion: string;
  readonly commandRunner?: CommandRunner;
  readonly imagePull?: ImagePullClient;
  readonly loadImageArchive?: (
    body: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
    onChunk?: (chunk: Uint8Array) => void,
  ) => Promise<string>;
  readonly readinessTimeoutMs?: number;
  readonly containerNamePrefix?: string;
  readonly rewriteLoopbackToHostGateway?: boolean;
  readonly resourceGatewayImage?: string;
  readonly resourceTunnelPlatform?: NodeJS.Platform;
  /** Maximum concurrent workspaces this node should accept from Mend Cloud. */
  readonly maxWorkspaces?: number;
  /**
   * The runtimes this computer offers, each only while it is available: both by default, one
   * when `mend node up --runtime` names it.
   */
  readonly runtimes?: ReadonlyArray<ComputeNodeRuntime>;
  /** Runs host-vm workspaces; absent, the node offers Docker only. */
  readonly hostVm?: {
    /** What the last probe observed (`probeNodeHostVm`); the heartbeat never probes. */
    readonly availability: () => HostVmAvailability;
    /** The executor, over this pairing's state and control-scope roots. */
    readonly createExecutor: (roots: {
      readonly nodeStateRoot: string;
      readonly controlsRoot: string;
      /** Where each VM's egress proxy keeps its admin socket: short, like `controlsRoot`. */
      readonly proxiesRoot: string;
      readonly runner: CommandRunner;
    }) => HostVmNodeExecutor;
  };
}

export interface DockerNodeRuntime {
  readonly probeCapabilities: () => Effect.Effect<NodeCapabilitiesPayload>;
  readonly handleRpc: (
    method: string,
    params: Readonly<Record<string, unknown>> | undefined,
  ) => Effect.Effect<unknown, NodeRuntimeError>;
  readonly openControlSocket: (
    resourceId: string,
  ) => Effect.Effect<Duplex, NodeRuntimeError, Scope.Scope>;
  readonly openForwardSocket: (input: {
    readonly resourceId: string;
    readonly port: number;
    readonly host?: string;
    readonly protocol: "tcp" | "udp";
  }) => Effect.Effect<net.Socket, NodeRuntimeError, Scope.Scope>;
  readonly watchExits: (
    onExit: (event: Extract<NodeEventPayload, { readonly type: "runtime-exit" }>) => void,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly watchSidecarRestarts?: () => Effect.Effect<void, never, Scope.Scope>;
  readonly locateLocalContainer?: (query: {
    readonly runId?: string;
    readonly workspaceId?: string;
  }) => Promise<{ readonly resourceId: string; readonly runId: string } | null>;
  readonly deliverResourceDatagram?: (streamId: number, payload: Uint8Array) => void;
  readonly attachResourceDatagramSender?: (sender: OutboundResourceDatagramSender) => () => void;
  readonly reconcileRunningContainers: () => Effect.Effect<void>;
  readonly closeRelays: () => Effect.Effect<void>;
  readonly stopAllManagedContainers: () => Effect.Effect<ReadonlyArray<string>>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const asStringRecord = (value: unknown): Readonly<Record<string, string>> => {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
};

const normalizeToken = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 48);

const buildContainerName = (prefix: string, runId: string | undefined): string => {
  if (runId !== undefined) {
    const token = normalizeToken(runId) || "run";
    return `${prefix}-${token}`;
  }
  return `${prefix}-${crypto.randomBytes(6).toString("hex")}`;
};

const isNoSuchContainer = (message: string): boolean =>
  /no such container|no such object|not found/i.test(message);

const isNoSuchImage = (message: string): boolean =>
  /no such image|no such object|not found/i.test(message);

const stringArraysEqual = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const stringRecordsEqual = (
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean => {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) return false;
  }
  return true;
};

const containerConfigsEqual = (a: VerifiedContainerConfig, b: VerifiedContainerConfig): boolean =>
  stringArraysEqual(a.entrypoint, b.entrypoint) &&
  stringArraysEqual(a.cmd, b.cmd) &&
  stringArraysEqual(a.env, b.env) &&
  a.user === b.user &&
  a.workingDir === b.workingDir &&
  stringRecordsEqual(a.labels, b.labels);

const isEnoent = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

/**
 * Validate an existing private root directory (`controlsRoot` or `nodeStateRoot`) before dialing
 * through it or deleting inside/recursively removing it:
 * - Returns `"missing"` when absent (`ENOENT`), so delete paths treat it as already clean.
 * - Throws `NodeRuntimeError` if it is a symlink, non-directory, owned by another UID, or does not
 *   have mode `0700`.
 */
const assertOwnedPrivateRoot = (dirPath: string): "present" | "missing" => {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (error) {
    if (isEnoent(error)) return "missing";
    throw new NodeRuntimeError({
      code: "adapter-unavailable",
      message: `Failed to inspect root directory '${dirPath}': ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new NodeRuntimeError({
      code: "adapter-unavailable",
      message: `Refusing to use non-directory or symbolic link path '${dirPath}'.`,
    });
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new NodeRuntimeError({
      code: "adapter-unavailable",
      message: `Refusing to use directory '${dirPath}' owned by another user (uid ${String(stat.uid)}).`,
    });
  }
  if ((stat.mode & 0o777) !== 0o700) {
    throw new NodeRuntimeError({
      code: "adapter-unavailable",
      message: `Refusing to use directory '${dirPath}' with unsafe permissions (0${(stat.mode & 0o777).toString(8)}; expected 0700).`,
    });
  }
  return "present";
};

/**
 * A host-vm runner's control scope: made by sealant's storage for the runner's uid and this user's
 * group, setgid, closed to everyone else (2770). This user reaches the runner's `control.sock`
 * through that group; nobody outside it reaches anything there.
 */
const isSharedVmControlScope = (stat: fs.Stats): boolean =>
  stat.isDirectory() &&
  typeof process.getgid === "function" &&
  stat.gid === process.getgid() &&
  (stat.mode & 0o2000) !== 0 &&
  (stat.mode & 0o007) === 0;

const assertNotSymlinkIfPresent = (
  targetPath: string,
  requireOwnedUid: boolean,
  options: { readonly allowSharedVmScope?: boolean } = {},
): "present" | "missing" => {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (error) {
    if (isEnoent(error)) return "missing";
    throw new NodeRuntimeError({
      code: "adapter-unavailable",
      message: `Failed to inspect path '${targetPath}': ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  if (stat.isSymbolicLink()) {
    throw new NodeRuntimeError({
      code: "adapter-unavailable",
      message: `Refusing to use symbolic link path '${targetPath}'.`,
    });
  }
  if (
    requireOwnedUid &&
    typeof process.getuid === "function" &&
    stat.uid !== process.getuid() &&
    !(options.allowSharedVmScope === true && isSharedVmControlScope(stat))
  ) {
    throw new NodeRuntimeError({
      code: "adapter-unavailable",
      message: `Refusing to use path '${targetPath}' owned by another user (uid ${String(stat.uid)}).`,
    });
  }
  return "present";
};

const ensureDirMode = (dirPath: string, mode: number): void => {
  try {
    const existing = fs.lstatSync(dirPath);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new NodeRuntimeError({
        code: "adapter-unavailable",
        message: `Refusing to use non-directory or symbolic link path '${dirPath}'.`,
      });
    }
    if (typeof process.getuid === "function" && existing.uid !== process.getuid()) {
      throw new NodeRuntimeError({
        code: "adapter-unavailable",
        message: `Refusing to use directory '${dirPath}' owned by another user (uid ${String(existing.uid)}).`,
      });
    }
    fs.chmodSync(dirPath, mode);
    return;
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
  fs.mkdirSync(dirPath, { recursive: true, mode });
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new NodeRuntimeError({
      code: "adapter-unavailable",
      message: `Refusing to use non-directory or symbolic link path '${dirPath}'.`,
    });
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new NodeRuntimeError({
      code: "adapter-unavailable",
      message: `Refusing to use directory '${dirPath}' owned by another user (uid ${String(stat.uid)}).`,
    });
  }
  fs.chmodSync(dirPath, mode);
};

const ensurePrivateDir = (dirPath: string): void => ensureDirMode(dirPath, 0o700);

/**
 * Per-container `/run/sealant` directory mounted into a workspace: searchable (`0711`) so
 * non-root person-layout users can traverse to `session.sock` (`0666`), while never listable
 * and never writable except by its owner (matching Sealant's `CONTROL_SCOPE_SESSION_MODE`).
 */
const ensureTraversableDir = (dirPath: string): void => ensureDirMode(dirPath, 0o711);

/** Default child_process command runner (never invokes a shell). */
export const defaultCommandRunner: CommandRunner = (command, args, options = {}) =>
  new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(command, [...args], {
      stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      shell: false,
    });
    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onAbort = () => {
      if (!child.killed && child.exitCode === null) child.kill("SIGKILL");
      fail(new Error(`Command '${command}' aborted.`));
    };

    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!child.killed && child.exitCode === null) child.kill("SIGKILL");
        fail(
          new Error(
            `Command '${command} ${args[0] ?? ""}' timed out after ${options.timeoutMs}ms.`,
          ),
        );
      }, options.timeoutMs);
    }

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stdin?.on("error", () => {});

    child.once("error", (error) => fail(error));
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const exitCode = code ?? 1;
      if (exitCode !== 0 && options.allowNonZero !== true) {
        reject(
          new Error(
            stderr.trim().length > 0
              ? stderr.trim()
              : `${command} ${args[0] ?? ""} exited with status ${exitCode}`,
          ),
        );
        return;
      }
      resolve({ stdout, stderr, exitCode });
    });

    if (options.input !== undefined && child.stdin !== null) {
      child.stdin.end(options.input, "utf8");
    }
  });

const shutdownFinalDeadlineMs = (stopGraceMs: number): number | undefined => {
  const margin = Math.min(60_000, Math.max(5_000, Math.floor(stopGraceMs / 10)));
  const deadline = stopGraceMs - margin;
  return deadline < DAEMON_SHUTDOWN_GRACE_MS ? undefined : deadline;
};

const encodeCaptureOwnerMap = (ownerMap: unknown): string => {
  if (!isRecord(ownerMap)) return "";
  const gid = ownerMap["gid"];
  const worktreeUid = ownerMap["worktreeUid"];
  const rawPeople = ownerMap["people"];
  if (typeof gid !== "number" || typeof worktreeUid !== "number" || !Array.isArray(rawPeople)) {
    return "";
  }
  const entries: Array<readonly [string, number]> = [];
  for (const person of rawPeople) {
    if (isRecord(person) && typeof person["id"] === "string" && typeof person["uid"] === "number") {
      entries.push([person["id"], person["uid"]] as const);
    }
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const people = Object.fromEntries(entries);
  return JSON.stringify({ gid, worktree: worktreeUid, people });
};

/** Rewrite loopback URLs to `host.docker.internal` so a Linux bridge container can reach a local host server. */
export const rewriteContainerLoopbackUrl = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]"
    ) {
      parsed.hostname = "host.docker.internal";
      return parsed.toString().replace(/\/$/, rawUrl.endsWith("/") ? "/" : "");
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
};

/**
 * True when a capture/session-channel URL points at a loopback or single-label Compose/cluster
 * hostname (e.g. `http://mend:3106`) that a remote paired computer cannot dial directly.
 */
export const isPrivateCaptureEndpoint = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1") {
      return true;
    }
    return !host.includes(".") && !host.includes(":");
  } catch {
    return false;
  }
};

interface CaptureSocketRelay {
  readonly socketPath: string;
  readonly close: () => Promise<void>;
}

const FORWARDED_RELAY_HEADERS = new Set([
  "authorization",
  "content-type",
  "content-length",
  "content-md5",
  "accept",
  "range",
  "if-none-match",
  "if-match",
  "x-amz-content-sha256",
  "x-amz-date",
  "x-amz-security-token",
  "x-amz-sdk-checksum-algorithm",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
]);

const isForwardedRelayHeader = (lower: string): boolean =>
  FORWARDED_RELAY_HEADERS.has(lower) ||
  lower.startsWith("x-mend-") ||
  lower.startsWith("x-amz-checksum-");

const unlinkStaleUnixSocket = (socketPath: string): void => {
  if (!fs.existsSync(socketPath)) return;
  const stat = fs.lstatSync(socketPath);
  if (stat.isSymbolicLink() || stat.isDirectory()) {
    throw new NodeRuntimeError({
      code: "adapter-unavailable",
      message: `Refusing to replace non-socket path '${socketPath}'.`,
    });
  }
  fs.unlinkSync(socketPath);
};

const listenUnixHttpServer = async (server: http.Server, socketPath: string): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });
  // Container processes may run as a non-root UID; parent `controlDir` is mode 0700.
  fs.chmodSync(socketPath, 0o666);
};

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

/**
 * Canonicalize and validate a container-supplied Unix-socket HTTP target before forwarding it
 * under `${targetBasePath}${routePrefix}`: rejects scheme injection, backslashes, control chars,
 * and raw or percent-encoded dot-segments (`..` / `.`) that could escape the route boundary.
 */
export const resolveValidatedRelayPath = (
  rawUrl: string,
  routePrefix: "/api/nodes/channel" | "/api/nodes/storage",
  targetBase: URL,
): string | null => {
  if (
    !rawUrl.startsWith("/") ||
    rawUrl.startsWith("//") ||
    rawUrl.includes("\\") ||
    hasControlChar(rawUrl)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, "http://relay.invalid");
  } catch {
    return null;
  }
  if (parsed.origin !== "http://relay.invalid" || !parsed.pathname.startsWith("/")) {
    return null;
  }
  // Reject raw or percent-encoded dot-segments on the container-supplied path itself.
  const rawPathOnly = rawUrl.split(/[?#]/, 1)[0] ?? "";
  for (const segment of rawPathOnly.split("/")) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === ".." || decoded === "." || decoded.includes("/") || decoded.includes("\\")) {
      return null;
    }
  }
  const targetBasePath = targetBase.pathname.replace(/\/+$/, "");
  const expectedPrefix = `${targetBasePath}${routePrefix}`;
  let resolved: URL;
  try {
    resolved = new URL(`${expectedPrefix}${parsed.pathname}${parsed.search}`, targetBase.origin);
  } catch {
    return null;
  }
  if (resolved.origin !== targetBase.origin) return null;
  if (resolved.pathname !== expectedPrefix && !resolved.pathname.startsWith(`${expectedPrefix}/`)) {
    return null;
  }
  return `${resolved.pathname}${resolved.search}`;
};

/** Validate a `CONNECT` target on `/run/sealant/session.sock`: strictly `/git/transport` only. */
const isValidGitConnectTarget = (rawUrl: string | undefined): boolean => {
  if (rawUrl === undefined) return false;
  return rawUrl === "/git/transport";
};

/**
 * Host-side Unix-socket HTTP relays mounted inside a paired-node container:
 * - `/run/sealant/capture.sock`: routes `sealantd` capture requests (`Host: <captureHost>`) to
 *   `${serverUrl}/api/nodes/channel/*` and presigned object-store requests to
 *   `${serverUrl}/api/nodes/storage/*`.
 * - `/run/sealant/session.sock` (optional): routes staged Mend helper traffic (`mend mcp`,
 *   `mend pickup`, `mend-git-credential`) over HTTP and `mend-git-ssh` (`CONNECT /git/transport`)
 *   via `GET /api/nodes/channel/git/transport` (`Upgrade: mend-git`), so container tools work even
 *   when the Mend server is bound to loopback on Linux or behind host-only TLS/tunnels.
 */
export const startCaptureSocketRelay = async (input: {
  readonly socketPath: string;
  readonly sessionSocketPath?: string;
  readonly captureHost: string;
  readonly serverUrl: string;
}): Promise<CaptureSocketRelay> => {
  const targetBase = new URL(input.serverUrl);
  const targetBasePath = targetBase.pathname.replace(/\/+$/, "");
  const isHttps = targetBase.protocol === "https:";
  const reqFn = isHttps ? https.request : http.request;
  const captureHostLower = input.captureHost.toLowerCase();
  const activeConnectSockets = new Set<Duplex>();
  const activeConnectReqs = new Set<http.ClientRequest>();

  const trackConnectSocket = (socket: Duplex): void => {
    activeConnectSockets.add(socket);
    const untrack = () => {
      activeConnectSockets.delete(socket);
    };
    socket.once("close", untrack);
  };

  const proxyHttpRequest = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    routePrefix: "/api/nodes/channel" | "/api/nodes/storage",
  ): void => {
    const validatedPath = resolveValidatedRelayPath(req.url ?? "", routePrefix, targetBase);
    if (validatedPath === null) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Invalid relay path.");
      return;
    }

    const forwardHeaders: Record<string, string> = {
      host: targetBase.host,
    };
    for (const [key, val] of Object.entries(req.headers)) {
      if (val === undefined) continue;
      const lower = key.toLowerCase();
      if (isForwardedRelayHeader(lower)) {
        forwardHeaders[lower] = Array.isArray(val) ? val.join(", ") : val;
      }
    }

    const upstreamReq = reqFn(
      {
        protocol: targetBase.protocol,
        hostname: targetBase.hostname,
        port: targetBase.port || (isHttps ? 443 : 80),
        method: req.method ?? "GET",
        path: validatedPath,
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        res.end("mend node capture relay failed to reach Mend server");
      } else if (!res.destroyed) {
        res.destroy();
      }
    });

    req.on("aborted", () => {
      upstreamReq.destroy();
    });
    res.on("close", () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });

    if (req.method === "GET" || req.method === "HEAD") {
      upstreamReq.end();
    } else {
      req.pipe(upstreamReq);
    }
  };

  unlinkStaleUnixSocket(input.socketPath);
  const captureServer = http.createServer((req, res) => {
    const reqHost = (req.headers.host ?? "").trim().toLowerCase();
    const routePrefix = reqHost === captureHostLower ? "/api/nodes/channel" : "/api/nodes/storage";
    proxyHttpRequest(req, res, routePrefix);
  });
  await listenUnixHttpServer(captureServer, input.socketPath);

  let sessionServer: http.Server | undefined;
  const sessionSocketPath = input.sessionSocketPath;
  if (sessionSocketPath !== undefined) {
    try {
      unlinkStaleUnixSocket(sessionSocketPath);
      sessionServer = http.createServer((req, res) => {
        proxyHttpRequest(req, res, "/api/nodes/channel");
      });
      sessionServer.on("connect", (req, clientSocket, head) => {
        trackConnectSocket(clientSocket);
        if (!isValidGitConnectTarget(req.url)) {
          if (!clientSocket.destroyed) {
            clientSocket.write(
              "HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
            );
            clientSocket.end();
          }
          return;
        }
        const forwardHeaders: Record<string, string> = {
          host: targetBase.host,
          connection: "Upgrade",
          upgrade: "mend-git",
        };
        for (const [key, val] of Object.entries(req.headers)) {
          if (val === undefined) continue;
          const lower = key.toLowerCase();
          if (isForwardedRelayHeader(lower)) {
            forwardHeaders[lower] = Array.isArray(val) ? val.join(", ") : val;
          }
        }
        const upstreamReq = reqFn({
          protocol: targetBase.protocol,
          hostname: targetBase.hostname,
          port: targetBase.port || (isHttps ? 443 : 80),
          method: "GET",
          path: `${targetBasePath}/api/nodes/channel/git/transport`,
          headers: forwardHeaders,
        });
        activeConnectReqs.add(upstreamReq);
        const untrackReq = () => {
          activeConnectReqs.delete(upstreamReq);
        };
        upstreamReq.once("close", untrackReq);

        upstreamReq.once("upgrade", (_upstreamRes, upstreamSocket, upstreamHead) => {
          untrackReq();
          trackConnectSocket(upstreamSocket);
          if (clientSocket.destroyed) {
            upstreamSocket.destroy();
            return;
          }
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (upstreamHead.length > 0) clientSocket.write(upstreamHead);
          if (head.length > 0) upstreamSocket.write(head);
          clientSocket.on("error", () => {
            if (!upstreamSocket.destroyed) upstreamSocket.destroy();
          });
          upstreamSocket.on("error", () => {
            if (!clientSocket.destroyed) clientSocket.destroy();
          });
          clientSocket.pipe(upstreamSocket);
          upstreamSocket.pipe(clientSocket);
        });

        upstreamReq.once("response", (upstreamRes) => {
          untrackReq();
          const status = upstreamRes.statusCode ?? 502;
          const statusMessage = (upstreamRes.statusMessage || "Error").replace(/[\r\n]/g, " ");
          let headerText = `HTTP/1.1 ${String(status)} ${statusMessage}\r\n`;
          for (const [k, v] of Object.entries(upstreamRes.headers)) {
            if (v === undefined) continue;
            const lower = k.toLowerCase();
            if (lower === "connection" || lower === "transfer-encoding" || lower === "keep-alive") {
              continue;
            }
            const valStr = (Array.isArray(v) ? v.join(", ") : v).replace(/[\r\n]/g, " ");
            headerText += `${k}: ${valStr}\r\n`;
          }
          headerText += "connection: close\r\n\r\n";
          if (!clientSocket.destroyed) {
            clientSocket.write(headerText);
            upstreamRes.pipe(clientSocket);
          } else {
            upstreamRes.resume();
          }
        });

        upstreamReq.once("error", () => {
          untrackReq();
          if (!clientSocket.destroyed) {
            clientSocket.write(
              "HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
            );
            clientSocket.end();
          }
        });

        clientSocket.once("close", () => {
          upstreamReq.destroy();
        });
        upstreamReq.end();
      });
      await listenUnixHttpServer(sessionServer, sessionSocketPath);
    } catch (error) {
      await new Promise<void>((resolve) => {
        captureServer.close(() => resolve());
        captureServer.closeAllConnections();
      });
      fs.rmSync(input.socketPath, { force: true });
      throw error;
    }
  }

  let closed = false;
  return {
    socketPath: input.socketPath,
    close: async () => {
      if (closed) return;
      closed = true;
      for (const req of Array.from(activeConnectReqs)) {
        req.destroy();
      }
      activeConnectReqs.clear();
      for (const sock of Array.from(activeConnectSockets)) {
        if (!sock.destroyed) sock.destroy();
      }
      activeConnectSockets.clear();
      const servers: Array<readonly [http.Server, string]> = [[captureServer, input.socketPath]];
      if (sessionServer !== undefined && sessionSocketPath !== undefined) {
        servers.push([sessionServer, sessionSocketPath]);
      }
      await Promise.all(
        servers.map(async ([srv, sockPath]) => {
          await new Promise<void>((resolve) => {
            srv.close(() => resolve());
            srv.closeAllConnections();
          });
          try {
            fs.rmSync(sockPath, { force: true });
          } catch {
            // Ignore already-removed socket file.
          }
        }),
      );
    },
  };
};

const normalizeArch = (arch: string): string => {
  if (arch === "x64" || arch === "x86_64") return "amd64";
  if (arch === "aarch64") return "arm64";
  return arch;
};

const parseLoadedImageRefs = (stdout: string): ReadonlyArray<string> => {
  const refs: Array<string> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    const named = /^Loaded image:\s+(.+)$/i.exec(trimmed);
    if (named?.[1] !== undefined && named[1].trim().length > 0) {
      refs.push(named[1].trim());
      continue;
    }
    const byId = /^Loaded image ID:\s+(sha256:[a-f0-9]{64})$/i.exec(trimmed);
    if (byId?.[1] !== undefined) {
      refs.push(byId[1]);
    }
  }
  return refs;
};

const pipeStreamToDockerLoad = async (
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  onChunk?: (chunk: Uint8Array) => void,
): Promise<string> =>
  new Promise<string>((resolve, reject) => {
    const child = spawn("docker", ["image", "load"], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    const reader = body.getReader();
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!child.killed && child.exitCode === null) child.kill("SIGKILL");
      reject(error);
    };

    const onAbort = () => fail(new Error("Image load aborted."));
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    child.stdin.on("error", () => {});
    child.once("error", (error) => fail(error));
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if ((code ?? 1) !== 0) {
        reject(new Error(stderr || `docker image load exited with status ${String(code)}`));
        return;
      }
      resolve(stdout);
    });

    void (async () => {
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          if (settled) return;
          onChunk?.(next.value);
          if (!child.stdin.write(next.value)) {
            await new Promise<void>((res, rej) => {
              const onDrain = () => {
                child.stdin.off("error", onErr);
                child.stdin.off("close", onErr);
                res();
              };
              const onErr = (err?: Error) => {
                child.stdin.off("drain", onDrain);
                rej(err ?? new Error("docker image load stdin closed early."));
              };
              child.stdin.once("drain", onDrain);
              child.stdin.once("error", onErr);
              child.stdin.once("close", onErr);
            });
          }
        }
        if (!settled) child.stdin.end();
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        await reader.cancel(err).catch(() => undefined);
        fail(err);
      }
    })();
  });

const canConnectUnixSocket = (socketPath: string): Promise<boolean> =>
  new Promise((resolve) => {
    const sock = net.createConnection(socketPath);
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
    sock.setTimeout(READINESS_POLL_INTERVAL_MS, () => finish(false));
  });

const sleepMs = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Build a shell script to write one plain credential file (stdin carries base64 bytes, never argv). */
const buildPlainCredentialFileScript = (filePath: string, mode: string): string => {
  if (!/^[A-Za-z0-9_$/.-]+$/.test(filePath)) {
    throw new NodeRuntimeError({
      code: "credential-file-injection-failed",
      message: `Credential file path '${filePath}' contains disallowed characters.`,
    });
  }
  if (!/^[0-7]{3,4}$/.test(mode)) {
    throw new NodeRuntimeError({
      code: "credential-file-injection-failed",
      message: `Credential file mode '${mode}' is not a valid octal mode.`,
    });
  }
  return `umask 077 && mkdir -p "$(dirname "${filePath}")" && base64 -d > "${filePath}" && chmod ${mode} "${filePath}"`;
};

const normalizeInspectField = (value: string | undefined): string => {
  const trimmed = (value ?? "").trim();
  return trimmed === "<no value>" ? "" : trimmed;
};

/** The immutable digest a launch publication names, from `image.digest` or `digestReference`. */
const publicationDigest = (publication: Record<string, unknown>): string | undefined => {
  const image = isRecord(publication["image"]) ? publication["image"] : undefined;
  const digest = asString(image?.["digest"]);
  if (digest !== undefined && STRICT_SHA256_RE.test(digest)) return digest;
  const digestReference = asString(image?.["digestReference"]);
  if (digestReference === undefined || !digestReference.includes("@sha256:")) return undefined;
  const fromReference = digestReference.slice(digestReference.indexOf("@") + 1);
  return STRICT_SHA256_RE.test(fromReference) ? fromReference : undefined;
};

/**
 * The project a launch is for (`NODE_IMAGE_PROJECT_ENV`). Mend sets it in the create's env, which
 * sealant hands the node as the blueprint's `runtime.userEnv`; `runtime.env` is read too.
 */
const launchProject = (runtimeCfg: Record<string, unknown>): string | undefined =>
  asString(asStringRecord(runtimeCfg["userEnv"])[NODE_IMAGE_PROJECT_ENV]) ??
  asString(asStringRecord(runtimeCfg["env"])[NODE_IMAGE_PROJECT_ENV]);

/**
 * A VM runner's control scope, derived from its name as a container's is: short, so
 * `<scope>/capture.sock` stays inside the Unix socket path limit.
 */
const vmControlScope = (name: string): string =>
  `s-${crypto.createHash("sha256").update(name).digest("hex").slice(0, 12)}`;

/** The prefix of every VM runner's name: a resource id with it names a VM, not a container. */
const VM_RUNNER_PREFIX = "mend-vm-";

/**
 * A run's VM runner: short and derived from the run, as a container's name is, so its proxy's
 * admin socket (`<proxies root>/<name>-proxy/proxy-admin.sock`) stays inside sun_path.
 */
const vmRunnerName = (runId: string): string =>
  `${VM_RUNNER_PREFIX}${crypto.createHash("sha256").update(runId).digest("hex").slice(0, 12)}`;

/** How long a VM's guest has to power off when stopped (the runner's `--shutdown-grace-secs`). */
const HOST_VM_SHUTDOWN_GRACE_MS = 20_000;

/**
 * A host-vm workspace's boot environment, in the order a Docker workspace's `-e` flags take
 * (later wins): `bootEnv` holds every lane, `recoveryBootEnv` only what a recovery boot reads (no
 * clone auth, platform env or connected-account env). What a container gets from its mounts the
 * guest decides itself: it dials the capture relay over vsock (`capture.sock` in the control
 * scope), sets its own `MEND_SESSION_ENDPOINT` onto `session.sock`, and receives its secrets in
 * the staged launch file, never as a file a variable points at.
 */
export const hostVmBootEnv = (input: {
  readonly params: Readonly<Record<string, unknown>>;
  readonly blueprint: Readonly<Record<string, unknown>>;
}): {
  readonly bootEnv: Readonly<Record<string, string>>;
  readonly recoveryBootEnv: Readonly<Record<string, string>>;
} => {
  const { params, blueprint } = input;
  const runtimeCfg = isRecord(blueprint["runtime"]) ? blueprint["runtime"] : {};
  const sources = isRecord(blueprint["sources"]) ? blueprint["sources"] : undefined;
  const source = isRecord(sources?.["workspace"]) ? sources["workspace"] : undefined;
  const sourceKind = asString(source?.["kind"]);
  const plain: Array<readonly [string, string]> = [];
  const secret: Array<readonly [string, string]> = [];

  for (const [k, v] of Object.entries(asStringRecord(runtimeCfg["userEnv"]))) {
    if (k !== NODE_IMAGE_PROJECT_ENV) plain.push([k, v]);
  }
  if (sourceKind === "capture" && source !== undefined) {
    const endpoint = asString(source["endpoint"]);
    if (endpoint === undefined) {
      throw new NodeRuntimeError({
        code: "invalid-launch",
        message: "Capture workspace source is missing endpoint.",
      });
    }
    plain.push(["SEALANT_WORKSPACE_SOURCE", "capture"], ["SEALANT_CAPTURE_ENDPOINT", endpoint]);
    const launchId = asString(params["launchId"]);
    if (launchId !== undefined) plain.push(["SEALANT_CAPTURE_LAUNCH_ID", launchId]);
    const worktreeId = asString(source["worktreeId"]);
    if (worktreeId !== undefined) plain.push(["SEALANT_CAPTURE_WORKTREE_ID", worktreeId]);
    const harnessHome = asString(source["harnessHome"]);
    if (harnessHome !== undefined) plain.push(["SEALANT_CAPTURE_HARNESS_HOME", harnessHome]);
    // The node's relay speaks plain HTTP on capture.sock and carries the TLS itself.
    plain.push(["SEALANT_CAPTURE_ALLOW_PLAINTEXT", "true"]);
    const transport = isRecord(source["transport"]) ? source["transport"] : undefined;
    const channelCaPem = asString(transport?.["channelCaPem"]);
    if (channelCaPem !== undefined) plain.push(["SEALANT_CAPTURE_CA_PEM", channelCaPem]);
    const objectCaPem = asString(transport?.["objectCaPem"]);
    if (objectCaPem !== undefined) plain.push(["SEALANT_CAPTURE_OBJECT_CA_PEM", objectCaPem]);
    const finalDeadline = shutdownFinalDeadlineMs(HOST_VM_SHUTDOWN_GRACE_MS);
    if (finalDeadline !== undefined) {
      plain.push(["SEALANT_SHUTDOWN_FINAL_DEADLINE_MS", String(finalDeadline)]);
    }
  } else if (sourceKind === "git" && source !== undefined) {
    const repoUrl = asString(source["url"]);
    if (repoUrl !== undefined) plain.push(["SEALANT_WORKSPACE_REPO_URL", repoUrl]);
    const repoRef = asString(source["ref"]);
    if (repoRef !== undefined) plain.push(["SEALANT_WORKSPACE_REPO_REF", repoRef]);
    const cloneAuth = isRecord(params["workspaceCloneAuth"])
      ? params["workspaceCloneAuth"]
      : undefined;
    if (cloneAuth?.["type"] === "http-token") {
      const username = asString(cloneAuth["username"]);
      const token = asString(cloneAuth["token"]);
      if (username !== undefined) secret.push(["SEALANT_WORKSPACE_HTTP_USERNAME", username]);
      if (token !== undefined) secret.push(["SEALANT_WORKSPACE_HTTP_TOKEN", token]);
    }
  }
  const workspaceRoot = asString(runtimeCfg["workspaceRoot"]);
  if (workspaceRoot !== undefined) plain.push(["SEALANT_WORKSPACE_ROOT", workspaceRoot]);
  const workingDirectory = asString(runtimeCfg["workingDirectory"]);
  if (workingDirectory !== undefined) plain.push(["SEALANT_WORKING_DIRECTORY", workingDirectory]);
  plain.push(["SEALANT_CONTROL_SOCKET", "/run/sealant/control.sock"]);
  plain.push(["SEALANT_OCI_RUNTIME", asString(runtimeCfg["ociRuntime"]) ?? "runc"]);
  const harness = isRecord(blueprint["harness"]) ? blueprint["harness"] : undefined;
  const harnessId = asString(harness?.["id"]);
  const launchCmd = harnessId === undefined ? undefined : HARNESS_LAUNCH_COMMANDS[harnessId];
  if (harnessId !== undefined && launchCmd !== undefined) {
    plain.push(
      ["SEALANT_HARNESS_BANNER", `Starting ${harnessId} workspace`],
      ["SEALANT_HARNESS_LAUNCH_COMMAND", launchCmd],
    );
  }
  const captureHarnessHome =
    sourceKind === "capture" ? asString(source?.["harnessHome"]) : undefined;
  for (const [k, v] of Object.entries(asStringRecord(runtimeCfg["env"]))) {
    if (CAPTURE_SOURCE_ONLY_ENV.has(k) || k === NODE_IMAGE_PROJECT_ENV) continue;
    if (captureHarnessHome !== undefined && k === "SEALANT_CAPTURE_HARNESS_HOME") continue;
    plain.push([k, v]);
  }
  const telemetry = isRecord(params["telemetry"]) ? params["telemetry"] : undefined;
  const telemetryEnv: ReadonlyArray<readonly [string, string | undefined]> = [
    ["SEALANT_TRACEPARENT", asString(telemetry?.["traceparent"])],
    ["SEALANT_TRACESTATE", asString(telemetry?.["tracestate"])],
    ["SEALANT_SENTRY_DSN", asString(telemetry?.["sentryDsn"])],
    ["SEALANT_SENTRY_ENVIRONMENT", asString(telemetry?.["environment"])],
    ["SEALANT_SENTRY_RELEASE", asString(telemetry?.["release"])],
  ];
  for (const [k, v] of telemetryEnv) {
    if (v !== undefined) plain.push([k, v]);
  }
  for (const [k, v] of Object.entries(asStringRecord(params["platformEnv"]))) secret.push([k, v]);
  for (const [k, v] of Object.entries(asStringRecord(params["credentialEnv"]))) secret.push([k, v]);
  // The guest's own dockerd: the runner adds DOCKER_HOST; nothing else may point Docker elsewhere.
  const tooling = isRecord(blueprint["tooling"]) ? blueprint["tooling"] : undefined;
  const services = isRecord(tooling?.["services"]) ? tooling["services"] : undefined;
  const docker = isRecord(services?.["docker"]) ? services["docker"] : undefined;
  const last: Array<readonly [string, string]> = [];
  if (docker?.["enabled"] === true) {
    last.push(
      ["DOCKER_CONTEXT", ""],
      ["DOCKER_TLS_CERTDIR", ""],
      ["DOCKER_TLS_VERIFY", ""],
      ["DOCKER_CERT_PATH", ""],
    );
  }
  // The capture owner map after every lane, so nothing overrides it.
  if (sourceKind === "capture" && source !== undefined) {
    last.push(["SEALANT_CAPTURE_OWNER_MAP", encodeCaptureOwnerMap(source["ownerMap"])]);
  }
  return {
    bootEnv: Object.fromEntries([...plain, ...secret, ...last]),
    recoveryBootEnv: Object.fromEntries([...plain, ...last]),
  };
};

/**
 * Create a local Docker runtime executor implementing the node side of Sealant's
 * `PairedNodeRuntimeAdapter` RPC, control/forward stream, and exit-watch contracts.
 */
export const createDockerNodeRuntime = (options: DockerNodeRuntimeOptions): DockerNodeRuntime => {
  const runner = options.commandRunner ?? defaultCommandRunner;
  const loadImageArchive = options.loadImageArchive ?? pipeStreamToDockerLoad;
  const readinessTimeoutMs = options.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
  const prefix = options.containerNamePrefix ?? "mend-node";
  const rewriteLoopback = options.rewriteLoopbackToHostGateway ?? true;
  const nodeStateRoot = resolveScopedNodeStateDir(options.stateDir, options.nodeId);
  const preferredControlsRoot = path.join(nodeStateRoot, "c");
  // Unix domain sockets have a hard 104-byte (macOS) / 108-byte (Linux) sun_path limit.
  // If `stateDir` is unusually deep, place the per-node socket root in `os.tmpdir()` while
  // keeping it strictly scoped to this node and mode 0700.
  const MAX_UNIX_SOCKET_PATH_BYTES = 96;
  const worstCaseSocketLen = Buffer.byteLength(
    path.join(preferredControlsRoot, "s-0123456789ab", "capture.sock"),
    "utf8",
  );
  const tmpScopeHash = crypto
    .createHash("sha256")
    .update(
      `${typeof process.getuid === "function" ? String(process.getuid()) : "0"}:${nodeStateRoot}`,
    )
    .digest("hex")
    .slice(0, 12);
  const controlsRoot =
    worstCaseSocketLen <= MAX_UNIX_SOCKET_PATH_BYTES
      ? preferredControlsRoot
      : path.join(os.tmpdir(), `mn-${tmpScopeHash}`);
  const secretsRoot = path.join(nodeStateRoot, "secrets");
  const controlTlsServerRoot = path.join(nodeStateRoot, "control-tls-server");
  const controlTlsClientRoot = path.join(nodeStateRoot, "control-tls-client");
  const legacyControlsRoot = path.join(options.stateDir, "controls");
  const legacySecretsRoot = path.join(options.stateDir, "secrets");
  const legacyControlTlsServerRoot = path.join(options.stateDir, "control-tls-server");
  const legacyControlTlsClientRoot = path.join(options.stateDir, "control-tls-client");
  const controlScopeByContainer = new Map<string, string>();
  const containerNameByContainer = new Map<string, string>();
  const captureRelayByContainer = new Map<string, CaptureSocketRelay>();
  const controlWssPortByContainer = new Map<string, number>();
  const controlClientTlsByScope = new Map<string, ControlClientTls>();
  // A VM proxy's admin socket, `<root>/mend-vm-<12>-proxy/proxy-admin.sock`, under the same limit.
  const preferredProxiesRoot = path.join(nodeStateRoot, "p");
  const proxiesRoot =
    Buffer.byteLength(
      path.join(preferredProxiesRoot, "mend-vm-0123456789ab-proxy", "proxy-admin.sock"),
      "utf8",
    ) <= MAX_UNIX_SOCKET_PATH_BYTES
      ? preferredProxiesRoot
      : path.join(os.tmpdir(), `mnp-${tmpScopeHash}`);
  const vmExecutor = options.hostVm?.createExecutor({
    nodeStateRoot,
    controlsRoot,
    proxiesRoot,
    runner,
  });
  const resourceTunnel = createResourceTunnelManager({
    nodeId: options.nodeId,
    nodeStateRoot,
    runner,
    ...(options.resourceGatewayImage === undefined
      ? {}
      : { gatewayImage: options.resourceGatewayImage }),
    ...(options.resourceTunnelPlatform === undefined
      ? {}
      : { platform: options.resourceTunnelPlatform }),
  });
  const decodeLaunchResourceTunnel = Schema.decodeUnknownResult(NodeLaunchResourceTunnelMetadata);
  let revoked = false;
  let shuttingDown = false;
  const inFlightLaunches = new Set<{
    readonly abort: () => void;
    readonly settled: Promise<void>;
  }>();

  type OwnedContainerCheck =
    | { readonly status: "missing" }
    | { readonly status: "foreign"; readonly id: string; readonly name: string }
    | {
        readonly status: "owned";
        readonly id: string;
        readonly name: string;
        readonly running: boolean;
        readonly controlScope: string;
        readonly runId: string | undefined;
        readonly customSshUser: boolean;
        /** A host-vm runner: its name is the workspace's resource id. */
        readonly hostVm: boolean;
        readonly captureHost: string | undefined;
      };

  /**
   * Centralized ownership check for every container operation: verifies `mend.node.managed=true`,
   * `mend.node.node_id=<nodeId>`, and (when specified) `mend.node.run_id=<expectedRunId>`.
   */
  const verifyOwnedContainer = async (
    idOrName: string,
    expectedRunId?: string,
    signal?: AbortSignal,
  ): Promise<OwnedContainerCheck> => {
    let stdout: string;
    try {
      const res = await runner(
        "docker",
        [
          "inspect",
          "--format",
          `{{.Id}}\t{{.Name}}\t{{.State.Running}}\t{{index .Config.Labels "${NODE_MANAGED_LABEL}"}}\t{{index .Config.Labels "${NODE_ID_LABEL}"}}\t{{index .Config.Labels "${NODE_RUN_ID_LABEL}"}}\t{{index .Config.Labels "${CONTROL_SCOPE_LABEL}"}}\t{{index .Config.Labels "${NODE_CUSTOM_SSH_USER_LABEL}"}}\t{{index .Config.Labels "${HOST_VM_LABEL}"}}\t{{index .Config.Labels "${NODE_CAPTURE_HOST_LABEL}"}}`,
          "--",
          idOrName,
        ],
        { timeoutMs: 10_000, ...(signal === undefined ? {} : { signal }) },
      );
      stdout = res.stdout.trim();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (isNoSuchContainer(msg)) return { status: "missing" };
      throw new NodeRuntimeError({ code: "adapter-unavailable", message: msg });
    }
    const [
      rawId,
      rawName,
      runningStr,
      managedRaw,
      nodeIdRaw,
      runIdRaw,
      scopeRaw,
      customSshRaw,
      hostVmRaw,
      captureHostRaw,
    ] = stdout.split("\t");
    const id = normalizeInspectField(rawId);
    const name = normalizeInspectField(rawName).replace(/^\//, "");
    if (id.length === 0) return { status: "missing" };
    const managed = normalizeInspectField(managedRaw);
    const labelNodeId = normalizeInspectField(nodeIdRaw);
    const labelRunId = normalizeInspectField(runIdRaw);
    const labelScope = normalizeInspectField(scopeRaw);
    const customSshUser = normalizeInspectField(customSshRaw) === "true";
    const captureHost = normalizeInspectField(captureHostRaw);
    if (
      managed !== "true" ||
      labelNodeId !== options.nodeId ||
      (expectedRunId !== undefined && labelRunId !== expectedRunId)
    ) {
      return { status: "foreign", id, name: name || idOrName };
    }
    const controlScope = labelScope || name || id;
    controlScopeByContainer.set(id, controlScope);
    if (name.length > 0) containerNameByContainer.set(id, name);
    return {
      status: "owned",
      id,
      name: name || id,
      running: runningStr?.trim() === "true",
      controlScope,
      runId: labelRunId.length > 0 ? labelRunId : undefined,
      customSshUser,
      hostVm: normalizeInspectField(hostVmRaw) === "1",
      captureHost: captureHost.length > 0 ? captureHost : undefined,
    };
  };

  const requireOwnedContainer = async (
    idOrName: string,
    operation: string,
  ): Promise<Extract<OwnedContainerCheck, { readonly status: "owned" }> | null> => {
    const check = await verifyOwnedContainer(idOrName);
    if (check.status === "missing") return null;
    if (check.status === "foreign") {
      throw new NodeRuntimeError({
        code: "unauthorized-resource",
        message: `Refusing to ${operation} container '${idOrName}' because it is not owned by node '${options.nodeId}'.`,
      });
    }
    return check;
  };

  const inspectWorkspaceTunnelRouteLabels = async (
    containerId: string,
  ): Promise<{ readonly gatewayIp: string; readonly reachSubnet: string } | undefined> => {
    try {
      const res = await runner(
        "docker",
        [
          "inspect",
          "--format",
          `{{index .Config.Labels "${RESOURCE_TUNNEL_GATEWAY_IP_LABEL}"}}\t{{index .Config.Labels "${RESOURCE_TUNNEL_REACH_SUBNET_LABEL}"}}`,
          "--",
          containerId,
        ],
        { timeoutMs: 10_000, allowNonZero: true },
      );
      if (res.exitCode !== 0) return undefined;
      const parts = res.stdout.trim().split("\t");
      if (parts.length !== 2) return undefined;
      const [gwRaw, subnetRaw] = parts;
      const gatewayIp = normalizeInspectField(gwRaw);
      const reachSubnet = normalizeInspectField(subnetRaw);
      if (gatewayIp.length === 0 || reachSubnet.length === 0) return undefined;
      return { gatewayIp, reachSubnet };
    } catch {
      return undefined;
    }
  };

  const closeCaptureRelay = async (containerId: string): Promise<void> => {
    const relay = captureRelayByContainer.get(containerId);
    if (relay === undefined) return;
    captureRelayByContainer.delete(containerId);
    await relay.close().catch(() => undefined);
  };

  const ensureCaptureRelayForContainer = async (
    containerId: string,
    controlScope: string,
  ): Promise<void> => {
    if (captureRelayByContainer.has(containerId) || options.imagePull === undefined) return;
    if (revoked || shuttingDown) {
      throw new NodeRuntimeError({
        code: revoked ? "node-revoked" : "adapter-unavailable",
        message: revoked
          ? "Cannot restore capture relay because node has been revoked."
          : "Cannot restore capture relay while node daemon is shutting down.",
      });
    }
    let envRes: CommandResult;
    try {
      envRes = await runner(
        "docker",
        ["inspect", "--format", "{{json .Config.Env}}", "--", containerId],
        { timeoutMs: 10_000 },
      );
    } catch (error) {
      throw new NodeRuntimeError({
        code: "adapter-unavailable",
        message: `Failed to inspect environment of container '${containerId}' while restoring capture relay: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    let envList: unknown;
    try {
      envList = JSON.parse(envRes.stdout.trim());
    } catch (error) {
      throw new NodeRuntimeError({
        code: "adapter-unavailable",
        message: `Could not parse environment of container '${containerId}' while restoring capture relay: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    if (!Array.isArray(envList)) return;
    const dialEntry = envList.find(
      (e): e is string =>
        typeof e === "string" && e === "SEALANT_CAPTURE_DIAL=unix:/run/sealant/capture.sock",
    );
    const endpointEntry = envList.find(
      (e): e is string => typeof e === "string" && e.startsWith("SEALANT_CAPTURE_ENDPOINT="),
    );
    if (dialEntry === undefined || endpointEntry === undefined) return;

    let captureHost: string;
    try {
      captureHost = new URL(endpointEntry.slice("SEALANT_CAPTURE_ENDPOINT=".length)).host;
    } catch (error) {
      throw new NodeRuntimeError({
        code: "adapter-unavailable",
        message: `Container '${containerId}' has an invalid SEALANT_CAPTURE_ENDPOINT: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    try {
      ensurePrivateDir(nodeStateRoot);
      ensurePrivateDir(controlsRoot);
      const controlDir = path.join(controlsRoot, controlScope);
      ensureTraversableDir(controlDir);
      const relay = await startCaptureSocketRelay({
        socketPath: path.join(controlDir, "capture.sock"),
        sessionSocketPath: path.join(controlDir, "session.sock"),
        captureHost,
        serverUrl: options.imagePull.serverUrl,
      });
      if (revoked || shuttingDown) {
        await relay.close().catch(() => undefined);
        throw new NodeRuntimeError({
          code: revoked ? "node-revoked" : "adapter-unavailable",
          message: "Aborted capture relay registration during daemon shutdown/revocation.",
        });
      }
      captureRelayByContainer.set(containerId, relay);
    } catch (error) {
      if (error instanceof NodeRuntimeError) throw error;
      throw new NodeRuntimeError({
        code: "adapter-unavailable",
        message: `Failed to restore capture/session relay for container '${containerId}': ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  };

  const cleanupControlDir = (controlScope: string | undefined): void => {
    if (controlScope === undefined) return;
    // Validate `controlsRoot` before touching anything inside it (especially when using the
    // `/tmp` fallback root): `ENOENT` is already clean, whereas a symlink, foreign UID, or
    // non-0700 mode must fail closed without calling `rmSync`.
    if (assertOwnedPrivateRoot(controlsRoot) === "present") {
      const targetDir = path.join(controlsRoot, controlScope);
      if (assertNotSymlinkIfPresent(targetDir, true) === "present") {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
    }
    try {
      if (assertOwnedPrivateRoot(legacyControlsRoot) === "present") {
        const legacyDir = path.join(legacyControlsRoot, controlScope);
        if (assertNotSymlinkIfPresent(legacyDir, true) === "present") {
          fs.rmSync(legacyDir, { recursive: true, force: true });
        }
      }
    } catch {
      // Never follow or fail normal cleanup on an unrelated legacy dir; leave unsafe paths intact.
    }
  };

  const cleanupControlTls = (controlScope: string | undefined): void => {
    if (controlScope === undefined) return;
    controlClientTlsByScope.delete(controlScope);
    for (const dir of [
      path.join(controlTlsServerRoot, controlScope),
      path.join(controlTlsClientRoot, controlScope),
      path.join(legacyControlTlsServerRoot, controlScope),
      path.join(legacyControlTlsClientRoot, controlScope),
    ]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore already-removed TLS staging dir.
      }
    }
  };

  const resolveControlWssPort = async (containerId: string): Promise<number | undefined> => {
    const cached = controlWssPortByContainer.get(containerId);
    if (cached !== undefined) return cached;
    try {
      const res = await runner(
        "docker",
        ["port", containerId, `${String(CONTROL_WSS_CONTAINER_PORT)}/tcp`],
        { timeoutMs: 5_000 },
      );
      for (const line of res.stdout.split(/\r?\n/)) {
        const match = /:(\d+)$/.exec(line.trim());
        if (match?.[1] !== undefined) {
          const port = Number(match[1]);
          if (Number.isInteger(port) && port > 0 && port <= 65_535) {
            controlWssPortByContainer.set(containerId, port);
            return port;
          }
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  };

  const resolveControlClientTls = (controlScope: string): ControlClientTls | undefined => {
    const cached = controlClientTlsByScope.get(controlScope);
    if (cached !== undefined) return cached;
    const loaded = readStagedClientTls(path.join(controlTlsClientRoot, controlScope));
    if (loaded !== undefined) controlClientTlsByScope.set(controlScope, loaded);
    return loaded;
  };

  const dialControlWss = (
    port: number,
    tls: ControlClientTls,
    handshakeTimeoutMs: number,
  ): Promise<NodeWsSocket> =>
    new Promise((resolve, reject) => {
      const ws = createNodeWebSocket(`wss://127.0.0.1:${String(port)}/control`, [], {
        handshakeTimeout: handshakeTimeoutMs,
        maxPayload: CONTROL_WSS_MAX_PAYLOAD_BYTES,
        ca: tls.caCertPem,
        cert: tls.clientCertPem,
        key: Redacted.value(tls.clientKeyPem),
        servername: "localhost",
        rejectUnauthorized: true,
      });
      let settled = false;
      const onOpen = () => {
        if (settled) return;
        settled = true;
        ws.off("error", onError);
        ws.off("close", onClose);
        resolve(ws);
      };
      const onError = (error: Error) => {
        if (settled) return;
        settled = true;
        ws.off("close", onClose);
        ws.terminate();
        reject(error);
      };
      const onClose = (code: number) => {
        if (settled) return;
        settled = true;
        ws.off("error", onError);
        reject(new Error(`Control WSS closed during handshake (code ${String(code)}).`));
      };
      ws.once("open", onOpen);
      ws.once("error", onError);
      ws.once("close", onClose);
    });

  const canConnectControlWss = async (port: number, tls: ControlClientTls): Promise<boolean> => {
    try {
      const ws = await dialControlWss(port, tls, 1_500);
      if (ws.readyState === WS_READY_STATE_OPEN || ws.readyState === WS_READY_STATE_CONNECTING) {
        ws.close(1000, "probe");
      }
      return true;
    } catch {
      return false;
    }
  };

  const readContainerLogs = async (containerId: string): Promise<string | undefined> => {
    try {
      const res = await runner("docker", ["logs", "--tail", "200", containerId], {
        timeoutMs: 10_000,
      });
      const combined = [res.stdout, res.stderr]
        .filter((s) => s.trim().length > 0)
        .join("\n")
        .trim();
      return combined.length === 0 ? undefined : combined;
    } catch {
      return undefined;
    }
  };

  const inspectContainerState = async (
    containerId: string,
  ): Promise<{
    readonly status: string;
    readonly running: boolean;
    readonly exitCode: number;
    readonly error: string;
  }> => {
    const res = await runner("docker", ["inspect", "--format", "{{json .State}}", containerId], {
      timeoutMs: 10_000,
    });
    const parsed: unknown = JSON.parse(res.stdout.trim());
    if (!isRecord(parsed)) {
      throw new NodeRuntimeError({
        code: "adapter-unavailable",
        message: `Docker inspect returned an unexpected state shape for '${containerId}'.`,
      });
    }
    const status = parsed["Status"];
    const running = parsed["Running"];
    const exitCode = parsed["ExitCode"];
    const error = parsed["Error"];
    if (
      typeof status !== "string" ||
      typeof running !== "boolean" ||
      typeof exitCode !== "number"
    ) {
      throw new NodeRuntimeError({
        code: "adapter-unavailable",
        message: `Docker inspect returned incomplete state for '${containerId}'.`,
      });
    }
    return {
      status,
      running,
      exitCode,
      error: typeof error === "string" ? error : "",
    };
  };

  const readCachedImageDigests = async (): Promise<ReadonlyArray<string>> => {
    try {
      const res = await runner(
        "docker",
        ["images", "--digests", "--no-trunc", "--format", "{{.ID}}\t{{.Digest}}"],
        { timeoutMs: 10_000 },
      );
      const digests = new Set<string>();
      for (const line of res.stdout.split(/\r?\n/)) {
        for (const part of line.split("\t")) {
          const trimmed = part.trim();
          if (STRICT_SHA256_RE.test(trimmed)) digests.add(trimmed);
        }
      }
      return Array.from(digests);
    } catch {
      return [];
    }
  };

  const diskFreeBytes = (): number => {
    try {
      fs.mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
      const stats = fs.statfsSync(options.stateDir);
      return Math.max(0, Math.floor(stats.bavail * stats.bsize));
    } catch {
      return 0;
    }
  };

  const readMemoryAvailableBytes = async (totalMemBytes: number): Promise<number> => {
    if (os.platform() === "linux") {
      try {
        const meminfo = fs.readFileSync("/proc/meminfo", "utf8");
        const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
        if (match !== null) {
          const kb = Number(match[1]);
          if (Number.isFinite(kb) && kb >= 0) {
            return Math.min(totalMemBytes, Math.floor(kb * 1024));
          }
        }
      } catch {
        // Fall through to os.freemem() below.
      }
    } else if (os.platform() === "darwin") {
      try {
        const res = await runner("vm_stat", [], { timeoutMs: 3_000, allowNonZero: true });
        if (res.exitCode === 0) {
          const pageSizeMatch = /page size of (\d+) bytes/i.exec(res.stdout);
          const pageSize = pageSizeMatch !== null ? Number(pageSizeMatch[1]) : 4096;
          const readPages = (label: string): number => {
            const m = new RegExp(`^${label}:\\s+(\\d+)\\.$`, "m").exec(res.stdout);
            return m !== null ? Number(m[1]) : 0;
          };
          const availablePages =
            readPages("Pages free") +
            readPages("Pages inactive") +
            readPages("Pages speculative") +
            readPages("Pages purgeable");
          if (Number.isFinite(pageSize) && pageSize > 0 && availablePages > 0) {
            return Math.min(totalMemBytes, Math.floor(availablePages * pageSize));
          }
        }
      } catch {
        // Fall through to os.freemem() below.
      }
    }
    return Math.min(totalMemBytes, Math.max(0, Math.floor(os.freemem())));
  };

  const countActiveManagedContainers = async (): Promise<number> => {
    try {
      const res = await runner(
        "docker",
        [
          "ps",
          "-q",
          "--filter",
          `label=${NODE_MANAGED_LABEL}=true`,
          "--filter",
          `label=${NODE_ID_LABEL}=${options.nodeId}`,
        ],
        { timeoutMs: 5_000, allowNonZero: true },
      );
      if (res.exitCode !== 0) return 0;
      return res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0).length;
    } catch {
      return 0;
    }
  };

  /** Whether this node was told to offer `runtime` (`mend node up --runtime`); both by default. */
  const offers = (runtime: ComputeNodeRuntime): boolean =>
    options.runtimes === undefined || options.runtimes.includes(runtime);
  /** host-vm as the last probe saw it, or why it is not offered. */
  const hostVmAvailability = (): HostVmAvailability =>
    options.hostVm?.availability() ?? {
      available: false,
      observed: "host-vm was not probed on this computer",
      remedy: "run mend node up again",
    };
  /** What the node advertises: host-vm runs its runner on Docker, so nothing without Docker. */
  const offeredRuntimes = (dockerReachable: boolean): Array<ComputeNodeRuntime> => {
    if (!dockerReachable) return [];
    const runtimes: Array<ComputeNodeRuntime> = [];
    if (offers("docker")) runtimes.push("docker");
    if (offers("host-vm") && hostVmAvailability().available) runtimes.push("host-vm");
    return runtimes;
  };

  const probeCapabilities = (): Effect.Effect<NodeCapabilitiesPayload> =>
    Effect.tryPromise({
      try: async (): Promise<NodeCapabilitiesPayload> => {
        let dockerReachable = false;
        let dockerOs: string | undefined;
        let dockerArch: string | undefined;
        let dockerCpus: number | undefined;
        let dockerMem: number | undefined;
        try {
          const info = await runner(
            "docker",
            ["info", "--format", "{{.OSType}}\t{{.Architecture}}\t{{.NCPU}}\t{{.MemTotal}}"],
            { timeoutMs: 10_000 },
          );
          const [osType, arch, cpusRaw, memRaw] = info.stdout.trim().split("\t");
          dockerReachable = true;
          dockerOs = osType?.trim() || undefined;
          dockerArch = arch?.trim() || undefined;
          const cpus = Number(cpusRaw);
          if (Number.isInteger(cpus) && cpus >= 1) dockerCpus = cpus;
          const mem = Number(memRaw);
          if (Number.isFinite(mem) && mem >= 0) dockerMem = Math.floor(mem);
        } catch {
          dockerReachable = false;
        }
        const totalMem = dockerMem ?? Math.max(0, Math.floor(os.totalmem()));
        const [cachedImageDigests, memoryAvailableBytes, activeWorkspaces] = await Promise.all([
          dockerReachable ? readCachedImageDigests() : Promise.resolve([]),
          readMemoryAvailableBytes(totalMem),
          dockerReachable ? countActiveManagedContainers() : Promise.resolve(0),
        ]);
        const maxWorkspaces = options.maxWorkspaces ?? defaultMaxWorkspaces(totalMem);
        return {
          runtimes: offeredRuntimes(dockerReachable),
          os: dockerOs ?? os.platform(),
          arch: normalizeArch(dockerArch ?? os.arch()),
          cpuCount: dockerCpus ?? Math.max(1, os.cpus().length),
          memoryBytes: totalMem,
          diskFreeBytes: diskFreeBytes(),
          cachedImageDigests,
          nodeAgentVersion: options.agentVersion,
          memoryAvailableBytes,
          cpuLoad1m: readCpuLoad1m(),
          activeWorkspaces,
          maxWorkspaces,
          draining: isNodeDraining(options.stateDir, options.nodeId),
        };
      },
      catch: () => {
        const totalMem = Math.max(0, Math.floor(os.totalmem()));
        return {
          runtimes: [],
          os: os.platform(),
          arch: normalizeArch(os.arch()),
          cpuCount: Math.max(1, os.cpus().length),
          memoryBytes: totalMem,
          diskFreeBytes: diskFreeBytes(),
          cachedImageDigests: [],
          nodeAgentVersion: options.agentVersion,
          memoryAvailableBytes: Math.min(totalMem, Math.max(0, Math.floor(os.freemem()))),
          cpuLoad1m: readCpuLoad1m(),
          activeWorkspaces: 0,
          maxWorkspaces: options.maxWorkspaces ?? defaultMaxWorkspaces(totalMem),
          draining: isNodeDraining(options.stateDir, options.nodeId),
        } satisfies NodeCapabilitiesPayload;
      },
    }).pipe(Effect.catch((fallback) => Effect.succeed(fallback)));

  interface InspectedLocalImage {
    readonly id: string;
    readonly repoDigests: ReadonlyArray<string>;
    readonly os: string | undefined;
    readonly architecture: string | undefined;
    readonly created: string | undefined;
    readonly rootFsLayers: ReadonlyArray<string>;
    readonly containerConfig: VerifiedContainerConfig | undefined;
  }

  const inspectLocalImage = async (
    ref: string,
    signal?: AbortSignal,
  ): Promise<InspectedLocalImage | null> => {
    try {
      const res = await runner(
        "docker",
        [
          "image",
          "inspect",
          "--format",
          '{"id":{{json .Id}},"repoDigests":{{json .RepoDigests}},"os":{{json .Os}},"arch":{{json .Architecture}},"created":{{json .Created}},"layers":{{json .RootFS.Layers}},"config":{{json .Config}}}',
          "--",
          ref,
        ],
        { timeoutMs: 10_000, ...(signal === undefined ? {} : { signal }) },
      );
      const trimmed = res.stdout.trim();
      if (trimmed.length === 0) return null;
      if (trimmed.startsWith("{")) {
        const parsed: unknown = JSON.parse(trimmed);
        if (!isRecord(parsed)) return null;
        const id = typeof parsed["id"] === "string" ? parsed["id"].trim() : "";
        if (id.length === 0) return null;
        const rawDigests = Array.isArray(parsed["repoDigests"]) ? parsed["repoDigests"] : [];
        const repoDigests = rawDigests
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        const rawLayers = Array.isArray(parsed["layers"]) ? parsed["layers"] : [];
        const rootFsLayers = rawLayers.filter(
          (layer): layer is string => typeof layer === "string" && STRICT_SHA256_RE.test(layer),
        );
        return {
          id,
          repoDigests,
          os: typeof parsed["os"] === "string" ? parsed["os"] : undefined,
          architecture: typeof parsed["arch"] === "string" ? parsed["arch"] : undefined,
          created: typeof parsed["created"] === "string" ? parsed["created"] : undefined,
          rootFsLayers,
          containerConfig:
            "config" in parsed ? parseNormalizedContainerConfig(parsed["config"]) : undefined,
        };
      }
      // Fallback for legacy tab-separated format in mock test runners.
      const [idRaw, digestsRaw] = trimmed.split("\t");
      const id = (idRaw ?? "").trim();
      if (id.length === 0) return null;
      const repoDigests = (digestsRaw ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      return {
        id,
        repoDigests,
        os: undefined,
        architecture: undefined,
        created: undefined,
        rootFsLayers: [],
        containerConfig: undefined,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (isNoSuchImage(msg)) return null;
      throw error;
    }
  };

  /**
   * Cryptographically bind a loaded local image on a containerd-backed Docker daemon to the
   * single-image config verified inside the streamed tar archive (`RootFS.Layers`, `Os`,
   * `Architecture`, `Created`, and full `Config`: `Entrypoint`, `Cmd`, `Env`, `User`,
   * `WorkingDir`, `Labels`), preventing same-layer images with different configs from colliding.
   */
  const matchesVerifiedArchiveConfig = (
    inspected: InspectedLocalImage,
    config: VerifiedArchiveConfig,
  ): boolean => {
    if (!STRICT_SHA256_RE.test(inspected.id)) return false;
    if (inspected.rootFsLayers.length === 0) return false;
    if (!stringArraysEqual(inspected.rootFsLayers, config.rootFsLayers)) return false;
    if (config.os !== undefined && inspected.os !== config.os) {
      return false;
    }
    if (
      config.architecture !== undefined &&
      (inspected.architecture === undefined ||
        normalizeArch(inspected.architecture) !== normalizeArch(config.architecture))
    ) {
      return false;
    }
    if (config.created !== undefined && inspected.created !== config.created) {
      return false;
    }
    if (
      inspected.containerConfig === undefined ||
      !containerConfigsEqual(inspected.containerConfig, config.containerConfig)
    ) {
      return false;
    }
    return true;
  };

  const verifiedImageCachePath = path.join(nodeStateRoot, "verified-images.json");
  const verifiedImageIdByDigest = new Map<string, string>();

  const loadVerifiedImageCache = (): void => {
    try {
      if (!fs.existsSync(verifiedImageCachePath)) return;
      const raw = fs.readFileSync(verifiedImageCachePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return;
      for (const [k, v] of Object.entries(parsed)) {
        if (STRICT_SHA256_RE.test(k) && typeof v === "string" && STRICT_SHA256_RE.test(v)) {
          verifiedImageIdByDigest.set(k, v);
        }
      }
    } catch {
      // Ignore corrupt/absent cache; digests will be re-verified on pull.
    }
  };
  loadVerifiedImageCache();

  const recordVerifiedImageMapping = (digest: string, localImageId: string): void => {
    if (!STRICT_SHA256_RE.test(digest) || !STRICT_SHA256_RE.test(localImageId)) return;
    verifiedImageIdByDigest.set(digest, localImageId);
    try {
      ensurePrivateDir(nodeStateRoot);
      const serialized = JSON.stringify(Object.fromEntries(verifiedImageIdByDigest));
      const tmp = `${verifiedImageCachePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, verifiedImageCachePath);
    } catch {
      // Non-fatal; in-memory map still serves this daemon lifetime.
    }
  };

  // Images this pairing loaded from its server's archive (./loaded-images.ts). Every read and
  // write of the ledger, and every removal, runs one at a time on `ledgerQueue`.
  const loadedImagesPath = loadedImagesLedgerPath(nodeStateRoot);
  let ledgerQueue: Promise<void> = Promise.resolve();
  const withLedger = <A>(task: () => Promise<A>): Promise<A> => {
    const next = ledgerQueue.then(task, task);
    ledgerQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  // Digests a launch is resolving or starting a container from: a sweep never removes them.
  const launchingDigests = new Map<string, number>();
  const holdLaunchingDigest = (digest: string): (() => void) => {
    launchingDigests.set(digest, (launchingDigests.get(digest) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (launchingDigests.get(digest) ?? 1) - 1;
      if (left <= 0) launchingDigests.delete(digest);
      else launchingDigests.set(digest, left);
    };
  };

  const saveLedger = (images: ReadonlyArray<LoadedImage>): void => {
    try {
      ensurePrivateDir(nodeStateRoot);
      writeLoadedImages(loadedImagesPath, images);
    } catch {
      // Non-fatal: the image stays named, and the verified-image map still finds it.
    }
  };

  /** Name an image this pairing loaded and record it, so it is found again and removed later. */
  const recordLoadedImage = (input: {
    readonly digest: string;
    readonly localRef: string;
    readonly repository: string | undefined;
    readonly tag: string | undefined;
    readonly signal?: AbortSignal;
  }): Promise<void> =>
    withLedger(async () => {
      try {
        const inspected = await inspectLocalImage(input.localRef, input.signal);
        if (inspected === null || !STRICT_SHA256_RE.test(inspected.id)) return;
        const images = readLoadedImages(loadedImagesPath);
        const existing = images.find((image) => image.digest === input.digest);
        const reference =
          existing?.reference ??
          loadedImageReference({
            nodeStateRoot,
            digest: input.digest,
            repository: input.repository,
            tag: input.tag,
          });
        await runner("docker", ["image", "tag", inspected.id, reference], { timeoutMs: 15_000 });
        saveLedger([
          ...images.filter((image) => image.digest !== input.digest),
          {
            digest: input.digest,
            imageId: inspected.id,
            reference,
            lastRunByProject: existing?.lastRunByProject ?? {},
          },
        ]);
      } catch {
        // Best effort: an image the node could not name stays as Docker loaded it.
      }
    });

  /** The local image ID of a recorded image whose name still points at it, or null. */
  const findLoadedImage = (digest: string, signal?: AbortSignal): Promise<string | null> =>
    withLedger(async () => {
      const entry = readLoadedImages(loadedImagesPath).find((image) => image.digest === digest);
      if (entry === undefined) return null;
      const inspected = await inspectLocalImage(entry.reference, signal).catch(() => null);
      return inspected !== null && inspected.id === entry.imageId ? inspected.id : null;
    });

  /**
   * Remove one recorded image by its `mend-node` name, never by ID and never with `--force`:
   * Docker refuses while a container uses it, and only untags it when it has another name.
   * `kept` means it is still there and stays in the ledger.
   */
  const removeLoadedImage = async (image: LoadedImage): Promise<"removed" | "kept"> => {
    const inspected = await inspectLocalImage(image.reference).catch(() => undefined);
    if (inspected === undefined) return "kept";
    // Gone, or the name now points at an image this pairing did not load: nothing of ours left.
    if (inspected === null || inspected.id !== image.imageId) return "removed";
    try {
      await runner("docker", ["image", "rm", "--", image.reference], { timeoutMs: 120_000 });
      return "removed";
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return isNoSuchImage(msg) ? "removed" : "kept";
    }
  };

  /** Remove the images a newer one replaced for every project that ran them, when unused. */
  const removeSupersededImages = (): Promise<void> =>
    withLedger(async () => {
      if (revoked) return;
      const images = readLoadedImages(loadedImagesPath);
      const superseded = supersededLoadedImages(images).filter(
        (image) => !launchingDigests.has(image.digest),
      );
      if (superseded.length === 0) return;
      const removed = new Set<string>();
      for (const image of superseded) {
        if ((await removeLoadedImage(image)) === "removed") removed.add(image.digest);
      }
      if (removed.size > 0) {
        saveLedger(
          readLoadedImages(loadedImagesPath).filter((image) => !removed.has(image.digest)),
        );
      }
    }).catch(() => undefined);

  /** Note that `project` started a container from the image of `digest`, then sweep. */
  const recordImageRun = (digest: string | undefined, project: string | undefined): void => {
    if (digest === undefined || project === undefined) return;
    void withLedger(async () => {
      const images = readLoadedImages(loadedImagesPath);
      if (!images.some((image) => image.digest === digest)) return;
      const at = Date.now();
      saveLedger(
        images.map((image) =>
          image.digest === digest
            ? { ...image, lastRunByProject: { ...image.lastRunByProject, [project]: at } }
            : image,
        ),
      );
    })
      .catch(() => undefined)
      .then(removeSupersededImages);
  };

  /**
   * Verify that a local image matches `strictDigest` by image ID or RepoDigests and return an
   * immutable reference (`repo@sha256:...` or `sha256:...`). Never accepts a stale mutable tag.
   */
  const resolveVerifiedLocalImage = async (
    candidate: string,
    strictDigest: string,
    signal?: AbortSignal,
  ): Promise<string | null> => {
    const inspected = await inspectLocalImage(candidate, signal);
    if (inspected === null) return null;
    const matchedRepoDigest = inspected.repoDigests.find((entry) =>
      entry.endsWith(`@${strictDigest}`),
    );
    if (matchedRepoDigest !== undefined) return matchedRepoDigest;
    if (inspected.id === strictDigest) return inspected.id;
    return null;
  };

  const pullImageFromMendProxy = async (
    digest: string,
    pullClient: ImagePullClient,
    signal?: AbortSignal,
  ): Promise<string | null> => {
    const fetchFn = pullClient.fetchImpl ?? fetch;
    const base = pullClient.serverUrl.replace(/\/+$/, "");
    const authHeader = `Bearer ${Redacted.value(pullClient.nodeToken)}`;
    const manifestUrl = `${base}/api/nodes/images/${encodeURIComponent(digest)}/manifest`;
    const archiveUrl = `${base}/api/nodes/images/${encodeURIComponent(digest)}/archive`;

    const manifestSignal =
      signal === undefined
        ? AbortSignal.timeout(30_000)
        : AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const manifestRes = await fetchFn(manifestUrl, {
      method: "GET",
      headers: { authorization: authHeader },
      signal: manifestSignal,
    });
    if (manifestRes.status === 404) return null;
    if (manifestRes.status === 401 || manifestRes.status === 403) {
      throw new NodeRuntimeError({
        code: "image-pull-unauthorized",
        message: `Node was refused access to image '${digest}' (HTTP ${manifestRes.status}).`,
      });
    }
    if (!manifestRes.ok) {
      throw new NodeRuntimeError({
        code: "image-pull-failed",
        message: `Image manifest lookup for '${digest}' failed with HTTP ${manifestRes.status}.`,
      });
    }
    const manifestJson: unknown = await manifestRes.json();
    const decodedManifest = Schema.decodeUnknownResult(NodeImageManifestPayload)(manifestJson);
    let expectedIdentityDigest = digest;
    if (decodedManifest._tag === "Success") {
      if (
        STRICT_SHA256_RE.test(decodedManifest.success.digest) &&
        decodedManifest.success.digest !== digest
      ) {
        throw new NodeRuntimeError({
          code: "image-digest-mismatch",
          message: `Image proxy returned manifest digest '${decodedManifest.success.digest}' for requested '${digest}'.`,
        });
      }
      expectedIdentityDigest = decodedManifest.success.digest;
      const localArch = normalizeArch(os.arch());
      const imageArch = normalizeArch(decodedManifest.success.architecture);
      if (imageArch !== "unknown" && imageArch !== "" && imageArch !== localArch) {
        throw new NodeRuntimeError({
          code: "image-arch-mismatch",
          message: `Workspace image '${digest}' is built for ${imageArch}, but this computer is ${localArch}.`,
        });
      }
    }

    for (let attempt = 1; attempt <= MAX_IMAGE_PULL_ATTEMPTS; attempt += 1) {
      if (signal?.aborted) {
        throw new NodeRuntimeError({ code: "node-revoked", message: "Image pull aborted." });
      }
      const archiveRes = await fetchFn(archiveUrl, {
        method: "GET",
        headers: { authorization: authHeader },
        ...(signal === undefined ? {} : { signal }),
      });
      if (archiveRes.status === 503 && attempt < MAX_IMAGE_PULL_ATTEMPTS) {
        const retryAfter = Number(archiveRes.headers.get("retry-after"));
        const delayMs =
          Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 15) * 1000 : 2000;
        await sleepMs(delayMs, signal);
        continue;
      }
      if (!archiveRes.ok || archiveRes.body === null) {
        throw new NodeRuntimeError({
          code: "image-pull-failed",
          message: `Image archive download for '${digest}' failed with HTTP ${archiveRes.status}.`,
        });
      }
      const tarVerifier = createTarDigestVerifier(expectedIdentityDigest);
      const loadStdout = await loadImageArchive(archiveRes.body, signal, (chunk) =>
        tarVerifier.feed(chunk),
      );
      const loadedRefs = parseLoadedImageRefs(loadStdout);
      if (loadedRefs.length > 1) {
        throw new NodeRuntimeError({
          code: "image-digest-mismatch",
          message: `Image archive loaded multiple images (${String(loadedRefs.length)}), refusing ambiguous load for '${expectedIdentityDigest}'.`,
        });
      }
      const loaded = loadedRefs[0];
      const verifiedByDigest = await resolveVerifiedLocalImage(
        expectedIdentityDigest,
        expectedIdentityDigest,
        signal,
      );
      if (verifiedByDigest !== null) return verifiedByDigest;
      if (loaded !== undefined) {
        const verifiedLoaded = await resolveVerifiedLocalImage(
          loaded,
          expectedIdentityDigest,
          signal,
        );
        if (verifiedLoaded !== null) return verifiedLoaded;

        // Accept the single selected loaded immutable image ID ONLY when the streamed tar archive
        // cryptographically verified `expectedIdentityDigest` (including manifest -> config linkage)
        // AND `docker image inspect` either:
        // 1) matches `expectedIdentityDigest` or the verified `configDigest` directly (classic
        //    overlay2 Docker), OR
        // 2) on containerd-backed Docker (which synthesizes a new OCI manifest `.Id`), matches
        //    every verified config field (`RootFS.Layers`, `Os`, `Architecture`, `Created`, and
        //    full `Config`: `Entrypoint`, `Cmd`, `Env`, `User`, `WorkingDir`, `Labels`).
        const tarCheck = tarVerifier.finish();
        if (tarCheck.matched && tarCheck.config !== undefined) {
          const inspectedLoaded = await inspectLocalImage(loaded, signal);
          if (inspectedLoaded !== null) {
            const exactVerifiedId =
              inspectedLoaded.id === expectedIdentityDigest ||
              inspectedLoaded.id === tarCheck.config.configDigest;
            const fullConfigMatches = matchesVerifiedArchiveConfig(
              inspectedLoaded,
              tarCheck.config,
            );
            if (
              fullConfigMatches ||
              (exactVerifiedId && inspectedLoaded.containerConfig === undefined)
            ) {
              recordVerifiedImageMapping(expectedIdentityDigest, inspectedLoaded.id);
              return inspectedLoaded.id;
            }
          }
        }
      }
      throw new NodeRuntimeError({
        code: "image-digest-mismatch",
        message: `Loaded image archive did not match requested immutable digest '${expectedIdentityDigest}'.`,
      });
    }
    throw new NodeRuntimeError({
      code: "image-pull-busy",
      message: `Server image proxy stayed busy while pulling '${digest}'.`,
    });
  };

  const ensureImageAvailable = async (
    publication: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string> => {
    const image = isRecord(publication["image"]) ? publication["image"] : undefined;
    if (image === undefined) {
      throw new NodeRuntimeError({
        code: "invalid-launch",
        message: "Launch publication is missing image metadata.",
      });
    }
    const digestReference = asString(image["digestReference"]);
    const repository = asString(image["repository"]);
    const tag = asString(image["tag"]);
    const tagRef =
      repository !== undefined && tag !== undefined ? `${repository}:${tag}` : undefined;

    const strictDigest = publicationDigest(publication);

    if (strictDigest !== undefined && STRICT_SHA256_RE.test(strictDigest)) {
      // Only accept a cached image whose immutable ID or RepoDigest matches `strictDigest`, or
      // whose immutable local ID was cryptographically verified from a proxy archive load.
      // An image this pairing loaded before, found by the name it gave it (after a restart too).
      const named = await findLoadedImage(strictDigest, signal);
      if (named !== null) return named;
      const mappedLocalId = verifiedImageIdByDigest.get(strictDigest);
      if (mappedLocalId !== undefined) {
        const inspectedMapped = await inspectLocalImage(mappedLocalId, signal);
        if (inspectedMapped !== null && inspectedMapped.id === mappedLocalId) {
          // Loaded from the archive by this pairing, before it named what it loaded.
          await recordLoadedImage({
            digest: strictDigest,
            localRef: inspectedMapped.id,
            repository,
            tag,
            ...(signal === undefined ? {} : { signal }),
          });
          return inspectedMapped.id;
        }
        verifiedImageIdByDigest.delete(strictDigest);
      }
      for (const candidate of [digestReference, strictDigest, tagRef]) {
        if (candidate === undefined) continue;
        const verified = await resolveVerifiedLocalImage(candidate, strictDigest, signal);
        if (verified !== null) return verified;
      }

      if (options.imagePull !== undefined) {
        const pulled = await pullImageFromMendProxy(strictDigest, options.imagePull, signal);
        if (pulled !== null) {
          await recordLoadedImage({
            digest: strictDigest,
            localRef: pulled,
            repository,
            tag,
            ...(signal === undefined ? {} : { signal }),
          });
          return pulled;
        }
      }

      if (digestReference !== undefined) {
        try {
          await runner("docker", ["pull", "--", digestReference], {
            timeoutMs: 300_000,
            ...(signal === undefined ? {} : { signal }),
          });
          const verified = await resolveVerifiedLocalImage(digestReference, strictDigest, signal);
          if (verified !== null) return verified;
          throw new NodeRuntimeError({
            code: "image-digest-mismatch",
            message: `Pulled image '${digestReference}' did not verify against '${strictDigest}'.`,
          });
        } catch (error) {
          if (error instanceof NodeRuntimeError) throw error;
          throw new NodeRuntimeError({
            code: "image-pull-failed",
            message: `Could not pull workspace image '${digestReference}': ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }

      throw new NodeRuntimeError({
        code: "image-pull-failed",
        message: `Workspace image digest '${strictDigest}' is not cached locally and could not be pulled.`,
      });
    }

    if (tagRef !== undefined) {
      const local = await inspectLocalImage(tagRef, signal);
      if (local !== null) return local.id;
      try {
        await runner("docker", ["pull", "--", tagRef], {
          timeoutMs: 300_000,
          ...(signal === undefined ? {} : { signal }),
        });
        const pulled = await inspectLocalImage(tagRef, signal);
        return pulled?.id ?? tagRef;
      } catch (error) {
        throw new NodeRuntimeError({
          code: "image-pull-failed",
          message: `Could not pull workspace image '${tagRef}': ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }

    throw new NodeRuntimeError({
      code: "image-pull-failed",
      message: "Launch publication did not include a pullable image reference or digest.",
    });
  };

  const stageSecretEnvFile = (
    containerName: string,
    secretEnv: Readonly<Record<string, string>>,
  ): string | undefined => {
    if (Object.keys(secretEnv).length === 0) return undefined;
    ensurePrivateDir(nodeStateRoot);
    ensurePrivateDir(secretsRoot);
    const secretDir = path.join(secretsRoot, containerName);
    ensurePrivateDir(secretDir);
    const filePath = path.join(secretDir, "env.json");
    if (fs.existsSync(filePath)) {
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new NodeRuntimeError({
          code: "adapter-unavailable",
          message: `Refusing to overwrite non-regular secret file '${filePath}'.`,
        });
      }
    }
    const tmpPath = path.join(secretDir, `.env.${crypto.randomBytes(6).toString("hex")}.tmp`);
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(secretEnv), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      fs.chmodSync(tmpPath, 0o600);
      fs.renameSync(tmpPath, filePath);
      fs.chmodSync(filePath, 0o600);
    } catch (error) {
      fs.rmSync(tmpPath, { force: true });
      throw error;
    }
    return secretDir;
  };

  const cleanupSecretDir = (containerName: string | undefined): void => {
    if (containerName === undefined) return;
    for (const root of [secretsRoot, legacySecretsRoot]) {
      try {
        fs.rmSync(path.join(root, containerName), { recursive: true, force: true });
      } catch {
        // Ignore best-effort secret dir cleanup failure on already-missing dir.
      }
    }
  };

  const fencedPreservation = createFencedPreservationManager({
    nodeId: options.nodeId,
    nodeStateRoot,
    runner,
    verifyOwnedContainer,
    closeCaptureRelay,
    cleanupContainerRuntimeState: ({ id, name, controlScope, removeControlAndTls }) => {
      cleanupSecretDir(name);
      if (removeControlAndTls) {
        controlWssPortByContainer.delete(id);
        controlScopeByContainer.delete(id);
        containerNameByContainer.delete(id);
        cleanupControlTls(controlScope ?? undefined);
        try {
          cleanupControlDir(controlScope ?? undefined);
        } catch {
          // Best-effort control directory cleanup.
        }
      }
    },
    createError: (code, message) => new NodeRuntimeError({ code, message }),
  });

  const resolveValidatedControlSocketPath = (controlScope: string): string | null => {
    const rootState = assertOwnedPrivateRoot(controlsRoot);
    if (rootState === "missing") return null;
    const controlDir = path.join(controlsRoot, controlScope);
    if (assertNotSymlinkIfPresent(controlDir, true, { allowSharedVmScope: true }) === "missing") {
      return null;
    }
    const socketPath = path.join(controlDir, "control.sock");
    if (assertNotSymlinkIfPresent(socketPath, false) === "missing") return null;
    return socketPath;
  };

  const awaitControlSocketReady = async (
    containerId: string,
    containerName: string,
    controlScope: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    const deadline = Date.now() + readinessTimeoutMs;
    for (;;) {
      if (signal?.aborted || revoked) {
        throw new NodeRuntimeError({
          code: "node-revoked",
          message: `Launch readiness wait for '${containerName}' was aborted.`,
        });
      }
      const socketPath = resolveValidatedControlSocketPath(controlScope);
      if (socketPath !== null && (await canConnectUnixSocket(socketPath))) return;
      const wssPort = await resolveControlWssPort(containerId);
      const clientTls = wssPort === undefined ? undefined : resolveControlClientTls(controlScope);
      if (
        wssPort !== undefined &&
        clientTls !== undefined &&
        (await canConnectControlWss(wssPort, clientTls))
      ) {
        return;
      }
      const state = await inspectContainerState(containerId).catch(() => undefined);
      if (state !== undefined && !state.running) {
        const logs = await readContainerLogs(containerId);
        throw new NodeRuntimeError({
          code: "adapter-unavailable",
          message: `Workspace container '${containerName}' exited during boot (status: ${state.status}, exitCode: ${state.exitCode}).${logs === undefined ? "" : ` Logs:\n${logs}`}`,
        });
      }
      if (Date.now() > deadline) {
        const logs = await readContainerLogs(containerId);
        throw new NodeRuntimeError({
          code: "adapter-unavailable",
          message: `Workspace container '${containerName}' control socket did not become ready within ${readinessTimeoutMs}ms.${logs === undefined ? "" : ` Logs:\n${logs}`}`,
        });
      }
      await sleepMs(READINESS_POLL_INTERVAL_MS, signal);
    }
  };

  /**
   * Runs a credential script in a workspace, `stdin` on its standard input: `docker exec` in a
   * container (as root when `asRoot`), or over its control socket in a VM (as sealantd's user).
   */
  type CredentialExec = (
    script: string,
    stdin: string,
    asRoot: boolean,
    signal?: AbortSignal,
  ) => Promise<{ readonly exitCode: number; readonly detail: string }>;

  const containerCredentialExec =
    (containerId: string): CredentialExec =>
    async (script, stdin, asRoot, signal) => {
      const res = await runner(
        "docker",
        ["exec", "-i", ...(asRoot ? ["-u", "0"] : []), containerId, "sh", "-c", script],
        {
          input: stdin,
          timeoutMs: 15_000,
          allowNonZero: true,
          ...(signal === undefined ? {} : { signal }),
        },
      );
      return { exitCode: res.exitCode, detail: res.stderr.trim() };
    };

  const injectCredentialFiles = async (
    containerId: string,
    containerName: string,
    rawFiles: unknown,
    signal?: AbortSignal,
    exec: CredentialExec = containerCredentialExec(containerId),
  ): Promise<void> => {
    if (!Array.isArray(rawFiles) || rawFiles.length === 0) return;
    for (const entry of rawFiles) {
      if (!isRecord(entry)) continue;
      const filePath = asString(entry["path"]);
      const contentBase64 =
        typeof entry["contentBase64"] === "string" ? entry["contentBase64"] : undefined;
      const mode = asString(entry["mode"]) ?? "0600";
      if (filePath === undefined || contentBase64 === undefined) continue;
      const home = isRecord(entry["home"]) ? entry["home"] : undefined;
      if (home !== undefined) {
        const rawProviders = Array.isArray(home["providers"]) ? home["providers"] : [];
        if (rawProviders.some((p) => !isHomeCredentialProvider(p))) {
          throw new NodeRuntimeError({
            code: "credential-file-injection-failed",
            message: `Unknown connected-account provider in credential injection for '${containerName}'.`,
          });
        }
        const providers = rawProviders.filter(isHomeCredentialProvider);
        const uid = home["uid"];
        const gid = home["gid"];
        const generation = asString(home["generation"]);
        if (
          typeof uid !== "number" ||
          typeof gid !== "number" ||
          !Number.isInteger(uid) ||
          !Number.isInteger(gid) ||
          uid < 0 ||
          gid < 0 ||
          generation === undefined
        ) {
          throw new NodeRuntimeError({
            code: "credential-file-injection-failed",
            message: `Home credential injection for '${containerName}' is missing valid uid, gid, or generation.`,
          });
        }
        try {
          const script = buildLaunchHomeCredentialScript({
            home: filePath,
            uid,
            gid,
            generation,
            providers,
          });
          // `contentBase64` is already newline-separated base64 lines (`homeScriptStdin`): pass
          // verbatim on stdin without double-decoding.
          const stdin =
            contentBase64.length === 0 || contentBase64.endsWith("\n")
              ? contentBase64
              : `${contentBase64}\n`;
          const res = await exec(script, stdin, true, signal);
          if (!isHomeScriptSuccessExit(res.exitCode)) {
            throw new Error(
              res.detail.length > 0
                ? res.detail
                : `home credential script exited with status ${String(res.exitCode)}`,
            );
          }
        } catch (error) {
          throw new NodeRuntimeError({
            code: "credential-file-injection-failed",
            message: `Failed to write home credentials into '${filePath}' on '${containerName}': ${error instanceof Error ? error.message : String(error)}`,
          });
        }
        continue;
      }
      try {
        const script = buildPlainCredentialFileScript(filePath, mode);
        const res = await exec(script, contentBase64, false, signal);
        if (res.exitCode !== 0) {
          throw new Error(
            res.detail.length > 0
              ? res.detail
              : `credential file script exited with status ${String(res.exitCode)}`,
          );
        }
      } catch (error) {
        throw new NodeRuntimeError({
          code: "credential-file-injection-failed",
          message: `Failed to write credential file '${filePath}' into '${containerName}': ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  };

  const handleLaunch = async (
    params: Readonly<Record<string, unknown>>,
    externalAbortController?: AbortController,
  ): Promise<unknown> => {
    if (revoked || shuttingDown) {
      throw new NodeRuntimeError({
        code: revoked ? "node-revoked" : "adapter-unavailable",
        message: revoked
          ? "Node has been revoked and cannot launch workspaces."
          : "Node daemon is shutting down and cannot launch workspaces.",
      });
    }
    const abortController = externalAbortController ?? new AbortController();
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const inFlightEntry = { abort: () => abortController.abort(), settled };
    inFlightLaunches.add(inFlightEntry);
    // A sweep never removes the image a launch is resolving or starting a container from.
    const launchPublication = isRecord(params["publication"]) ? params["publication"] : undefined;
    const launchDigest =
      launchPublication === undefined ? undefined : publicationDigest(launchPublication);
    const releaseDigest =
      launchDigest === undefined ? undefined : holdLaunchingDigest(launchDigest);
    try {
      return await handleLaunchInner(params, abortController.signal);
    } finally {
      releaseDigest?.();
      inFlightLaunches.delete(inFlightEntry);
      resolveSettled();
    }
  };

  /** Each VM runner's labels, kept beside its disks so a recovery restores them after a prune. */
  const vmRunnersRoot = path.join(nodeStateRoot, "vm-runners");
  const decodeRunnerLabels = Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
  );
  const recordVmRunner = (name: string, labels: Readonly<Record<string, string>>): void => {
    ensurePrivateDir(nodeStateRoot);
    ensurePrivateDir(vmRunnersRoot);
    fs.writeFileSync(path.join(vmRunnersRoot, `${name}.json`), `${JSON.stringify(labels)}\n`, {
      mode: 0o600,
    });
  };
  const recordedVmRunner = (name: string): Readonly<Record<string, string>> | undefined => {
    try {
      const text = fs.readFileSync(path.join(vmRunnersRoot, `${name}.json`), "utf8");
      const decoded = decodeRunnerLabels(text);
      return decoded._tag === "Some" ? decoded.value : undefined;
    } catch {
      return undefined;
    }
  };
  const forgetVmRunner = (name: string): void => {
    fs.rmSync(path.join(vmRunnersRoot, `${name}.json`), { force: true });
  };
  /** Whether a resource id names a VM runner (a name), not a container (its id). */
  const isVmResourceName = (resourceId: string): boolean =>
    vmExecutor !== undefined && resourceId.startsWith(VM_RUNNER_PREFIX);

  /** Serve a VM's capture.sock and session.sock again, for a runner whose labels name its host. */
  const ensureVmCaptureRelay = async (name: string, controlScope: string): Promise<void> => {
    if (captureRelayByContainer.has(name) || options.imagePull === undefined) return;
    const captureHost = recordedVmRunner(name)?.[NODE_CAPTURE_HOST_LABEL];
    if (captureHost === undefined) return;
    if (revoked || shuttingDown) {
      throw new NodeRuntimeError({
        code: revoked ? "node-revoked" : "adapter-unavailable",
        message: "Cannot restore a VM's capture relay while the node is revoked or shutting down.",
      });
    }
    const controlDir = path.join(controlsRoot, controlScope);
    if (!fs.existsSync(controlDir)) return;
    const relay = await startCaptureSocketRelay({
      socketPath: path.join(controlDir, "capture.sock"),
      sessionSocketPath: path.join(controlDir, "session.sock"),
      captureHost,
      serverUrl: options.imagePull.serverUrl,
    });
    captureRelayByContainer.set(name, relay);
  };

  const hostVmExecutor = (): HostVmNodeExecutor => {
    if (vmExecutor === undefined) {
      throw new NodeRuntimeError({
        code: "unsupported-runtime",
        message: "This computer does not run host-vm workspaces.",
      });
    }
    return vmExecutor;
  };

  const handleHostVmStop = async (
    name: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<unknown> => {
    const phaseRaw = asString(params["phase"]);
    const phase = phaseRaw === "end" || phaseRaw === "remove" ? phaseRaw : undefined;
    const controlScope = vmControlScope(name);
    // The relay stays up through a planned stop: the guest's final flush goes through it.
    const outcome = await hostVmExecutor().stop({
      name,
      controlScope,
      phase,
      fence: params["fence"] === true,
    });
    if (phase !== "end") {
      await closeCaptureRelay(name);
      controlScopeByContainer.delete(name);
      containerNameByContainer.delete(name);
      forgetVmRunner(name);
      void removeSupersededImages();
    }
    return { outcome };
  };

  const handleHostVmRecover = async (
    name: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<unknown> => {
    const controlScope = vmControlScope(name);
    const recorded = recordedVmRunner(name);
    const runId = asString(params["runId"]) ?? recorded?.[NODE_RUN_ID_LABEL];
    const labels: Record<string, string> = {
      ...recorded,
      [NODE_MANAGED_LABEL]: "true",
      [NODE_ID_LABEL]: options.nodeId,
      [CONTROL_SCOPE_LABEL]: controlScope,
      ...(runId === undefined ? {} : { [NODE_RUN_ID_LABEL]: runId }),
    };
    // A recovery's whole point is the final capture: its relay is up before the guest boots.
    await ensureVmCaptureRelay(name, controlScope);
    return hostVmExecutor().recover({
      name,
      controlScope,
      ...(runId === undefined ? {} : { runId }),
      labels,
      secretEnv: asStringRecord(params["secretEnv"]),
    });
  };

  /**
   * A host-vm launch: the workspace image becomes the VM's base disk, and the runner boots it
   * behind its own egress proxy (`host-vm-runtime.ts`). The runner's name is the resource id, so
   * a recovery, which starts a fresh runner, keeps it. Refuses what a VM on a paired computer does
   * not do yet, never running it on Docker instead.
   */
  const handleHostVmLaunch = async (
    params: Readonly<Record<string, unknown>>,
    blueprint: Readonly<Record<string, unknown>>,
    publication: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const executor = vmExecutor;
    const availability = hostVmAvailability();
    if (executor === undefined || !offers("host-vm") || !availability.available) {
      throw new NodeRuntimeError({
        code: "unsupported-runtime",
        message: !offers("host-vm")
          ? "This computer runs Docker workspaces only (mend node up --runtime docker), and never runs a host-vm workspace on Docker instead."
          : availability.available
            ? "This computer does not offer host-vm, and never runs a host-vm workspace on Docker instead."
            : `This computer cannot run host-vm workspaces: ${availability.observed}. To run them here, ${availability.remedy}. It never runs a host-vm workspace on Docker instead.`,
      });
    }
    if (params["resourceTunnel"] !== undefined) {
      throw new NodeRuntimeError({
        code: "runtime-requirement-unsupported",
        message:
          "A host-vm workspace on a paired computer cannot reach project resources yet. Run this session on Docker on this computer, or on the server.",
      });
    }
    const networkPolicy = isRecord(blueprint["networkPolicy"])
      ? blueprint["networkPolicy"]
      : undefined;
    const brokered = Array.isArray(blueprint["brokeredSecrets"])
      ? blueprint["brokeredSecrets"]
      : [];
    if (networkPolicy?.["mode"] === "restricted" || brokered.length > 0) {
      throw new NodeRuntimeError({
        code: "runtime-requirement-unsupported",
        message:
          "A host-vm workspace on a paired computer runs the standard network policy only, and this session's access policy restricts its network or brokers project secrets. Run it on the server.",
      });
    }
    const runId = asString(params["runId"]);
    if (runId === undefined) {
      throw new NodeRuntimeError({
        code: "invalid-launch",
        message: "A host-vm launch needs its run id: the VM's disks are named by it.",
      });
    }
    const workspaceId = asString(params["workspaceId"]);
    const runtimeCfg = isRecord(blueprint["runtime"]) ? blueprint["runtime"] : {};
    const sources = isRecord(blueprint["sources"]) ? blueprint["sources"] : undefined;
    const workspaceSource = isRecord(sources?.["workspace"]) ? sources["workspace"] : undefined;
    const holdsCaptures = asString(workspaceSource?.["kind"]) === "capture";
    const name = vmRunnerName(runId);
    // The same short scope a container gets: `<scope>/capture.sock` stays inside sun_path.
    const controlScope = vmControlScope(name);

    const existing = await verifyOwnedContainer(name, runId, signal);
    if (existing.status === "foreign") {
      throw new NodeRuntimeError({
        code: "container-name-conflict",
        message: `Container name '${name}' belongs to a container not owned by this node and run.`,
      });
    }
    const docker = await verifyOwnedContainer(buildContainerName(prefix, runId), runId, signal);
    if (docker.status === "owned") {
      throw new NodeRuntimeError({
        code: "container-name-conflict",
        message: `Run '${runId}' already has a Docker workspace on this computer.`,
      });
    }
    const digest = publicationDigest(publication);
    if (digest === undefined) {
      throw new NodeRuntimeError({
        code: "invalid-launch",
        message: "A host-vm launch needs the workspace image's digest.",
      });
    }
    const imageRef = await ensureImageAvailable(publication, signal);
    if (signal.aborted || revoked || shuttingDown) {
      throw new NodeRuntimeError({
        code: revoked ? "node-revoked" : "adapter-unavailable",
        message: revoked
          ? "Launch aborted because node was revoked."
          : "Launch aborted because node daemon is shutting down.",
      });
    }

    // The guest dials capture over vsock, which the runner bridges to this scope's capture.sock:
    // the node serves it whatever the endpoint, before the guest boots.
    let captureHost: string | undefined;
    let relay: CaptureSocketRelay | undefined;
    if (holdsCaptures) {
      const endpoint = asString(workspaceSource?.["endpoint"]);
      if (endpoint === undefined || options.imagePull === undefined) {
        throw new NodeRuntimeError({
          code: "invalid-launch",
          message:
            endpoint === undefined
              ? "Capture workspace source is missing endpoint."
              : "A host-vm capture workspace needs this node's server connection for its capture relay.",
        });
      }
      captureHost = new URL(endpoint).host;
      if (!captureRelayByContainer.has(name)) {
        ensurePrivateDir(nodeStateRoot);
        ensurePrivateDir(controlsRoot);
        const controlDir = path.join(controlsRoot, controlScope);
        // Made here so the relay can bind before the runner exists; sealant's storage then hands
        // the scope to the runner's uid and this user's group (2770).
        if (!fs.existsSync(controlDir)) fs.mkdirSync(controlDir, { mode: 0o700 });
        relay = await startCaptureSocketRelay({
          socketPath: path.join(controlDir, "capture.sock"),
          sessionSocketPath: path.join(controlDir, "session.sock"),
          captureHost,
          serverUrl: options.imagePull.serverUrl,
        });
      }
    }

    const { bootEnv, recoveryBootEnv } = hostVmBootEnv({ params, blueprint });
    const tooling = isRecord(blueprint["tooling"]) ? blueprint["tooling"] : undefined;
    const services = isRecord(tooling?.["services"]) ? tooling["services"] : undefined;
    const dockerService = isRecord(services?.["docker"]) && services["docker"]["enabled"] === true;
    const customSshUser =
      holdsCaptures && encodeCaptureOwnerMap(workspaceSource?.["ownerMap"]).length > 0;
    const labels: Record<string, string> = {
      [NODE_MANAGED_LABEL]: "true",
      [NODE_ID_LABEL]: options.nodeId,
      [NODE_RUN_ID_LABEL]: runId,
      ...(workspaceId === undefined ? {} : { [NODE_WORKSPACE_ID_LABEL]: workspaceId }),
      [CONTROL_SCOPE_LABEL]: controlScope,
      ...(captureHost === undefined ? {} : { [NODE_CAPTURE_HOST_LABEL]: captureHost }),
      ...(customSshUser ? { [NODE_CUSTOM_SSH_USER_LABEL]: "true" } : {}),
    };
    try {
      await executor.launch(
        {
          name,
          controlScope,
          runId,
          labels,
          image: { digest, reference: imageRef },
          bootEnv,
          recoveryBootEnv,
          secretEnv: asStringRecord(params["secretEnv"]),
          dockerService,
          holdsCaptures,
        },
        signal,
      );
    } catch (error) {
      if (relay !== undefined) {
        await relay.close().catch(() => undefined);
        // The scope was made here for the relay; the executor left only its sockets.
        fs.rmSync(path.join(controlsRoot, controlScope), { recursive: true, force: true });
      }
      throw error;
    }
    controlScopeByContainer.set(name, controlScope);
    containerNameByContainer.set(name, name);
    if (relay !== undefined) captureRelayByContainer.set(name, relay);
    recordVmRunner(name, labels);

    try {
      await injectCredentialFiles(
        name,
        name,
        params["credentialFiles"],
        signal,
        async (script, stdin) => {
          const res = await executor.exec(controlScope, script, stdin);
          return { exitCode: res.exitCode, detail: res.output.trim() };
        },
      );
    } catch (error) {
      if (!holdsCaptures) {
        await executor
          .stop({ name, controlScope, phase: undefined, fence: true })
          .catch(() => undefined);
        await closeCaptureRelay(name);
        controlScopeByContainer.delete(name);
        containerNameByContainer.delete(name);
        forgetVmRunner(name);
      }
      throw error;
    }
    recordImageRun(digest, launchProject(runtimeCfg));
    return { resourceId: name, reference: name, status: "ready", controlScope };
  };

  const handleLaunchInner = async (
    params: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const requestedRuntime = asString(params["runtime"]);
    const blueprint = isRecord(params["blueprint"]) ? params["blueprint"] : undefined;
    const publication = isRecord(params["publication"]) ? params["publication"] : undefined;
    if (blueprint === undefined || publication === undefined) {
      throw new NodeRuntimeError({
        code: "invalid-launch",
        message: "Paired node launch requires blueprint and publication.",
      });
    }
    const networkPolicy = isRecord(blueprint["networkPolicy"])
      ? blueprint["networkPolicy"]
      : undefined;
    // An explicit host-vm request, or a policy that requires a VM, never runs on Docker. A launch
    // that names no runtime runs on Docker, unless this computer offers host-vm alone.
    const wantsVm =
      requestedRuntime === "host-vm" || networkPolicy?.["requireVmIsolation"] === true;
    const runtime: ComputeNodeRuntime =
      wantsVm || (requestedRuntime === undefined && !offers("docker")) ? "host-vm" : "docker";
    if (runtime === "docker" && !offers("docker")) {
      throw new NodeRuntimeError({
        code: "unsupported-runtime",
        message:
          "This computer runs host-vm workspaces only (mend node up --runtime host-vm). Choose host-vm for this session, or restart the node without --runtime.",
      });
    }
    const sources = isRecord(blueprint["sources"]) ? blueprint["sources"] : undefined;
    const workspaceSource = isRecord(sources?.["workspace"]) ? sources["workspace"] : undefined;
    const extraMounts = Array.isArray(sources?.["mounts"]) ? sources["mounts"] : [];
    const sourceKind = asString(workspaceSource?.["kind"]);
    if (sourceKind === "mount" || sourceKind === "standby" || extraMounts.length > 0) {
      throw new NodeRuntimeError({
        code: "runtime-requirement-unsupported",
        message: "A paired node workspace cannot bind directories from the control-plane server.",
      });
    }
    if (runtime === "host-vm") return handleHostVmLaunch(params, blueprint, publication, signal);

    const runtimeCfg = isRecord(blueprint["runtime"]) ? blueprint["runtime"] : {};
    const workingDirectory = asString(runtimeCfg["workingDirectory"]) ?? "/workspace";
    const ociRuntime = asString(runtimeCfg["ociRuntime"]) ?? "runc";
    const runId = asString(params["runId"]);
    const workspaceId = asString(params["workspaceId"]);
    const launchId = asString(params["launchId"]);
    const containerName = buildContainerName(prefix, runId);
    // Keep controlScope short (14 bytes) so `<controlsRoot>/<controlScope>/capture.sock` never
    // exceeds the kernel's 104-byte Unix domain socket path limit.
    const controlScope = `s-${crypto.createHash("sha256").update(containerName).digest("hex").slice(0, 12)}`;
    const holdsCaptures = sourceKind === "capture";
    const plannedStopGrace = holdsCaptures
      ? CAPTURE_STOP_GRACE_SECONDS
      : DEFAULT_STOP_GRACE_SECONDS;

    // Resolve optional resource tunnel metadata (fail closed if linked launch lacks a configured tunnel).
    let activeTunnel: ActiveWorkspaceTunnelInfo | undefined;
    if (params["resourceTunnel"] !== undefined) {
      const decodedTunnel = decodeLaunchResourceTunnel(params["resourceTunnel"]);
      if (decodedTunnel._tag === "Failure") {
        throw new NodeRuntimeError({
          code: "invalid-launch",
          message: "Launch RPC contains malformed resourceTunnel metadata.",
        });
      }
      if (runId === undefined) {
        throw new NodeRuntimeError({
          code: "invalid-launch",
          message: "Launch RPC with resourceTunnel requires runId.",
        });
      }
      const tunnelMeta = decodedTunnel.success;
      const found = resourceTunnel.getActiveForRun(runId);
      if (
        found === undefined ||
        found.streamId !== tunnelMeta.streamId ||
        found.reachSubnet !== tunnelMeta.reachSubnet
      ) {
        throw new NodeRuntimeError({
          code: "resource-tunnel-unavailable",
          message: `Resource tunnel for run '${runId}' is not configured on this paired node.`,
        });
      }
      activeTunnel = found;
    }

    // Check for an existing container BEFORE regenerating TLS keys or staging secrets.
    if (runId !== undefined) {
      const existing = await verifyOwnedContainer(containerName, runId, signal);
      if (existing.status === "foreign") {
        throw new NodeRuntimeError({
          code: "container-name-conflict",
          message: `Container name '${containerName}' belongs to another container not owned by this node and run.`,
        });
      }
      if (existing.status === "owned") {
        if (existing.running) {
          if (activeTunnel !== undefined) {
            await resourceTunnel.installWorkspaceRoutes(
              existing.id,
              { gatewayIp: activeTunnel.sidecarIp, reachSubnet: activeTunnel.reachSubnet },
              signal,
            );
          }
          await ensureCaptureRelayForContainer(existing.id, existing.controlScope);
          await awaitControlSocketReady(existing.id, existing.name, existing.controlScope, signal);
          await injectCredentialFiles(
            existing.id,
            existing.name,
            params["credentialFiles"],
            signal,
          );
          return {
            resourceId: existing.id,
            reference: existing.name,
            status: "ready",
            controlScope: existing.controlScope,
          };
        }
        if (holdsCaptures) {
          throw new NodeRuntimeError({
            code: "container-name-conflict",
            message: `Stopped capture container '${existing.name}' already exists for run '${runId}'.`,
          });
        }
        await runner("docker", ["rm", "-f", "-v", existing.id], { timeoutMs: 15_000, signal });
      }
    }

    const imageRef = await ensureImageAvailable(publication, signal);
    if (signal.aborted || revoked || shuttingDown) {
      throw new NodeRuntimeError({
        code: revoked ? "node-revoked" : "adapter-unavailable",
        message: revoked
          ? "Launch aborted because node was revoked."
          : "Launch aborted because node daemon is shutting down.",
      });
    }
    ensurePrivateDir(nodeStateRoot);
    ensurePrivateDir(controlsRoot);
    const controlDir = path.join(controlsRoot, controlScope);
    ensureTraversableDir(controlDir);
    ensurePrivateDir(controlTlsServerRoot);
    ensurePrivateDir(controlTlsClientRoot);
    const serverTlsDir = path.join(controlTlsServerRoot, controlScope);
    const clientTlsDir = path.join(controlTlsClientRoot, controlScope);
    ensurePrivateDir(serverTlsDir);
    ensurePrivateDir(clientTlsDir);
    const stagedClientTls = stageControlTlsFiles({
      serverDir: serverTlsDir,
      clientDir: clientTlsDir,
      material: generateControlTlsMaterial(controlScope),
    });
    controlClientTlsByScope.set(controlScope, stagedClientTls);

    const secretEnv = asStringRecord(params["secretEnv"]);
    const secretDir = stageSecretEnvFile(containerName, secretEnv);

    const dockerArgs: Array<string> = [
      "run",
      "-d",
      "--name",
      containerName,
      "--label",
      `${NODE_MANAGED_LABEL}=true`,
      "--label",
      `${NODE_ID_LABEL}=${options.nodeId}`,
      ...(runId === undefined ? [] : ["--label", `${NODE_RUN_ID_LABEL}=${runId}`]),
      ...(workspaceId === undefined
        ? []
        : ["--label", `${NODE_WORKSPACE_ID_LABEL}=${workspaceId}`]),
      "--label",
      `${CONTROL_SCOPE_LABEL}=${controlScope}`,
      "--label",
      `${STOP_GRACE_LABEL}=${String(plannedStopGrace)}`,
      "--stop-timeout",
      String(Math.min(CONTAINER_STOP_TIMEOUT_SECONDS, plannedStopGrace)),
      "--add-host",
      "host.docker.internal:host-gateway",
      "-p",
      `127.0.0.1:0:${String(CONTROL_WSS_CONTAINER_PORT)}`,
      "-w",
      workingDirectory,
      "-v",
      `${controlDir}:/run/sealant`,
      "-v",
      `${serverTlsDir}:/run/sealant/control-tls:ro`,
      "-e",
      `SEALANT_CONTROL_WSS_LISTEN=0.0.0.0:${String(CONTROL_WSS_CONTAINER_PORT)}`,
      "-e",
      "SEALANT_CONTROL_WSS_CERT=/run/sealant/control-tls/server.pem",
      "-e",
      "SEALANT_CONTROL_WSS_KEY=/run/sealant/control-tls/server.key",
      "-e",
      "SEALANT_CONTROL_WSS_CLIENT_CA=/run/sealant/control-tls/ca.pem",
    ];

    if (ociRuntime !== "runc") {
      dockerArgs.push("--runtime", ociRuntime);
    }

    if (activeTunnel !== undefined) {
      dockerArgs.push(
        "--network",
        activeTunnel.networkName,
        "--dns",
        activeTunnel.sidecarIp,
        "--cap-drop",
        "NET_RAW",
        "--label",
        `${RESOURCE_TUNNEL_NETWORK_LABEL}=${activeTunnel.networkName}`,
        "--label",
        `${RESOURCE_TUNNEL_GATEWAY_IP_LABEL}=${activeTunnel.sidecarIp}`,
        "--label",
        `${RESOURCE_TUNNEL_REACH_SUBNET_LABEL}=${activeTunnel.reachSubnet}`,
      );
    }

    // Local per-PC bulk/dependency cache (ADR 0030 §5.A, SLNT-1588): mounted via a pairing-scoped
    // Docker named volume outside `/workspace/repo` so package caches persist locally across PC
    // launches/moves without host bind-mount chmod/UID traps. Emitted before caller/platform env so
    // explicit overrides win.
    if (sourceKind === "capture") {
      dockerArgs.push("-v", bulkCacheMountSpec(options.nodeId));
      for (const [k, v] of Object.entries(BULK_CACHE_DEFAULT_ENV)) {
        dockerArgs.push("-e", `${k}=${v}`);
      }
    }

    // Caller userEnv FIRST so platform-owned env emitted later always wins.
    for (const [k, v] of Object.entries(asStringRecord(runtimeCfg["userEnv"]))) {
      if (k === NODE_IMAGE_PROJECT_ENV) continue;
      dockerArgs.push("-e", `${k}=${v}`);
    }

    if (secretDir !== undefined) {
      dockerArgs.push(
        "-v",
        `${secretDir}:/run/sealant/secrets:ro`,
        "-e",
        "SEALANT_SECRET_ENV_FILE=/run/sealant/secrets/env.json",
      );
    }

    const rewriteIfNeeded = (value: string): string =>
      rewriteLoopback ? rewriteContainerLoopbackUrl(value) : value;

    const rewriteSessionEndpoint = (value: string): string => {
      if (options.imagePull !== undefined && isPrivateCaptureEndpoint(value)) {
        const base = options.imagePull.serverUrl.replace(/\/+$/, "");
        return `${rewriteIfNeeded(base)}/api/nodes/channel`;
      }
      return rewriteIfNeeded(value);
    };

    let captureRelay: CaptureSocketRelay | undefined;

    // Workspace source env (capture or git).
    if (sourceKind === "capture" && workspaceSource !== undefined) {
      const endpoint = asString(workspaceSource["endpoint"]);
      if (endpoint === undefined) {
        cleanupSecretDir(containerName);
        throw new NodeRuntimeError({
          code: "invalid-launch",
          message: "Capture workspace source is missing endpoint.",
        });
      }
      const useCaptureRelay = options.imagePull !== undefined && isPrivateCaptureEndpoint(endpoint);
      if (useCaptureRelay && options.imagePull !== undefined) {
        try {
          const captureHost = new URL(endpoint).host;
          captureRelay = await startCaptureSocketRelay({
            socketPath: path.join(controlDir, "capture.sock"),
            sessionSocketPath: path.join(controlDir, "session.sock"),
            captureHost,
            serverUrl: options.imagePull.serverUrl,
          });
        } catch (error) {
          cleanupSecretDir(containerName);
          throw error instanceof NodeRuntimeError
            ? error
            : new NodeRuntimeError({
                code: "adapter-unavailable",
                message: `Failed to start capture socket relay: ${error instanceof Error ? error.message : String(error)}`,
              });
        }
      }
      dockerArgs.push(
        "-e",
        "SEALANT_WORKSPACE_SOURCE=capture",
        "-e",
        `SEALANT_CAPTURE_ENDPOINT=${useCaptureRelay ? endpoint : rewriteIfNeeded(endpoint)}`,
      );
      if (useCaptureRelay) {
        dockerArgs.push(
          "-e",
          "SEALANT_CAPTURE_DIAL=unix:/run/sealant/capture.sock",
          "-e",
          "MEND_SESSION_SOCKET=/run/sealant/session.sock",
        );
      }
      if (launchId !== undefined) {
        dockerArgs.push("-e", `SEALANT_CAPTURE_LAUNCH_ID=${launchId}`);
      }
      const worktreeId = asString(workspaceSource["worktreeId"]);
      if (worktreeId !== undefined) {
        dockerArgs.push("-e", `SEALANT_CAPTURE_WORKTREE_ID=${worktreeId}`);
      }
      const harnessHome = asString(workspaceSource["harnessHome"]);
      if (harnessHome !== undefined) {
        dockerArgs.push("-e", `SEALANT_CAPTURE_HARNESS_HOME=${harnessHome}`);
      }
      const transport = isRecord(workspaceSource["transport"])
        ? workspaceSource["transport"]
        : undefined;
      if (useCaptureRelay || transport?.["plaintext"] === true) {
        dockerArgs.push("-e", "SEALANT_CAPTURE_ALLOW_PLAINTEXT=true");
      }
      const channelCaPem = asString(transport?.["channelCaPem"]);
      if (channelCaPem !== undefined) {
        dockerArgs.push("-e", `SEALANT_CAPTURE_CA_PEM=${channelCaPem}`);
      }
      const objectCaPem = asString(transport?.["objectCaPem"]);
      if (objectCaPem !== undefined) {
        dockerArgs.push("-e", `SEALANT_CAPTURE_OBJECT_CA_PEM=${objectCaPem}`);
      }
      const finalDeadline = shutdownFinalDeadlineMs(plannedStopGrace * 1000);
      if (finalDeadline !== undefined) {
        dockerArgs.push("-e", `SEALANT_SHUTDOWN_FINAL_DEADLINE_MS=${String(finalDeadline)}`);
      }
    } else if (sourceKind === "git" && workspaceSource !== undefined) {
      const repoUrl = asString(workspaceSource["url"]);
      if (repoUrl !== undefined) {
        dockerArgs.push("-e", `SEALANT_WORKSPACE_REPO_URL=${repoUrl}`);
      }
      const repoRef = asString(workspaceSource["ref"]);
      if (repoRef !== undefined) {
        dockerArgs.push("-e", `SEALANT_WORKSPACE_REPO_REF=${repoRef}`);
      }
      const cloneAuth = isRecord(params["workspaceCloneAuth"])
        ? params["workspaceCloneAuth"]
        : undefined;
      if (cloneAuth?.["type"] === "http-token") {
        const username = asString(cloneAuth["username"]);
        const token = asString(cloneAuth["token"]);
        if (username !== undefined) {
          dockerArgs.push("-e", `SEALANT_WORKSPACE_HTTP_USERNAME=${username}`);
        }
        if (token !== undefined) {
          dockerArgs.push("-e", `SEALANT_WORKSPACE_HTTP_TOKEN=${token}`);
        }
      }
    }

    dockerArgs.push("-e", `SEALANT_OCI_RUNTIME=${ociRuntime}`);

    const harness = isRecord(blueprint["harness"]) ? blueprint["harness"] : undefined;
    const harnessId = asString(harness?.["id"]);
    const launchCmd = harnessId === undefined ? undefined : HARNESS_LAUNCH_COMMANDS[harnessId];
    if (harnessId !== undefined && launchCmd !== undefined) {
      dockerArgs.push(
        "-e",
        `SEALANT_HARNESS_BANNER=Starting ${harnessId} workspace`,
        "-e",
        `SEALANT_HARNESS_LAUNCH_COMMAND=${launchCmd}`,
      );
    }

    const captureHarnessHome =
      sourceKind === "capture" ? asString(workspaceSource?.["harnessHome"]) : undefined;
    for (const [k, v] of Object.entries(asStringRecord(runtimeCfg["env"]))) {
      if (CAPTURE_SOURCE_ONLY_ENV.has(k) || k === NODE_IMAGE_PROJECT_ENV) continue;
      if (captureHarnessHome !== undefined && k === "SEALANT_CAPTURE_HARNESS_HOME") continue;
      const value = k === "MEND_SESSION_ENDPOINT" ? rewriteSessionEndpoint(v) : v;
      dockerArgs.push("-e", `${k}=${value}`);
    }

    const telemetry = isRecord(params["telemetry"]) ? params["telemetry"] : undefined;
    if (telemetry !== undefined) {
      const telemetryEntries: ReadonlyArray<readonly [string, string | undefined]> = [
        ["SEALANT_TRACEPARENT", asString(telemetry["traceparent"])],
        ["SEALANT_TRACESTATE", asString(telemetry["tracestate"])],
        ["SEALANT_SENTRY_DSN", asString(telemetry["sentryDsn"])],
        ["SEALANT_SENTRY_ENVIRONMENT", asString(telemetry["environment"])],
        ["SEALANT_SENTRY_RELEASE", asString(telemetry["release"])],
      ];
      for (const [k, v] of telemetryEntries) {
        if (v !== undefined) dockerArgs.push("-e", `${k}=${v}`);
      }
    }

    for (const [k, v] of Object.entries(asStringRecord(params["platformEnv"]))) {
      const value = k === "MEND_SESSION_ENDPOINT" ? rewriteSessionEndpoint(v) : v;
      dockerArgs.push("-e", `${k}=${value}`);
    }
    for (const [k, v] of Object.entries(asStringRecord(params["credentialEnv"]))) {
      dockerArgs.push("-e", `${k}=${v}`);
    }
    if (sourceKind === "capture" && workspaceSource !== undefined) {
      const encodedOwnerMap = encodeCaptureOwnerMap(workspaceSource["ownerMap"]);
      dockerArgs.push("-e", `SEALANT_CAPTURE_OWNER_MAP=${encodedOwnerMap}`);
      if (encodedOwnerMap.length > 0) {
        dockerArgs.push("--label", `${NODE_CUSTOM_SSH_USER_LABEL}=true`);
      }
    }

    dockerArgs.push(imageRef);

    if (signal.aborted || revoked || shuttingDown) {
      await captureRelay?.close().catch(() => undefined);
      cleanupSecretDir(containerName);
      cleanupControlTls(controlScope);
      throw new NodeRuntimeError({
        code: revoked ? "node-revoked" : "adapter-unavailable",
        message: revoked
          ? "Launch aborted because node was revoked."
          : "Launch aborted because node daemon is shutting down.",
      });
    }

    let containerId: string;
    let adopted = false;
    try {
      const runResult = await runner("docker", dockerArgs, { timeoutMs: 60_000, signal });
      containerId = runResult.stdout.trim();
      if (containerId.length === 0) {
        throw new NodeRuntimeError({
          code: "adapter-unavailable",
          message: "docker run did not return a container ID.",
        });
      }
      if (signal.aborted || revoked || shuttingDown) {
        if (revoked) {
          await runner("docker", ["rm", "-f", "-v", containerId], { timeoutMs: 15_000 }).catch(
            () => undefined,
          );
          cleanupSecretDir(containerName);
          cleanupControlTls(controlScope);
          try {
            cleanupControlDir(controlScope);
          } catch {
            // Preserve the launch error; unsafe control root was already left untouched.
          }
        }
        await captureRelay?.close().catch(() => undefined);
        throw new NodeRuntimeError({
          code: revoked ? "node-revoked" : "adapter-unavailable",
          message: revoked
            ? "Launch aborted after container creation because node was revoked."
            : "Launch aborted after container creation because node daemon is shutting down.",
        });
      }
    } catch (runError) {
      if (runError instanceof NodeRuntimeError && runError.code === "node-revoked") {
        throw runError;
      }
      // Idempotent adopt ONLY when an existing container passes strict node+run ownership checks.
      try {
        const existing = await verifyOwnedContainer(containerName, runId, signal);
        if (existing.status === "owned" && existing.running) {
          containerId = existing.id;
          adopted = true;
        } else if (existing.status === "owned" && !holdsCaptures) {
          await runner("docker", ["rm", "-f", "-v", existing.id], { timeoutMs: 15_000, signal });
          const retry = await runner("docker", dockerArgs, { timeoutMs: 60_000, signal });
          containerId = retry.stdout.trim();
        } else if (existing.status === "foreign") {
          throw new NodeRuntimeError({
            code: "container-name-conflict",
            message: `Container name '${containerName}' belongs to a container not owned by this node.`,
          });
        } else {
          throw runError;
        }
      } catch (collisionError) {
        await captureRelay?.close().catch(() => undefined);
        cleanupSecretDir(containerName);
        cleanupControlTls(controlScope);
        if (collisionError instanceof NodeRuntimeError) throw collisionError;
        throw runError instanceof NodeRuntimeError
          ? runError
          : new NodeRuntimeError({
              code: "adapter-unavailable",
              message: `Failed to start Docker container '${containerName}': ${runError instanceof Error ? runError.message : String(runError)}`,
            });
      }
    }

    controlScopeByContainer.set(containerId, controlScope);
    containerNameByContainer.set(containerId, containerName);
    if (captureRelay !== undefined) {
      captureRelayByContainer.set(containerId, captureRelay);
    }

    try {
      if (activeTunnel !== undefined) {
        await resourceTunnel.installWorkspaceRoutes(
          containerId,
          { gatewayIp: activeTunnel.sidecarIp, reachSubnet: activeTunnel.reachSubnet },
          signal,
        );
      }
      await awaitControlSocketReady(containerId, containerName, controlScope, signal);
      await injectCredentialFiles(containerId, containerName, params["credentialFiles"], signal);
    } catch (error) {
      if (!adopted && !holdsCaptures) {
        await runner("docker", ["rm", "-f", "-v", containerId], { timeoutMs: 15_000 }).catch(
          () => undefined,
        );
        await closeCaptureRelay(containerId);
        controlWssPortByContainer.delete(containerId);
        controlScopeByContainer.delete(containerId);
        containerNameByContainer.delete(containerId);
        cleanupSecretDir(containerName);
        cleanupControlTls(controlScope);
        try {
          cleanupControlDir(controlScope);
        } catch {
          // Preserve the launch error; unsafe control root was already left untouched.
        }
      }
      throw error instanceof NodeRuntimeError
        ? error
        : new NodeRuntimeError({
            code: "adapter-unavailable",
            message: error instanceof Error ? error.message : String(error),
          });
    }

    // The image has run for this project: it is now the project's newest, and any image it
    // replaced goes once no container uses it.
    recordImageRun(publicationDigest(publication), launchProject(runtimeCfg));
    return {
      resourceId: containerId,
      reference: containerName,
      status: "ready",
      controlScope,
    };
  };

  const plannedStopContainer = async (resourceId: string): Promise<void> => {
    let grace = DEFAULT_STOP_GRACE_SECONDS;
    try {
      const res = await runner(
        "docker",
        ["inspect", "--format", `{{index .Config.Labels "${STOP_GRACE_LABEL}"}}`, resourceId],
        { timeoutMs: 10_000 },
      );
      const parsed = Number(res.stdout.trim());
      if (Number.isInteger(parsed) && parsed > 0) grace = Math.max(grace, parsed);
    } catch {
      // Fall back to default grace.
    }
    await runner("docker", ["stop", "-t", String(grace), resourceId], {
      timeoutMs: (grace + 15) * 1000,
    }).catch(() => undefined);
  };

  const handleStop = async (params: Readonly<Record<string, unknown>>): Promise<unknown> => {
    const resourceId = asString(params["resourceId"]);
    if (resourceId === undefined) {
      throw new NodeRuntimeError({
        code: "invalid-stop",
        message: "Stop RPC requires resourceId.",
      });
    }
    const owned = await requireOwnedContainer(resourceId, "stop");
    if (owned?.hostVm === true) return handleHostVmStop(owned.name, params);
    if (owned === null && isVmResourceName(resourceId)) return handleHostVmStop(resourceId, params);
    if (owned === null) {
      const staleName = containerNameByContainer.get(resourceId);
      const staleScope = controlScopeByContainer.get(resourceId);
      await closeCaptureRelay(resourceId);
      controlWssPortByContainer.delete(resourceId);
      controlScopeByContainer.delete(resourceId);
      containerNameByContainer.delete(resourceId);
      cleanupSecretDir(staleName);
      cleanupControlTls(staleScope);
      return { outcome: "not-found" };
    }
    const fence = params["fence"] === true;
    const phase = asString(params["phase"]);

    if (phase === "end") {
      if (!fence) await plannedStopContainer(owned.id);
      await runner("docker", ["kill", owned.id], { timeoutMs: 15_000 }).catch(() => undefined);
      try {
        const state = await inspectContainerState(owned.id);
        if (state.running) {
          throw new NodeRuntimeError({
            code: "adapter-unavailable",
            message: `Container '${owned.id}' is still running after stop.`,
          });
        }
        return { outcome: "stopped" };
      } catch (error) {
        if (error instanceof NodeRuntimeError) throw error;
        const msg = error instanceof Error ? error.message : String(error);
        if (isNoSuchContainer(msg)) return { outcome: "not-found" };
        throw new NodeRuntimeError({ code: "adapter-unavailable", message: msg });
      }
    }

    const name = owned.name;
    const scope = owned.controlScope;
    if (!fence && phase !== "remove") {
      await plannedStopContainer(owned.id);
    }

    let outcome: "stopped" | "not-found" = "stopped";
    try {
      await runner("docker", ["rm", "-f", "-v", owned.id], { timeoutMs: 30_000 });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (isNoSuchContainer(msg)) {
        outcome = "not-found";
      } else {
        try {
          await inspectContainerState(owned.id);
          throw new NodeRuntimeError({
            code: "adapter-unavailable",
            message: `Failed to remove container '${owned.id}': ${msg}`,
          });
        } catch (inspectError) {
          if (inspectError instanceof NodeRuntimeError) throw inspectError;
          const inspectMsg =
            inspectError instanceof Error ? inspectError.message : String(inspectError);
          if (isNoSuchContainer(inspectMsg)) {
            outcome = "not-found";
          } else {
            throw new NodeRuntimeError({
              code: "adapter-unavailable",
              message: `Failed to remove container '${owned.id}': ${msg}`,
            });
          }
        }
      }
    }

    await closeCaptureRelay(owned.id);
    await closeCaptureRelay(resourceId);
    controlWssPortByContainer.delete(owned.id);
    controlWssPortByContainer.delete(resourceId);
    controlScopeByContainer.delete(owned.id);
    controlScopeByContainer.delete(resourceId);
    containerNameByContainer.delete(owned.id);
    containerNameByContainer.delete(resourceId);
    cleanupSecretDir(name);
    cleanupControlTls(scope);
    cleanupControlDir(scope);
    if (owned.runId !== undefined) {
      await resourceTunnel.cleanupNetworkIfUnused(owned.runId).catch(() => undefined);
    }
    // Its container gone, an image a newer one replaced may now be unused.
    void removeSupersededImages();
    return { outcome };
  };

  const handleInspect = async (params: Readonly<Record<string, unknown>>): Promise<unknown> => {
    const resourceId = asString(params["resourceId"]);
    if (resourceId === undefined) {
      return { state: "missing", detail: "Missing resourceId." };
    }
    const owned = await requireOwnedContainer(resourceId, "inspect");
    // A VM runner removed after it ended leaves its data disk: the executor says so.
    if (owned?.hostVm === true) return hostVmExecutor().inspect(owned.name);
    if (owned === null && isVmResourceName(resourceId)) return hostVmExecutor().inspect(resourceId);
    if (owned === null) return { state: "missing" };
    let state;
    try {
      state = await inspectContainerState(owned.id);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (isNoSuchContainer(msg)) return { state: "missing" };
      throw new NodeRuntimeError({ code: "adapter-unavailable", message: msg });
    }
    if (state.status === "removing") return { state: "missing" };
    if (state.status !== "exited" && state.status !== "dead") {
      return { state: "running", platformState: state.status };
    }
    const logs = await readContainerLogs(owned.id);
    return {
      state: "exited",
      exitCode: state.exitCode,
      detail: `status: ${state.status}, exitCode: ${state.exitCode}${
        state.error.length > 0 ? `, error: ${state.error}` : ""
      }${logs === undefined ? "" : `\nLogs:\n${logs}`}`,
    };
  };

  const ensureWorkspaceTunnelRoutes = async (
    containerId: string,
    runId: string | undefined,
  ): Promise<void> => {
    const activeForRun = runId === undefined ? undefined : resourceTunnel.getActiveForRun(runId);
    const routeTarget =
      activeForRun !== undefined
        ? { gatewayIp: activeForRun.sidecarIp, reachSubnet: activeForRun.reachSubnet }
        : await inspectWorkspaceTunnelRouteLabels(containerId);
    if (routeTarget !== undefined) {
      await resourceTunnel.installWorkspaceRoutes(containerId, routeTarget);
    }
  };

  const handleRecover = async (params: Readonly<Record<string, unknown>>): Promise<unknown> => {
    const resourceId = asString(params["resourceId"]);
    if (resourceId === undefined) return { outcome: "missing" };
    const owned = await requireOwnedContainer(resourceId, "recover");
    if (owned?.hostVm === true) return handleHostVmRecover(owned.name, params);
    if (owned === null && isVmResourceName(resourceId)) {
      return handleHostVmRecover(resourceId, params);
    }
    if (owned === null) return { outcome: "missing" };
    let state;
    try {
      state = await inspectContainerState(owned.id);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (isNoSuchContainer(msg)) return { outcome: "missing" };
      throw new NodeRuntimeError({ code: "adapter-unavailable", message: msg });
    }
    if (state.status === "removing") return { outcome: "missing" };
    const scope = owned.controlScope;
    if (state.running) {
      await ensureCaptureRelayForContainer(owned.id, scope);
      try {
        await ensureWorkspaceTunnelRoutes(owned.id, owned.runId);
      } catch (error) {
        throw error instanceof NodeRuntimeError
          ? error
          : new NodeRuntimeError({
              code: "adapter-unavailable",
              message: error instanceof Error ? error.message : String(error),
            });
      }
      return { outcome: "running" };
    }

    const secretEnv = asStringRecord(params["secretEnv"]);
    const containerName = owned.name;
    if (Object.keys(secretEnv).length > 0) {
      stageSecretEnvFile(containerName, secretEnv);
    }

    await ensureCaptureRelayForContainer(owned.id, scope);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-node-recovery-"));
    try {
      const markerPath = path.join(tmpDir, RECOVERY_MARKER_NAME);
      fs.writeFileSync(markerPath, "recovery\n", { encoding: "utf8", mode: 0o644 });
      await runner("docker", ["cp", markerPath, `${owned.id}:/${RECOVERY_MARKER_NAME}`], {
        timeoutMs: 15_000,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    try {
      controlWssPortByContainer.delete(owned.id);
      await runner("docker", ["start", owned.id], { timeoutMs: 30_000 });
      await ensureWorkspaceTunnelRoutes(owned.id, owned.runId);
      await awaitControlSocketReady(owned.id, containerName, scope);
      return { outcome: "restarted" };
    } catch (error) {
      const ended = await inspectContainerState(owned.id).catch(() => undefined);
      if (
        ended !== undefined &&
        !ended.running &&
        ended.exitCode === SEALANTD_EXIT_NOTHING_TO_SAVE
      ) {
        return {
          outcome: "nothing-to-save",
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      throw error instanceof NodeRuntimeError
        ? error
        : new NodeRuntimeError({
            code: "adapter-unavailable",
            message: error instanceof Error ? error.message : String(error),
          });
    }
  };

  const locateLocalContainer: NonNullable<DockerNodeRuntime["locateLocalContainer"]> = async (
    query,
  ) => {
    if (query.runId !== undefined && query.runId.length > 0) {
      let owned = await verifyOwnedContainer(buildContainerName(prefix, query.runId), query.runId);
      if (!(owned.status === "owned" && owned.running) && vmExecutor !== undefined) {
        owned = await verifyOwnedContainer(vmRunnerName(query.runId), query.runId);
      }
      if (owned.status === "owned" && owned.running) {
        return {
          resourceId: owned.id,
          runId: owned.runId ?? query.runId,
          ...(owned.customSshUser ? { customSshUser: true } : {}),
        };
      }
    }
    if (query.workspaceId !== undefined && query.workspaceId.length > 0) {
      const listed = await runner(
        "docker",
        [
          "ps",
          "-q",
          "--no-trunc",
          "--filter",
          `label=${NODE_MANAGED_LABEL}=true`,
          "--filter",
          `label=${NODE_ID_LABEL}=${options.nodeId}`,
          "--filter",
          `label=${NODE_WORKSPACE_ID_LABEL}=${query.workspaceId}`,
        ],
        { timeoutMs: 10_000, allowNonZero: true },
      );
      if (listed.exitCode !== 0) return null;
      const ids = listed.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      for (const id of ids) {
        const owned = await verifyOwnedContainer(id);
        if (owned.status === "owned" && owned.running && owned.runId !== undefined) {
          return {
            resourceId: owned.id,
            runId: owned.runId,
            ...(owned.customSshUser ? { customSshUser: true } : {}),
          };
        }
      }
    }
    return null;
  };

  const handleLocate = async (params: Readonly<Record<string, unknown>>): Promise<unknown> => {
    const runId = asString(params["runId"]);
    if (runId === undefined) return null;
    let owned = await verifyOwnedContainer(buildContainerName(prefix, runId), runId);
    if (owned.status !== "owned" && vmExecutor !== undefined) {
      owned = await verifyOwnedContainer(vmRunnerName(runId), runId);
    }
    if (owned.status !== "owned") return null;
    return {
      // A VM runner is known by its name, which a recovery keeps.
      resourceId: owned.hostVm ? owned.name : owned.id,
      reference: owned.name,
      controlScope: owned.controlScope,
    };
  };

  const handleRpc: DockerNodeRuntime["handleRpc"] = (method, rawParams) =>
    Effect.gen(function* () {
      const params = rawParams ?? {};
      switch (method) {
        case "capabilities":
          return yield* probeCapabilities();
        case "launch":
          return yield* Effect.callback<unknown, NodeRuntimeError>((resume) => {
            const controller = new AbortController();
            handleLaunch(params, controller).then(
              (result) => resume(Effect.succeed(result)),
              (cause) =>
                resume(
                  Effect.fail(
                    cause instanceof NodeRuntimeError
                      ? cause
                      : new NodeRuntimeError({
                          code: "launch-failed",
                          message: cause instanceof Error ? cause.message : String(cause),
                        }),
                  ),
                ),
            );
            return Effect.sync(() => {
              controller.abort();
            });
          });
        case "stop":
          return yield* Effect.tryPromise({
            try: () => handleStop(params),
            catch: (cause) =>
              cause instanceof NodeRuntimeError
                ? cause
                : new NodeRuntimeError({
                    code: "stop-failed",
                    message: cause instanceof Error ? cause.message : String(cause),
                  }),
          });
        case "inspect":
          return yield* Effect.tryPromise({
            try: () => handleInspect(params),
            catch: (cause) =>
              cause instanceof NodeRuntimeError
                ? cause
                : new NodeRuntimeError({
                    code: "inspect-failed",
                    message: cause instanceof Error ? cause.message : String(cause),
                  }),
          });
        case "recover":
          return yield* Effect.tryPromise({
            try: () => handleRecover(params),
            catch: (cause) =>
              cause instanceof NodeRuntimeError
                ? cause
                : new NodeRuntimeError({
                    code: "recover-failed",
                    message: cause instanceof Error ? cause.message : String(cause),
                  }),
          });
        case "locate":
          return yield* Effect.tryPromise({
            try: () => handleLocate(params),
            catch: (cause) =>
              cause instanceof NodeRuntimeError
                ? cause
                : new NodeRuntimeError({
                    code: "locate-failed",
                    message: cause instanceof Error ? cause.message : String(cause),
                  }),
          });
        case "fence-notice":
          return yield* Effect.tryPromise({
            try: () => fencedPreservation.handleFenceNotice(params),
            catch: (cause) =>
              cause instanceof NodeRuntimeError
                ? cause
                : new NodeRuntimeError({
                    code: "fence-notice-failed",
                    message: cause instanceof Error ? cause.message : String(cause),
                  }),
          });
        case "preservation.export":
          return yield* Effect.tryPromise({
            try: () => fencedPreservation.handlePreservationExport(params),
            catch: (cause) =>
              cause instanceof NodeRuntimeError
                ? cause
                : new NodeRuntimeError({
                    code: "preservation-export-failed",
                    message: cause instanceof Error ? cause.message : String(cause),
                  }),
          });
        case "preservation.discard":
          return yield* Effect.tryPromise({
            try: () => fencedPreservation.handlePreservationDiscard(params),
            catch: (cause) =>
              cause instanceof NodeRuntimeError
                ? cause
                : new NodeRuntimeError({
                    code: "preservation-discard-failed",
                    message: cause instanceof Error ? cause.message : String(cause),
                  }),
          });
        case "resource-tunnel.configure":
          return yield* resourceTunnel.configure(params).pipe(
            Effect.mapError(
              (error) =>
                new NodeRuntimeError({
                  code: error.code,
                  message: error.message,
                }),
            ),
          );
        case "resource-tunnel.teardown":
          return yield* resourceTunnel.teardown(params).pipe(
            Effect.mapError(
              (error) =>
                new NodeRuntimeError({
                  code: error.code,
                  message: error.message,
                }),
            ),
          );
        default:
          return yield* new NodeRuntimeError({
            code: "unknown-method",
            message: `Unsupported node RPC method '${method}'.`,
          });
      }
    });

  const connectSocketScoped = (
    connect: () => net.Socket,
    description: string,
  ): Effect.Effect<net.Socket, NodeRuntimeError, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.callback<net.Socket, NodeRuntimeError>((resume) => {
        const socket = connect();
        let settled = false;
        const onConnect = () => {
          if (settled) return;
          settled = true;
          socket.off("error", onError);
          resume(Effect.succeed(socket));
        };
        const onError = (error: Error) => {
          if (settled) return;
          settled = true;
          socket.off("connect", onConnect);
          socket.destroy();
          resume(
            Effect.fail(
              new NodeRuntimeError({
                code: "stream-connect-failed",
                message: `Failed to connect ${description}: ${error.message}`,
              }),
            ),
          );
        };
        socket.once("connect", onConnect);
        socket.once("error", onError);
        return Effect.sync(() => {
          if (!settled) {
            settled = true;
            socket.off("connect", onConnect);
            socket.off("error", onError);
            socket.destroy();
          }
        });
      }),
      (socket) =>
        Effect.sync(() => {
          if (!socket.destroyed) socket.destroy();
        }),
    );

  const openControlSocket: DockerNodeRuntime["openControlSocket"] = (resourceId) =>
    Effect.gen(function* () {
      const owned = yield* Effect.tryPromise({
        try: () => requireOwnedContainer(resourceId, "open control socket for"),
        catch: (cause) =>
          cause instanceof NodeRuntimeError
            ? cause
            : new NodeRuntimeError({
                code: "control-socket-missing",
                message: cause instanceof Error ? cause.message : String(cause),
              }),
      });
      if (owned === null) {
        return yield* new NodeRuntimeError({
          code: "control-socket-missing",
          message: `No owned container found for '${resourceId}'.`,
        });
      }
      const scope = owned.controlScope;
      const socketPath = yield* Effect.try({
        try: () => resolveValidatedControlSocketPath(scope),
        catch: (cause) =>
          cause instanceof NodeRuntimeError
            ? cause
            : new NodeRuntimeError({
                code: "adapter-unavailable",
                message: cause instanceof Error ? cause.message : String(cause),
              }),
      });
      if (socketPath !== null) {
        const unixReachable = yield* Effect.promise(() => canConnectUnixSocket(socketPath));
        if (unixReachable) {
          return yield* connectSocketScoped(
            () => net.createConnection(socketPath),
            `control socket '${socketPath}'`,
          );
        }
      }
      const wssPort = yield* Effect.promise(() => resolveControlWssPort(owned.id));
      const clientTls = resolveControlClientTls(scope);
      if (wssPort !== undefined && clientTls !== undefined) {
        return yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: async () =>
              createWebSocketDuplex(await dialControlWss(wssPort, clientTls, 10_000)),
            catch: (cause) =>
              new NodeRuntimeError({
                code: "stream-connect-failed",
                message: `Failed to connect control WSS on 127.0.0.1:${String(wssPort)}: ${cause instanceof Error ? cause.message : String(cause)}`,
              }),
          }),
          (duplex) =>
            Effect.sync(() => {
              if (!duplex.destroyed) duplex.destroy();
            }),
        );
      }
      if (socketPath === null) {
        return yield* new NodeRuntimeError({
          code: "control-socket-missing",
          message: `Control socket for '${resourceId}' is missing.`,
        });
      }
      return yield* connectSocketScoped(
        () => net.createConnection(socketPath),
        `control socket '${socketPath}'`,
      );
    });

  const openForwardSocket: DockerNodeRuntime["openForwardSocket"] = (input) =>
    Effect.gen(function* () {
      if (input.protocol !== "tcp") {
        return yield* new NodeRuntimeError({
          code: "unsupported-protocol",
          message: `Forwarding protocol '${input.protocol}' is not supported; only tcp is supported.`,
        });
      }
      const owned = yield* Effect.tryPromise({
        try: () => requireOwnedContainer(input.resourceId, "forward port to"),
        catch: (cause) =>
          cause instanceof NodeRuntimeError
            ? cause
            : new NodeRuntimeError({
                code: "forward-target-unavailable",
                message: cause instanceof Error ? cause.message : String(cause),
              }),
      });
      if (owned === null) {
        return yield* new NodeRuntimeError({
          code: "forward-target-unavailable",
          message: `Owned container '${input.resourceId}' was not found.`,
        });
      }
      if (owned.hostVm) {
        // The guest sits behind its runner on an internal network: ports reach it through
        // sealantd's own forwards over the control socket, never a container address.
        return yield* new NodeRuntimeError({
          code: "forward-target-unavailable",
          message: `Host VM '${owned.name}' has no container address to forward to; forward through its control socket.`,
        });
      }
      const ip = yield* Effect.tryPromise({
        try: async () => {
          const res = await runner(
            "docker",
            [
              "inspect",
              "--format",
              "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}",
              "--",
              owned.id,
            ],
            { timeoutMs: 10_000 },
          );
          const first = res.stdout
            .trim()
            .split(/\s+/)
            .find((addr) => addr.length > 0);
          if (first === undefined) {
            throw new NodeRuntimeError({
              code: "forward-target-unavailable",
              message: `Container '${owned.name}' has no reachable container IP address.`,
            });
          }
          return first;
        },
        catch: (cause) =>
          cause instanceof NodeRuntimeError
            ? cause
            : new NodeRuntimeError({
                code: "forward-target-unavailable",
                message: cause instanceof Error ? cause.message : String(cause),
              }),
      });
      return yield* connectSocketScoped(
        () => net.createConnection({ host: ip, port: input.port }),
        `forward target ${ip}:${input.port}`,
      );
    });

  const watchExits: DockerNodeRuntime["watchExits"] = (onExit) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const child = spawn(
          "docker",
          [
            "events",
            "--filter",
            `label=${NODE_MANAGED_LABEL}=true`,
            "--filter",
            `label=${NODE_ID_LABEL}=${options.nodeId}`,
            "--filter",
            "event=die",
            "--format",
            `{{.Actor.ID}}\t{{index .Actor.Attributes "exitCode"}}\t{{index .Actor.Attributes "${HOST_VM_LABEL}"}}\t{{index .Actor.Attributes "name"}}`,
          ],
          { stdio: ["ignore", "pipe", "ignore"], shell: false },
        );
        let buffer = "";
        child.stdout.on("error", () => {});
        child.on("error", () => {});
        child.stdout.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          for (;;) {
            const newline = buffer.indexOf("\n");
            if (newline === -1) break;
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (line.length === 0) continue;
            const [containerId, exitCodeRaw, hostVmRaw, nameRaw] = line.split("\t");
            // A VM runner is known by its name, which a recovery keeps.
            const resourceId =
              hostVmRaw?.trim() === "1" && nameRaw !== undefined && nameRaw.trim().length > 0
                ? nameRaw.trim()
                : containerId;
            if (resourceId === undefined || resourceId.length === 0) continue;
            const parsedCode = Number(exitCodeRaw);
            onExit({
              type: "runtime-exit",
              resourceId,
              state: "exited",
              ...(Number.isInteger(parsedCode) ? { exitCode: parsedCode } : {}),
            });
          }
        });
        return child;
      }),
      (child) =>
        Effect.sync(() => {
          if (!child.killed && child.exitCode === null) child.kill("SIGTERM");
          child.stdout.destroy();
        }),
    ).pipe(Effect.asVoid);

  const closeRelays: DockerNodeRuntime["closeRelays"] = () =>
    Effect.gen(function* () {
      yield* Effect.promise(async () => {
        shuttingDown = true;
        // Abort and join any in-flight launches first so no cold pull can finish and register a new
        // relay after our snapshot; already-completed running containers are left untouched.
        const pending = Array.from(inFlightLaunches);
        for (const entry of pending) entry.abort();
        if (pending.length > 0) {
          await Promise.allSettled(pending.map((entry) => entry.settled));
        }
        for (const id of Array.from(captureRelayByContainer.keys())) {
          await closeCaptureRelay(id);
        }
      });
      yield* resourceTunnel.closeRelays();
    });

  const reconcileRunningContainers: DockerNodeRuntime["reconcileRunningContainers"] = () =>
    Effect.gen(function* () {
      const listed = yield* Effect.tryPromise({
        try: () =>
          runner(
            "docker",
            [
              "ps",
              "-q",
              "--no-trunc",
              "--filter",
              `label=${NODE_MANAGED_LABEL}=true`,
              "--filter",
              `label=${NODE_ID_LABEL}=${options.nodeId}`,
            ],
            { timeoutMs: 10_000 },
          ),
        catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
      }).pipe(Effect.result);

      if (listed._tag === "Failure") {
        yield* Effect.logWarning(
          `mend node: failed listing running containers on startup reconciliation: ${listed.failure}`,
        );
        return;
      }

      const ids = listed.success.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

      for (const id of ids) {
        const checked = yield* Effect.tryPromise({
          try: () => verifyOwnedContainer(id),
          catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
        }).pipe(Effect.result);
        if (checked._tag === "Failure") {
          yield* Effect.logWarning(
            `mend node: failed verifying ownership of container '${id}' during startup reconciliation: ${checked.failure}`,
          );
          continue;
        }
        if (checked.success.status !== "owned" || !checked.success.running) continue;
        const owned = checked.success;
        const restored = yield* Effect.tryPromise({
          try: () =>
            owned.hostVm
              ? ensureVmCaptureRelay(owned.name, owned.controlScope)
              : ensureCaptureRelayForContainer(owned.id, owned.controlScope),
          catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
        }).pipe(Effect.result);
        if (restored._tag === "Failure") {
          yield* Effect.logWarning(
            `mend node: failed restoring capture/session relay for surviving container '${owned.name}' (${owned.id}): ${restored.failure}`,
          );
        }
      }
      yield* resourceTunnel.reconcileOnStartup();
      // Images replaced while the daemon was down, or still in use when it last tried.
      yield* Effect.promise(() => removeSupersededImages());
      yield* Effect.tryPromise({
        try: () => fencedPreservation.pruneExpiredAndOverBudget(),
        catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
      }).pipe(
        Effect.catch((failure) =>
          Effect.logWarning(
            `mend node: failed pruning expired fenced preservations on startup: ${failure}`,
          ),
        ),
      );
    });

  const stopAllManagedContainers: DockerNodeRuntime["stopAllManagedContainers"] = () =>
    Effect.gen(function* () {
      const errors: Array<string> = [];
      const vmNames: Array<string> = [];
      yield* Effect.promise(async () => {
        revoked = true;
        shuttingDown = true;
        // Abort and join every in-flight launch before sweeping containers and staged material.
        const pending = Array.from(inFlightLaunches);
        for (const entry of pending) entry.abort();
        if (pending.length > 0) {
          await Promise.allSettled(pending.map((entry) => entry.settled));
        }

        for (const id of Array.from(captureRelayByContainer.keys())) {
          await closeCaptureRelay(id);
        }

        let ids: ReadonlyArray<string> = [];
        try {
          const res = await runner(
            "docker",
            [
              "ps",
              "-aq",
              "--no-trunc",
              "--filter",
              `label=${NODE_MANAGED_LABEL}=true`,
              "--filter",
              `label=${NODE_ID_LABEL}=${options.nodeId}`,
            ],
            { timeoutMs: 10_000 },
          );
          ids = res.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
        } catch (error) {
          errors.push(
            `Failed to list managed containers: ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        for (const id of ids) {
          let owned: OwnedContainerCheck;
          try {
            owned = await verifyOwnedContainer(id);
          } catch (error) {
            errors.push(
              `Failed to verify ownership of container '${id}' before removal: ${error instanceof Error ? error.message : String(error)}`,
            );
            continue;
          }
          if (owned.status === "missing") continue;
          if (owned.status === "foreign") {
            errors.push(
              `Refusing to remove foreign container '${owned.name || id}' during revocation of node '${options.nodeId}'.`,
            );
            continue;
          }
          const name = owned.name;
          const scope = owned.controlScope;
          if (owned.hostVm) {
            // Its proxy, networks and disks go with it, below.
            vmNames.push(name);
            await closeCaptureRelay(name);
            continue;
          }
          try {
            await runner("docker", ["rm", "-f", "-v", owned.id], { timeoutMs: 15_000 });
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (!isNoSuchContainer(msg)) {
              errors.push(`Failed to remove managed container '${name}': ${msg}`);
            }
          }
          await closeCaptureRelay(owned.id);
          controlWssPortByContainer.delete(owned.id);
          controlScopeByContainer.delete(owned.id);
          containerNameByContainer.delete(owned.id);
          cleanupSecretDir(name);
          cleanupControlTls(scope);
          try {
            cleanupControlDir(scope);
          } catch (error) {
            errors.push(
              `Failed to remove control directory for '${name}': ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      });

      // Every VM: runner, proxy, networks and the disks the runner's uid owns, which this user
      // cannot delete itself, BEFORE sweeping nodeStateRoot. Disks a crashed launch left count.
      if (vmExecutor !== undefined) {
        const vmErrors = yield* Effect.promise(() => vmExecutor.removeAll(vmNames));
        errors.push(...vmErrors);
      }

      // Tear down all resource tunnel sidecars, per-run networks (now that workspaces detached),
      // and staged tunnel directories BEFORE sweeping nodeStateRoot.
      const tunnelErrors = yield* resourceTunnel.revokeAll();
      errors.push(...tunnelErrors);

      // Remove every image this pairing loaded, now that its containers are gone, before the
      // ledger goes with the state directory. Never forced: an image a container outside this
      // pairing still uses stays, named, and is reported, but does not hold up the revoke.
      const keptImages = yield* Effect.promise(() =>
        withLedger(async () => {
          const kept: Array<string> = [];
          for (const image of readLoadedImages(loadedImagesPath)) {
            if ((await removeLoadedImage(image)) === "kept") kept.push(image.reference);
          }
          return kept;
        }).catch((): ReadonlyArray<string> => []),
      );
      if (keptImages.length > 0) {
        yield* Effect.logWarning(
          `mend node: kept ${String(keptImages.length)} loaded image(s) a container still uses: ${keptImages.join(", ")}`,
        );
      }

      // Sweep ONLY this pairing's scoped state directory (and tmp socket root if different) BEFORE
      // removing bulk cache Docker volumes so revocation always deletes pairing secrets & TLS
      // material first without touching sibling pairings.
      yield* Effect.sync(() => {
        const rootsToSweep = controlsRoot.startsWith(`${nodeStateRoot}${path.sep}`)
          ? [nodeStateRoot]
          : [nodeStateRoot, controlsRoot];
        for (const root of rootsToSweep) {
          try {
            if (assertOwnedPrivateRoot(root) === "missing") continue;
            fs.rmSync(root, { recursive: true, force: true });
          } catch (error) {
            errors.push(
              `Failed to remove node state directory '${root}': ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        verifiedImageIdByDigest.clear();
        controlClientTlsByScope.clear();
      });

      // Best-effort removal of this pairing's Docker named bulk cache volume after secrets are gone.
      yield* Effect.promise(async () => {
        try {
          await runner("docker", removeBulkCacheVolumeArgs(options.nodeId), { timeoutMs: 15_000 });
        } catch {
          // Best-effort: missing volume or non-fatal Docker error must not block revocation.
        }
      });
      return errors;
    });

  return {
    probeCapabilities,
    handleRpc,
    openControlSocket,
    openForwardSocket,
    watchExits,
    watchSidecarRestarts: resourceTunnel.watchSidecarRestarts,
    locateLocalContainer,
    deliverResourceDatagram: resourceTunnel.deliverInboundDatagram,
    attachResourceDatagramSender: resourceTunnel.attachOutboundSender,
    reconcileRunningContainers,
    closeRelays,
    stopAllManagedContainers,
  };
};
