import * as fsp from "node:fs/promises";
import * as http from "node:http";
import type * as net from "node:net";
import * as path from "node:path";
import { gzipSync } from "node:zlib";

import type { SessionId, SessionProcessId } from "@mend/domain";
import type {
  AgentHookReport,
  ServiceBrowserScheme,
  SessionRepository,
} from "@mend/domain/workbench";
import { DeploymentConfig, StoreConfig } from "@mend/store";
import { Config, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import type { SessionCaptureApi } from "./capture-channel.ts";
import { DOPPLER_HELPER_SCRIPT } from "./doppler-helper.ts";
import { GIT_CREDENTIAL_HELPER_SCRIPT } from "./git-credential.ts";
import {
  GIT_SSH_SHIM_SCRIPT,
  type GitTransportPlan,
  type GitTransportRequest,
} from "./git-transport.ts";
import {
  type ChannelCaller,
  type McpCallerUnavailableError,
  MEND_AGENT_PROCESS_ENV,
  MEND_MCP_AGENT_PROCESS_HEADER,
  MEND_MCP_CALL_KEY_HEADER,
  MEND_MCP_HARNESS_TIMEOUT_SECONDS,
  MEND_MCP_PATH,
  MEND_MCP_STILL_WAITING,
  MEND_MCP_TOOL_TIMEOUT_SECONDS,
} from "./mend-mcp/caller.ts";
import { piMcpExtensionSource } from "./mend-mcp/pi-extension.ts";
import {
  type HarvestedSignIns,
  type KeepSignInsAnswer,
  MEND_MCP_SIGN_INS_PATH,
  SIGN_IN_WATCH_SOURCE,
} from "./mend-mcp/sign-ins.ts";
import type { PickupGrant } from "./pickup-tickets.ts";
import { CHROMIUM_WRAPPER_SCRIPT } from "./screen/chromium.ts";
import type { ScreenPasswords } from "./screen/passwords.ts";
import { SCRIPT_TRANSPORT_PRELUDE } from "./script-transport.ts";
import {
  handleGitConnect,
  handleSessionRequest,
  makeChannelRuntime,
  SessionChannelRegistry,
} from "./session-channel.ts";
import type { AddableProject } from "./session-repositories.ts";
import type { WorkspaceLandOutcome } from "./workspace-git-hooks.ts";

const MCP_BRIDGE_ASK_FOR_MS = (MEND_MCP_TOOL_TIMEOUT_SECONDS - 10) * 1000;

/**
 * The in-workspace control surface (docs/SESSION-SERVICES.md): one unix
 * socket PER SESSION, bind-mounted read-only at /run/mend inside that
 * session's workspace. Auth is the mount boundary — whoever can open the
 * socket IS the session; every verb it serves is already scoped to that one
 * session by construction, so there is no token to leak and nothing an agent
 * can reach beyond what its own terminal could already do.
 *
 * The host side is dumb infra: bind the socket, stage the `mend` helper
 * script beside it, route tiny JSON requests to the closures the engine
 * provides. The engine owns the semantics; this file owns the plumbing —
 * the route table and the git tunnel live in `session-channel.ts`, shared
 * with the network listener.
 *
 * Socket dirs live under the store (`<store>/_run/sessions/<id>`) — already
 * inside the platform's mount allowlist, `_`-prefixed like `_references`.
 * Paths are deterministic per session, so a Mend restart re-binds the same
 * path and the running workspace's mount comes back to life without touching
 * the container.
 *
 * Kubernetes mode (docs/KUBERNETES.md): the store is an RWX claim shared with
 * Pods on other nodes, and a Unix socket on it would be neither reachable nor
 * sane. The directory is still staged (the helper and the git shim are
 * mounted at /run/mend exactly as before) but NO socket is created; the
 * session is registered for the network channel instead, and the scripts
 * fall back to `MEND_SESSION_ENDPOINT` when `/run/mend/mend.sock` is absent.
 */

/**
 * A request from the in-workspace helper that Mend refused: `message` is what the helper prints,
 * answered as the request's refusal.
 */
export class HelperRequestRefused extends Schema.TaggedError<HelperRequestRefused>()(
  "HelperRequestRefused",
  { message: Schema.String },
) {}

/** What the engine serves over a session's socket — every closure pre-scoped. */
export interface SessionSocketApi {
  readonly doppler?: ((input: unknown) => Effect.Effect<unknown, HelperRequestRefused>) | undefined;
  readonly recipes: () => Effect.Effect<unknown, HelperRequestRefused>;
  readonly listServices: () => Effect.Effect<unknown>;
  readonly runServiceRecipe: (name: string) => Effect.Effect<unknown, HelperRequestRefused>;
  readonly runService: (
    argv: ReadonlyArray<string>,
    port: number,
    name: string | null,
    protocol?: "tcp" | "udp",
    browserScheme?: ServiceBrowserScheme,
  ) => Effect.Effect<unknown, HelperRequestRefused>;
  readonly addService: (
    port: number,
    name: string | null,
    protocol?: "tcp" | "udp",
    browserScheme?: ServiceBrowserScheme,
  ) => Effect.Effect<unknown, HelperRequestRefused>;
  readonly stopService: (processId: string) => Effect.Effect<unknown, HelperRequestRefused>;
  readonly restartService: (processId: string) => Effect.Effect<unknown, HelperRequestRefused>;
  /**
   * End the agent from inside the workspace — same semantics as the session
   * page's Stop. The caller's own shell may be in the blast radius, so the
   * route answers before the engine acts.
   */
  readonly stopSession: () => Effect.Effect<unknown, HelperRequestRefused>;
  /**
   * `mend land` (docs/adr/0007-landing.md, "Surfaces"): the agent asks Mend to land the session's
   * change, because the person asked it to publish. Mend lands as the change's owner, exactly as
   * the Land panel does, never force-pushes and never moves the session's branch, and answers
   * with the landing's lines or why it did not land.
   */
  readonly land: () => Effect.Effect<WorkspaceLandOutcome>;
  /**
   * `mend hook <claude|codex>`: the session's terminal agent's own hook says it waits for the
   * person, or goes on. Only the live agent-pty the report names by its harness session id takes
   * the fact (`agentHookTarget`).
   */
  readonly agentHook: (report: AgentHookReport) => Effect.Effect<AgentHookOutcome>;
  /**
   * `mend resource` (ADR 0019): the session whose project's resources a request asks about. A
   * token that reaches no helper route refuses it, as it refuses the others.
   */
  readonly resourceSession: () => Effect.Effect<SessionId>;
  /** Who calls Mend's MCP server, with the session's agent process a request `named`, if any. */
  readonly mcpCaller: (
    named: SessionProcessId | null,
  ) => Effect.Effect<ChannelCaller, McpCallerUnavailableError>;
  /**
   * `mend mcp`'s harvest (docs/adr/0024): the MCP sign-ins the `named` agent process's Claude
   * wrote, kept for the person whose servers that process carries (`keepHarvestedSignIns`).
   */
  readonly keepMcpSignIns: (
    named: SessionProcessId | null,
    harvest: HarvestedSignIns,
  ) => Effect.Effect<KeepSignInsAnswer>;
  /**
   * `mend repo` (docs/adr/0011-repositories-in-a-session.md): the repositories this session
   * holds beside its own worktree, the projects it may add, and adding one. `addRepository`
   * answers the row in state `adding`; the files arrive in the engine's lifetime and the row
   * reads `ready` or `failed` with the reason, which `listRepositories` shows.
   */
  readonly listRepositories: () => Effect.Effect<
    ReadonlyArray<SessionRepository>,
    HelperRequestRefused
  >;
  readonly addableProjects: () => Effect.Effect<
    ReadonlyArray<AddableProject>,
    HelperRequestRefused
  >;
  readonly addRepository: (input: {
    readonly project: string;
    readonly name: string | null;
    readonly worktree: string | null;
  }) => Effect.Effect<SessionRepository, HelperRequestRefused>;
  /**
   * Resolve a workspace git transport request (docs/GIT-ACCESS.md): the
   * engine turns session → project → auth mode into the ssh argv the host
   * spawns, and records the op. Refusal (not a git command, unknown session)
   * reaches the shim as a readable message.
   */
  readonly gitTransport: (
    request: GitTransportRequest,
  ) => Effect.Effect<GitTransportPlan, HelperRequestRefused>;
  /** Close the recorded op: exit code, plus push ref updates when sniffed. */
  readonly gitTransportDone: (
    opId: string,
    exitCode: number | null,
    refUpdates: ReadonlyArray<string> | null,
  ) => Effect.Effect<void>;
  /**
   * The capture routes (ADR-0002): sealantd's registrar port, scoped to this session's
   * worktree, as the session's current launch. In-process callers only: the network channel
   * never serves it (an executor reaches the routes of its own launch, `captureAs`) and the
   * Unix socket serves no capture routes (the executor reaches them over the network channel,
   * never a socket). Absent when the deployment keeps the co-located store.
   */
  readonly capture?: SessionCaptureApi | undefined;
  /**
   * The same routes for one physical executor of the session — the launch its channel token was
   * issued for (cross-repo decision 5): `plan.get` names it as the executor, and a `final_seal`
   * registers only when it names it. What the network channel serves an authenticated executor,
   * and the only thing (review 2026-09-28 (4) #10).
   */
  readonly captureAs?: ((launchId: string) => SessionCaptureApi) | undefined;
  /**
   * Redeem a pickup ticket (`pickup-tickets.ts`): the secret an exec in this session's workspace
   * was handed a ticket for, instead of the secret itself in its argv. Over the Unix socket, whose
   * mount names the session and no launch. Answers the files, or fails with why not; the ticket is
   * spent either way.
   */
  readonly pickup?:
    | ((ticket: string) => Effect.Effect<PickupAnswer, HelperRequestRefused>)
    | undefined;
  /**
   * The same, for what the network channel's token names: its launch, and its person when it is a
   * per-person token (docs/adr/0016). What an executor is served. A grant that limits a token's
   * routes (a person executor's own token reaches only its capture routes) keeps this one: the
   * ticket carries its own binding, and a person's token redeems only that person's tickets.
   */
  readonly pickupAs?:
    | ((
        grant: PickupGrant,
      ) => (ticket: string) => Effect.Effect<PickupAnswer, HelperRequestRefused>)
    | undefined;
  /**
   * `mend screen-secret` (ADR 0020): the passwords of this session's screen, once per start and
   * only to the person it runs as; null otherwise. Absent where a grant reaches no screen.
   */
  readonly screenSecret?: (() => Effect.Effect<ScreenPasswords | null>) | undefined;
  /**
   * What the network channel serves a token of `launchId` (docs/adr/0016, decision 4): the
   * launch's own token (`accountId` null) or one person's. The engine answers from the launch's
   * recorded layout: the routes as they are, a narrower set, or a refusal with its status. A
   * session served without it takes the launch's own token as before and no person's.
   */
  readonly channelFor?:
    | ((scope: {
        readonly launchId: string;
        readonly accountId: string | null;
        /** A one-off write's token: its own files' pickups only (mend#615 review 4). */
        readonly writeOnly?: boolean;
      }) => Effect.Effect<ChannelGrant>)
    | undefined;
}

/**
 * `no-live-agent`: this session has no live terminal agent of the report's harness, or it ended
 * while the report was read. `other-process`: the report names another process of that harness.
 * `unidentified`: the report carries no harness session id. `too-many`: the report would change
 * the wait, and the session's agent already changed it more times this minute than a working
 * agent does; or it would change nothing, and the session already sent more such reports this
 * minute than a working agent does. `history-blocked`: a rollback holds the session's worktree,
 * so nothing was admitted.
 */
export type AgentHookOutcome =
  | "applied"
  | "unchanged"
  | "ignored"
  | "no-live-agent"
  | "other-process"
  | "unidentified"
  | "history-blocked"
  | { readonly _tag: "too-many"; readonly retryAfterSeconds: number };

/** What a redeemed pickup answers: each file's path and its bytes in base64. */
export interface PickupAnswer {
  readonly files: ReadonlyArray<{ readonly path: string; readonly base64: string }>;
}

/** The channel's answer to a token (`SessionSocketApi.channelFor`). */
export type ChannelGrant =
  | { readonly ok: true; readonly api: SessionSocketApi }
  | { readonly ok: false; readonly status: number; readonly message: string };

export class SessionSocketHost extends Context.Service<
  SessionSocketHost,
  {
    /** Bind (or re-bind) the session's socket + helper; resolves with the host dir to mount. */
    readonly start: (sessionId: SessionId, api: SessionSocketApi) => Effect.Effect<string>;
    /** Close the socket and remove the session's run dir. Idempotent. */
    readonly stop: (sessionId: SessionId) => Effect.Effect<void>;
  }
>()("@mend/sessions/SessionSocketHost") {
  static readonly layer: Layer.Layer<
    SessionSocketHost,
    Config.ConfigError,
    StoreConfig | DeploymentConfig | SessionChannelRegistry
  > = Layer.effect(
    SessionSocketHost,
    Effect.gen(function* () {
      const storeConfig = yield* StoreConfig;
      const deployment = yield* DeploymentConfig;
      const registry = yield* SessionChannelRegistry;
      const runtime = yield* makeChannelRuntime;
      const runRoot = yield* sessionRunRoot(storeConfig.root);
      const active = new Map<SessionId, ActiveSocket>();

      const closeSocket = (sessionId: SessionId): Promise<void> => {
        const entry = active.get(sessionId);
        if (entry !== undefined) {
          active.delete(sessionId);
          entry.server.close();
        }
        registry.unregister(sessionId);
        return fsp.rm(path.join(runRoot, sessionId), { recursive: true, force: true });
      };

      // Shutdown: close every socket or the process cannot exit gracefully.
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const sessionId of Array.from(active.keys())) {
            const entry = active.get(sessionId);
            active.delete(sessionId);
            entry?.server.close();
          }
        }),
      );

      const start = Effect.fnUntraced(function* (sessionId: SessionId, api: SessionSocketApi) {
        // Idempotent re-bind, IN PLACE: a live workspace bind-mounts this
        // directory, and a bind mount follows the inode — rm -rf + mkdir here
        // would leave every running container staring at a dangling, empty
        // /run/mend after a Mend restart (observed live: the helper and the git
        // shim vanished from the workspace). Close the old server, unlink only
        // the socket file, rewrite the scripts; the directory survives.
        const entry = active.get(sessionId);
        if (entry !== undefined) {
          active.delete(sessionId);
          entry.server.close();
        }
        const dir = path.join(runRoot, sessionId);
        const socketPath = path.join(dir, "mend.sock");
        // The network channel (when configured) serves this session from now on, whichever
        // listener the workspace ends up using.
        registry.register(sessionId, api);
        yield* Effect.promise(async () => {
          await stageScripts(dir);
          await fsp.rm(socketPath, { force: true });
          if (deployment.mode === "kubernetes") {
            // No socket on a shared RWX claim: the helper finds none and uses the endpoint.
            return;
          }
          if (deployment.sessionStore === "captured") {
            // Capture mode mounts nothing into the executor (ADR-0002), so a socket here would
            // reach no workspace; and a token-less socket is what a person executor must never
            // have (docs/adr/0016, decision 4). The executor speaks over the network channel with
            // a token, always.
            return;
          }
          // No capture routes on the socket: nothing authenticates a launch there, and the
          // executor reaches them over the network channel with its launch's token (review
          // 2026-09-28 (4) #10).
          const local: SessionSocketApi = { ...api, capture: undefined, captureAs: undefined };
          const server = http.createServer((request, response) => {
            void handleSessionRequest(local, request, response, registry, runtime);
          });
          // Node hands "connect" a net.Socket unless the server was given another socket type.
          server.on(
            "connect",
            (request: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
              void handleGitConnect(local, request, socket, head, runtime);
            },
          );
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(socketPath, () => {
              server.removeListener("error", reject);
              resolve();
            });
          });
          // The workspace user must reach the socket through the bind mount.
          await fsp.chmod(socketPath, 0o766);
          active.set(sessionId, { server });
        });
        return dir;
      });

      const stop = Effect.fnUntraced(function* (sessionId: SessionId) {
        yield* Effect.promise(() => closeSocket(sessionId));
        const mcp = registry.mcp();
        if (mcp !== undefined) yield* mcp.endSession(sessionId);
      });

      return { start, stop };
    }),
  );
}

/**
 * Where per-session run dirs live: `MEND_RUN_DIR`, else `<store root>/_run/sessions`. Derived
 * from the configured store root — not from the home directory — so `MEND_STORE_ROOT`
 * (and the Kubernetes claim mount) moves the run dirs with the store.
 */
export const sessionRunRoot = (storeRoot: string): Effect.Effect<string, Config.ConfigError> =>
  Effect.gen(function* () {
    return yield* Config.String("MEND_RUN_DIR").pipe(
      Config.withDefault(path.join(storeRoot, "_run", "sessions")),
    );
  });

/** In-container path of the mount — the helper hardcodes it. */
export const SESSION_SOCKET_MOUNT_PATH = "/run/mend";

/** The workspace helper, by the path the mount gives it: a `mend` earlier on PATH never answers. */
export const MEND_HELPER_PATH = `${SESSION_SOCKET_MOUNT_PATH}/bin/mend`;

/** Pi loads this session-only bridge without changing its profile's MCP configuration. */
export const MEND_PI_MCP_EXTENSION_PATH = `${SESSION_SOCKET_MOUNT_PATH}/bin/mend-pi-mcp.mjs`;

const PI_MCP_EXTENSION = piMcpExtensionSource(
  MEND_HELPER_PATH,
  MEND_MCP_HARNESS_TIMEOUT_SECONDS * 1000,
);

/** The browser wrapper beside it (ADR 0020), whose directory leads a screen session's PATH. */
export const CHROMIUM_WRAPPER_PATH = `${SESSION_SOCKET_MOUNT_PATH}/bin/chromium`;

/**
 * The helper staged beside the socket. Dependency-free node, talking HTTP
 * over the unix socket (or the network endpoint); the wire is the private
 * pact between this script and the routes, versioned together because they
 * ship together.
 */
// Staged in the workspace: its request deadlines and polls use that process's native clock.
const HELPER_SCRIPT = `#!/usr/bin/env node
// mend — the in-workspace helper. Talks to YOUR session over /run/mend/mend.sock,
// or over the authenticated session endpoint when this workspace has no socket.
${SCRIPT_TRANSPORT_PRELUDE}
// timeoutMs: give up on a request the server accepted and never finished answering. Unset for
// the verbs whose answer legitimately takes long (a landing pushes and opens a pull request).
const request = (method, route, body, timeoutMs) =>
  new Promise((resolve, reject) => {
    const options = transportOptions(method, route, { "content-type": "application/json" });
    if (options === null) { reject(new Error(transportUnavailable())); return; }
    // One wall-clock timer for the whole request, connect and response alike: a socket idle
    // timeout would restart on every byte and never fire on a connect that hangs.
    let timedOut = false;
    let timer = null;
    const settle = (finish) => (value) => { if (timer !== null) clearTimeout(timer); finish(value); };
    const done = settle(resolve);
    const failWith = settle(reject);
    const req = transportClient().request(options, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => {
        if (res.statusCode >= 400) {
          let message = text;
          try { message = JSON.parse(text).message ?? text; } catch {}
          failWith(new Error(message));
          return;
        }
        done(text === "" ? null : JSON.parse(text));
      });
      res.on("error", () => failWith(new Error(transportDownMessage())));
    });
    req.on("error", () =>
      failWith(new Error(timedOut ? "the Mend server did not answer within " + Math.round(timeoutMs / 1000) + " s" : transportDownMessage())),
    );
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => { timedOut = true; req.destroy(new Error("timeout")); }, timeoutMs);
    }
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });

const fail = (message) => {
  process.stderr.write("mend: " + message + "\\n");
  process.exit(1);
};

const flattenService = (view) => {
  const service = view.service;
  const attempt = service.currentAttemptId === null
    ? null
    : (view.attempts.find((candidate) => candidate.id === service.currentAttemptId) ?? null);
  const observation = view.currentForward !== null &&
    view.latestObservation?.forwardId === view.currentForward.id
      ? view.latestObservation
      : null;
  return {
    id: service.id,
    label: service.name,
    workspacePort: service.workspacePort,
    protocol: service.transport,
    status: observation?.state ?? view.currentForward?.state ?? attempt?.status ?? "stopped",
  };
};

// --http / --https: the Service is something to open in a browser. UDP has no browser scheme.
const browserSchemeOf = (flags, protocol) => {
  const http = flags.includes("--http");
  const https = flags.includes("--https");
  if (http && https) fail("pass one of --http or --https");
  if ((http || https) && protocol === "udp") fail("--http and --https are TCP only; drop --udp");
  return https ? "https" : http ? "http" : null;
};

const printService = (s) =>
  console.log(
    (s.label ?? s.id.slice(0, 8)).padEnd(12) +
      "  :" + (s.workspacePort ?? "?") + (s.protocol === "udp" ? "/udp" : "") +
      "  " + s.status +
      "  " + s.id.slice(0, 8),
  );

// A hook command must never steer the agent: Claude reads a UserPromptSubmit hook's stdout as
// context, and a Stop hook's failing exit as a reason to go on. So: no output, exit 0 on every
// path, and five seconds at most.
const hook = (harness) => {
  const done = () => process.exit(0);
  setTimeout(done, 5000);
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("error", done);
  process.stdin.on("data", (chunk) => {
    input += chunk;
    if (input.length > 64 * 1024) done();
  });
  process.stdin.on("end", () => {
    let payload = null;
    try { payload = JSON.parse(input); } catch {}
    const field = (name) => {
      const value = payload === null || typeof payload !== "object" ? undefined : payload[name];
      return typeof value === "string" && value !== "" ? value.slice(0, 64) : null;
    };
    const event = field("hook_event_name");
    const options = transportOptions("POST", "/session/agent-hook", { "content-type": "application/json" });
    if (event === null || options === null) done();
    const req = transportClient().request(options, (res) => {
      res.on("end", done);
      res.on("error", done);
      res.resume();
    });
    req.on("error", done);
    req.end(JSON.stringify({ harness, event, notificationType: field("notification_type"), tool: field("tool_name"), providerSessionId: field("session_id") }));
  });
};

${SIGN_IN_WATCH_SOURCE}

// Sign-ins that last (docs/adr/0024): only where Mend delivered this person's servers to Claude,
// which it says by the file it wrote, never by an argument. Never says an entry.
const watchSignIns = (processHeaders) => {
  const os = require("node:os");
  const path = require("node:path");
  // Root runs a home that shares one set of logins, whose sign-ins Mend never keeps.
  if (typeof process.getuid !== "function" || process.getuid() === 0) return null;
  let delivered;
  try {
    delivered = path.join(os.userInfo().homedir, ".mend", "mcp", "claude.json");
  } catch {
    return null;
  }
  const readAtOf = () => {
    try {
      const plan = JSON.parse(fs.readFileSync(path.join(path.dirname(delivered), "claude-sign-ins.json"), "utf8"));
      return typeof plan.readAt === "number" ? plan.readAt : undefined;
    } catch {
      return undefined;
    }
  };
  if (!fs.existsSync(delivered)) return null;
  const credentials = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), ".credentials.json");
  const post = (entries) =>
    new Promise((resolve) => {
      const options = transportOptions("POST", ${JSON.stringify(MEND_MCP_SIGN_INS_PATH)}, Object.assign({ "content-type": "application/json" }, processHeaders));
      if (options === null) { resolve("again"); return; }
      const req = transportClient().request(options, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode >= 500 ? "again" : "done"));
        res.on("error", () => resolve("again"));
      });
      req.setTimeout(10000, () => req.destroy());
      req.on("error", () => resolve("again"));
      req.end(JSON.stringify({ entries, readAt: readAtOf() }));
    });
  const watch = signInWatch({
    credentials,
    delivered,
    stat: (file) => {
      try {
        const stat = fs.statSync(file);
        return { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
      } catch {
        return null;
      }
    },
    read: (file) => {
      try { return fs.readFileSync(file, "utf8"); } catch { return null; }
    },
    post,
  });
  const timer = setInterval(() => watch.check(), 2000);
  timer.unref();
  watch.check();
  return {
    last: () => {
      clearInterval(timer);
      return Promise.race([watch.check(), new Promise((resolve) => setTimeout(resolve, 3000))]);
    },
  };
};

// MCP's stdio transport allows nothing but MCP messages on stdout.
const mcp = () => {
  const ROUTE = ${JSON.stringify(MEND_MCP_PATH)};
  const CALL_KEY = ${JSON.stringify(MEND_MCP_CALL_KEY_HEADER)};
  const AGENT_PROCESS = process.env[${JSON.stringify(MEND_AGENT_PROCESS_ENV)}] || "";
  const PROCESS_HEADERS = AGENT_PROCESS === "" ? {} : { ${JSON.stringify(MEND_MCP_AGENT_PROCESS_HEADER)}: AGENT_PROCESS };
  const signIns = watchSignIns(PROCESS_HEADERS);
  const ASK_FOR_MS = ${MCP_BRIDGE_ASK_FOR_MS};
  const STILL_WAITING = ${JSON.stringify(MEND_MCP_STILL_WAITING)};
  let initialize = null;
  let initialized = Promise.resolve();
  let mcpSession = null;
  let protocolVersion = null;
  let renewing = null;
  let pending = 0;
  let ended = false;
  const calls = new Map();
  const say = (line) => process.stderr.write("mend mcp: " + line + "\\n");
  const emit = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
  const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const isRequest = (message) => isObject(message) && typeof message.method === "string" && "id" in message;
  const failure = (message, retry) => Object.assign(new Error(message), { retry });

  const callOf = () => {
    const stops = new Set();
    return {
      deadline: Date.now() + ASK_FOR_MS,
      cancelled: false,
      stops,
      cancel() {
        this.cancelled = true;
        for (const stop of [...stops]) stop();
      },
    };
  };
  const pause = (ms, call) =>
    new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        call.stops.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      call.stops.add(done);
    });

  const dataOf = (event) =>
    event
      .split(/\\r?\\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\\n");
  const answers = (request, value) =>
    isObject(value) && value.id === request.id && ("result" in value || "error" in value);
  const parsedAnswer = (request, data) => {
    try {
      return answers(request, JSON.parse(data));
    } catch {
      return false;
    }
  };
  const messagesOf = (answer) => {
    if (answer.text.trim() === "") return [];
    if (String(answer.headers["content-type"] || "").startsWith("text/event-stream")) {
      return answer.text
        .split(/\\r?\\n\\r?\\n/)
        .map(dataOf)
        .filter((data) => data !== "")
        .map((data) => JSON.parse(data));
    }
    return [JSON.parse(answer.text)];
  };
  const parsedMessages = (answer) => {
    try {
      return messagesOf(answer);
    } catch {
      return null;
    }
  };

  const post = (message, extra, fresh, call) =>
    new Promise((resolve, reject) => {
      const metaVersion =
        isObject(message) &&
        isObject(message.params) &&
        isObject(message.params._meta) &&
        typeof message.params._meta["io.modelcontextprotocol/protocolVersion"] === "string"
          ? message.params._meta["io.modelcontextprotocol/protocolVersion"]
          : null;
      const versionHeader = metaVersion ?? (fresh ? null : protocolVersion);
      const headers = Object.assign(
        { "content-type": "application/json", accept: "application/json, text/event-stream" },
        PROCESS_HEADERS,
        fresh || mcpSession === null ? {} : { "mcp-session-id": mcpSession },
        versionHeader === null ? {} : { "mcp-protocol-version": versionHeader },
        extra,
      );
      const options = transportOptions("POST", ROUTE, headers);
      if (options === null) { reject(failure(transportUnavailable(), false)); return; }
      const awaited = isRequest(message);
      let settled = false;
      const finish = (settle) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        call.stops.delete(stop);
        settle();
      };
      const req = transportClient().request(options, (res) => {
        const eventStream = String(res.headers["content-type"] || "").startsWith("text/event-stream");
        let text = "";
        let unread = "";
        const answered = (body) => finish(() => resolve({ status: res.statusCode, headers: res.headers, text: body }));
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (settled) return;
          text += chunk;
          if (!eventStream || !awaited) return;
          // An event stream may stay open after the answer, so the answer ends the exchange.
          unread += chunk;
          const events = unread.split(/\\r?\\n\\r?\\n/);
          unread = events.pop();
          if (events.some((event) => parsedAnswer(message, dataOf(event)))) {
            answered(text.slice(0, text.length - unread.length));
            res.destroy();
          }
        });
        res.on("error", () => finish(() => reject(failure(transportDownMessage(), true))));
        res.on("end", () => answered(text));
        res.on("close", () => finish(() => reject(failure(transportDownMessage(), true))));
      });
      const stop = () => finish(() => { req.destroy(); reject(failure("cancelled", false)); });
      call.stops.add(stop);
      const timer = setTimeout(() => finish(() => {
        req.destroy();
        reject(failure("Mend did not answer within " + Math.round(ASK_FOR_MS / 1000) + " s", false));
      }), Math.max(0, call.deadline - Date.now()));
      req.on("error", () => finish(() => reject(failure(transportDownMessage(), true))));
      req.end(JSON.stringify(message));
    });

  const send = async (message, extra, fresh, call) => {
    for (let attempt = 1; ; attempt++) {
      if (call.cancelled) throw failure("cancelled", false);
      let answer = null;
      let reason;
      try {
        answer = await post(message, extra, fresh, call);
        const complete = answer.status < 200 || answer.status >= 300 || !isRequest(message) ||
          (parsedMessages(answer) ?? []).some((each) => answers(message, each));
        if (answer.status !== 503 && complete) return answer;
        reason = answer.status === 503 ? refusalOf(answer) : "Mend's answer held no reply to this request";
      } catch (error) {
        if (!error.retry) throw error;
        reason = error.message;
      }
      const wait = Math.min(250 * 2 ** (attempt - 1), 2000);
      if (Date.now() + wait >= call.deadline) {
        if (answer !== null && answer.status === 503) return answer;
        throw failure(reason, false);
      }
      await pause(wait, call);
    }
  };

  const waitsOn = (message, answer) =>
    isRequest(message) &&
    (parsedMessages(answer) ?? []).some(
      (each) =>
        answers(message, each) &&
        isObject(each.result) &&
        isObject(each.result._meta) &&
        each.result._meta[STILL_WAITING] === true,
    );

  const adopt = (answer) => {
    const session = answer.headers["mcp-session-id"];
    if (typeof session === "string" && session !== "") mcpSession = session;
    for (const message of parsedMessages(answer) ?? []) {
      if (isObject(message) && isObject(message.result) && typeof message.result.protocolVersion === "string") {
        protocolVersion = message.result.protocolVersion;
      }
    }
  };

  const renew = (stale) => {
    if (mcpSession !== stale) return renewing ?? Promise.resolve();
    renewing ??= (async () => {
      const answer = await send(initialize, {}, true, callOf());
      if (answer.status !== 200 || typeof answer.headers["mcp-session-id"] !== "string") {
        throw new Error("Mend did not start this MCP session again (HTTP " + answer.status + ")");
      }
      adopt(answer);
      await send({ jsonrpc: "2.0", method: "notifications/initialized" }, {}, false, callOf());
      say("Mend had forgotten this MCP session; started it again");
    })().finally(() => { renewing = null; });
    return renewing;
  };

  const refusalOf = (answer) => {
    try {
      const body = JSON.parse(answer.text);
      if (isObject(body) && typeof body.message === "string") return body.message;
    } catch {}
    return "Mend answered HTTP " + answer.status;
  };

  const relay = async (message) => {
    const request = isRequest(message);
    const call = callOf();
    const key = request ? JSON.stringify(message.id) : null;
    if (key !== null) calls.set(key, call);
    if (isObject(message) && message.method === "notifications/cancelled" && isObject(message.params)) {
      calls.get(JSON.stringify(message.params.requestId))?.cancel();
    }
    const failed = (reason) => {
      if (request) emit({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: reason } });
      else say(reason);
    };
    const opening = isObject(message) && message.method === "initialize";
    const extra = isObject(message) && message.method === "tools/call" ? { [CALL_KEY]: require("node:crypto").randomUUID() } : {};
    try {
      let answer;
      if (opening) {
        initialize = message;
        const answered = send(message, {}, true, call).then((res) => {
          if (res.status === 200) adopt(res);
          return res;
        });
        initialized = answered.then(() => {}, () => {});
        answer = await answered;
      } else {
        await initialized;
        // A call that waits for a person comes back unanswered now and then: ask again, for as
        // long as the harness waits. Each ask is a new one with the time any call gets.
        do {
          call.deadline = Date.now() + ASK_FOR_MS;
          const used = mcpSession;
          answer = await send(message, extra, false, call);
          if (answer.status === 404 && answer.text.trim() === "" && initialize !== null && used !== null) {
            await renew(used);
            answer = await send(message, extra, false, call);
          }
        } while (!call.cancelled && waitsOn(message, answer));
      }
      // MCP cancellation: a cancelled request gets no response.
      if (call.cancelled) return;
      const parsed = parsedMessages(answer);
      if (parsed !== null && parsed.length > 0 && parsed.every((m) => isObject(m) && m.jsonrpc === "2.0")) {
        for (const m of parsed) emit(m);
        return;
      }
      if (answer.status >= 200 && answer.status < 300) return;
      failed(refusalOf(answer));
    } catch (error) {
      if (!call.cancelled) failed(error.message);
    } finally {
      if (key !== null && calls.get(key) === call) calls.delete(key);
    }
  };

  // Claude's last refresh may land as it exits: one more look before this process goes.
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    (signIns === null ? Promise.resolve() : signIns.last()).then(closeSession);
  };
  const closeSession = () => {
    if (mcpSession === null) process.exit(0);
    const options = transportOptions("DELETE", ROUTE, Object.assign({ "mcp-session-id": mcpSession }, PROCESS_HEADERS));
    if (options === null) process.exit(0);
    const req = transportClient().request(options, (res) => { res.resume(); res.on("end", () => process.exit(0)); });
    req.setTimeout(2000, () => req.destroy());
    req.on("error", () => process.exit(0));
    req.end();
  };

  const accept = (line) => {
    let message;
    try { message = JSON.parse(line); } catch {
      emit({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    pending++;
    relay(message).finally(() => {
      pending--;
      if (ended && pending === 0) close();
    });
  };

  let buffered = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffered += chunk;
    for (let newline = buffered.indexOf("\\n"); newline !== -1; newline = buffered.indexOf("\\n")) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      if (line !== "") accept(line);
    }
  });
  process.stdin.on("end", () => {
    ended = true;
    if (buffered.trim() !== "") accept(buffered.trim());
    if (pending === 0) close();
  });
};

${DOPPLER_HELPER_SCRIPT}

const main = async () => {
  const [group, verb, ...rest] = process.argv.slice(2);
  if (group === "doppler") {
    try { await dopplerCommand(verb, rest); }
    catch (error) { fail(error.message); }
    return;
  }
  if (group === "mcp") {
    mcp();
    return;
  }
  if (group === "hook") {
    hook(verb);
    return;
  }
  if (group === "screen-secret") {
    try {
      const answer = await request("POST", "/session/screen-secret", undefined, 30 * 1000);
      process.stdout.write(answer.full + "\\n" + answer.viewOnly + "\\n");
    } catch (error) {
      fail(error.message);
    }
    return;
  }
  if (group === "land") {
    // Mend lands the change as its owner: the push, the pull request, or why not.
    let outcome;
    try {
      outcome = await request("POST", "/session/land");
    } catch (error) {
      fail(error.message);
    }
    const lines = Array.isArray(outcome?.lines) ? outcome.lines : [];
    if (outcome?.landed !== true) fail(lines.join("\\n") || "not landed");
    for (const line of lines) console.log(line);
    return;
  }
  if (group === "stop") {
    try {
      await request("POST", "/session/stop");
    } catch (error) {
      fail(error.message);
    }
    console.log("stopping — the record and review remain");
    return;
  }
  if (group === "repo") {
    // Repositories in a session: another project of the store at /workspace/repos/<name>, a
    // worktree of that project on this session's own branch, saved with the session.
    const printRepository = (r) =>
      console.log(
        r.name.padEnd(14) + "  " + r.path.padEnd(28) + "  " + r.branch.padEnd(24) + "  " + r.state +
          (r.error ? " · " + r.error : "") +
          (r.state === "ready" ? (r.capture === "nested" ? " · saved with the main repository" : " · saved under its own captures") : ""),
      );
    try {
      switch (verb) {
        case "list":
        case undefined: {
          const repositories = await request("GET", "/repositories");
          if (repositories.length === 0) {
            console.log("no repositories beside /workspace/repo · mend repo add <project> adds one");
          }
          for (const r of repositories) printRepository(r);
          return;
        }
        case "projects": {
          const projects = await request("GET", "/repositories/projects");
          if (projects.length === 0) console.log("no other project of the store can be added here");
          for (const p of projects) {
            // The server strips any credential from the origin before it answers (workspaceRemoteUrl).
            console.log(p.name.padEnd(24) + "  " + p.defaultBranch.padEnd(16) + "  " + (p.originUrl ?? "no origin"));
          }
          return;
        }
        case "add": {
          const project = rest.find((a) => !a.startsWith("--") && rest[rest.indexOf(a) - 1] !== "--as" && rest[rest.indexOf(a) - 1] !== "--worktree");
          const asFlag = rest.indexOf("--as");
          const name = asFlag === -1 ? null : (rest[asFlag + 1] ?? null);
          const worktreeFlag = rest.indexOf("--worktree");
          const worktree = worktreeFlag === -1 ? null : (rest[worktreeFlag + 1] ?? null);
          if (project === undefined) fail("usage: mend repo add <project> [--as <name>] [--worktree <name>]");
          // The whole add is bounded: the request that makes the worktree row, then the polls
          // while the clone runs. Each request has a deadline of its own, so a server that
          // accepted a connection and never answered cannot hold this forever.
          const startedAt = Date.now();
          const deadline = 30 * 60 * 1000;
          let row = await request("POST", "/repositories", { project, name, worktree }, 5 * 60 * 1000);
          console.log("adding " + row.name + " · " + row.path + " · branch " + row.branch + " · cloning");
          while (row.state === "adding") {
            if (Date.now() - startedAt > deadline) {
              console.log("still adding · mend repo list shows it when done");
              return;
            }
            await new Promise((resolve) => setTimeout(resolve, 2000));
            const remaining = deadline - (Date.now() - startedAt);
            const rows = await request("GET", "/repositories", undefined, Math.max(1000, Math.min(30 * 1000, remaining)));
            row = rows.find((r) => r.id === row.id) ?? row;
          }
          if (row.state !== "ready") fail(row.name + " · " + row.state + (row.error ? " · " + row.error : ""));
          printRepository(row);
          return;
        }
        default:
          fail('unknown repo command "' + verb + '" · try: add, list, projects');
      }
    } catch (error) {
      fail(error.message);
    }
    return;
  }
  if (group === "resource") {
    // The server decides, as this session's owner. Every line came from a definition any member
    // could add, so its control characters print as text.
    const printable = (text) =>
      String(text).replace(/[\\u0000-\\u001f\\u007f-\\u009f]/g, (c) => "\\\\x" + c.charCodeAt(0).toString(16).padStart(2, "0"));
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    if (verb === "load") {
      try {
        const flag = (name) => { const at = rest.indexOf(name); return at < 0 ? null : rest[at + 1] ?? null; };
        const from = flag("--from");
        const pull = flag("--pull");
        const target = flag("--target");
        const name = rest[0];
        if (!name || (from === null) === (pull === null)) fail("mend resource load NAME --from FILE|postgres-url or --pull postgres-url");
        if (target !== null && target !== "shared" && target !== "own") fail("--target is shared or own");
        let local = null;
        let label = "dump";
        let total = null;
        if (from !== null && /^postgres(?:ql)?:/i.test(from)) {
          const url = new URL(from);
          if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.hash) fail("use a postgres:// URL naming a host and database");
          for (const key of url.searchParams.keys()) if (key !== "sslmode") fail("only sslmode is accepted in a load URL's query");
          const password = decodeURIComponent(url.password);
          if (/[\\r\\n\\0]/.test(password)) fail("the password cannot contain a line break or NUL");
          url.password = "";
          const connection = url.toString();
          if (password !== "" && [password, encodeURIComponent(password)].some((secret) => connection.includes(secret))) fail("the source address must not repeat its password outside the password field");
          label = url.host + url.pathname;
          local = { connection, password };
        } else if (from !== null) {
          const info = fs.statSync(from);
          if (!info.isFile()) fail("the dump must be a regular file");
          label = require("node:path").basename(from);
          total = info.size;
        }
        const zoneQuery = "?timeZone=" + encodeURIComponent(zone);
        let row = await request("POST", "/resources/loads" + zoneQuery, { name, target, source: pull !== null ? { kind: "pull", url: pull } : { kind: "upload", label, bytesTotal: total } });
        console.log(printable(row.statusLine));
        const route = "/resources/loads/" + encodeURIComponent(row.id);
        if (pull === null) {
          const child = local === null ? null : require("node:child_process").spawn("pg_dump", ["--format=custom", "--no-owner", "--no-acl", "--dbname=" + local.connection], { env: { ...process.env, PGPASSWORD: local.password }, stdio: ["ignore", "pipe", "ignore"] });
          const done = child === null ? null : new Promise((resolve, reject) => { child.once("error", () => reject(new Error("pg_dump not found here; install postgresql-client or use --pull"))); child.once("close", (code) => code === 0 ? resolve() : reject(new Error("pg_dump failed here"))); });
          if (done !== null) void done.catch(() => {});
          const source = child === null ? fs.createReadStream(from) : child.stdout;
          const count = async function* () {
            let bytes = 0;
            let last = 0;
            for await (const chunk of source) {
              bytes += chunk.length;
              if (Date.now() - last >= 1000) { last = Date.now(); console.log("@" + printable(name) + " · loading " + printable(label) + " · receiving " + bytes + " B" + (total === null ? "" : " of " + total + " B")); }
              yield chunk;
            }
            if (done !== null) await done;
          };
          try {
            await new Promise((resolve, reject) => {
              const req = transportClient().request(transportOptions("PUT", route + "/body" + zoneQuery, { "content-type": "application/octet-stream" }), (res) => {
                res.resume();
                res.once("end", () => res.statusCode === 200 ? resolve() : reject(new Error("the dump upload was refused")));
                res.once("error", () => reject(new Error("the dump upload ended")));
              });
              req.once("error", () => reject(new Error("the dump upload ended")));
              require("node:stream/promises").pipeline(require("node:stream").Readable.from(count()), req).catch(reject);
            });
          } finally { if (child !== null) child.kill(); }
        }
        while (row.phase !== "done" && row.phase !== "failed") {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          row = await request("GET", route + zoneQuery);
          console.log(printable(row.statusLine));
        }
        if (row.phase === "failed") process.exitCode = 1;
      } catch { fail("the load could not finish; check the file, pg_dump or use --pull; the resource's load status has the observed phase"); }
      return;
    }
    let answer;
    try {
      answer = await request("POST", "/resources?timeZone=" + encodeURIComponent(zone), { argv: [verb ?? "list", ...rest] }, 5 * 60 * 1000);
    } catch (error) {
      fail(printable(error.message));
    }
    for (const line of answer.lines) console.log(printable(line));
    return;
  }
  if (group !== "service") {
    fail("this workspace helper speaks: mend service <run|add|list|stop|restart|NAME> · mend repo <add|list|projects> · mend resource list · start <name> --project|--worktree [--restart] · stop <name> · use <name> project|worktree|off · remove <name> --project|--worktree · reset · load · env · mend land · mend stop · mend hook <claude|codex> · mend mcp");
  }
  try {
    switch (verb) {
      case "list":
      case undefined: {
        const services = (await request("GET", "/services")).map(flattenService);
        if (services.length === 0) console.log("no live services");
        for (const s of services) printService(s);
        return;
      }
      case "run": {
        const dashdash = rest.indexOf("--");
        if (dashdash === -1) {
          // Recipe form: mend service run <name>
          const name = rest.find((a) => !a.startsWith("--"));
          if (name === undefined) {
            fail("usage: mend service run --port <p> [--name <n>] -- <command...> | mend service run <name>");
          }
          const service = await request("POST", "/services/recipe", { name });
          const shown = flattenService(service);
          console.log("Service " + shown.label + " · " + shown.status + " · reachable from the user's machine");
          return;
        }
        const argv = rest.slice(dashdash + 1);
        const head = rest.slice(0, dashdash);
        const portFlag = head.indexOf("--port");
        const port = portFlag === -1 ? NaN : Number(head[portFlag + 1]);
        const nameFlag = head.indexOf("--name");
        const name = nameFlag === -1 ? null : (head[nameFlag + 1] ?? null);
        const protocol = head.includes("--udp") ? "udp" : "tcp";
        const browserScheme = browserSchemeOf(head, protocol);
        if (!Number.isInteger(port) || argv.length === 0) {
          fail("usage: mend service run --port <p> [--name <n>] [--http|--https|--udp] -- <command...>");
        }
        const service = await request("POST", "/services/run", {
          argv, port, name, protocol, browserScheme,
        });
        const shown = flattenService(service);
        console.log("Service " + shown.label + " · " + shown.status + " · reachable from the user's machine");
        return;
      }
      case "add": {
        const port = Number(rest.find((a) => /^\\d+$/.test(a)));
        const nameFlag = rest.indexOf("--name");
        const name = nameFlag === -1 ? null : (rest[nameFlag + 1] ?? null);
        const protocol = rest.includes("--udp") ? "udp" : "tcp";
        const browserScheme = browserSchemeOf(rest, protocol);
        if (!Number.isInteger(port)) {
          fail("usage: mend service add <port> [--name <n>] [--http|--https|--udp]");
        }
        const service = await request("POST", "/services/add", {
          port, name, protocol, browserScheme,
        });
        const shown = flattenService(service);
        console.log("Service " + shown.label + " · " + shown.status);
        return;
      }
      case "stop":
      case "restart": {
        const needle = rest[0];
        if (needle === undefined) fail("usage: mend service " + verb + " <name-or-id>");
        const services = (await request("GET", "/services")).map(flattenService);
        const match = services.find((s) => s.label === needle || s.id.startsWith(needle));
        if (match === undefined) fail('no live service matches "' + needle + '"');
        const done = flattenService(await request("POST", "/services/" + match.id + "/" + verb));
        console.log(verb + "ped: " + done.label + " · " + done.status);
        return;
      }
      default:
        fail('unknown service command "' + verb + '" — try: run, add, list, stop, restart');
    }
  } catch (error) {
    fail(error.message);
  }
};

// Bare-name sugar without recursion tricks: rewrite argv before dispatch.
const args = process.argv.slice(2);
if (args[0] === "service" && args[1] !== undefined &&
    !["run", "add", "list", "stop", "restart"].includes(args[1])) {
  process.argv = [...process.argv.slice(0, 3), "run", ...process.argv.slice(3)];
}
main();
`;

/** Exported for the script-level tests (run the staged helper under node). */
export const SESSION_HELPER_SCRIPT = HELPER_SCRIPT;

interface ActiveSocket {
  readonly server: http.Server;
}

/** Stage the helper, the shim and the browser wrapper into `<dir>/bin` (idempotent, in place). */
const stageScripts = async (dir: string): Promise<void> => {
  await fsp.mkdir(path.join(dir, "bin"), { recursive: true });
  await Promise.all([
    fsp.writeFile(path.join(dir, "bin", "mend"), HELPER_SCRIPT, { mode: 0o755 }),
    fsp.writeFile(path.join(dir, "bin", "mend-git-ssh"), GIT_SSH_SHIM_SCRIPT, { mode: 0o755 }),
    fsp.writeFile(path.join(dir, "bin", "chromium"), CHROMIUM_WRAPPER_SCRIPT, { mode: 0o755 }),
    fsp.writeFile(path.join(dir, "bin", "mend-pi-mcp.mjs"), PI_MCP_EXTENSION, { mode: 0o644 }),
  ]);
};

const encoded = (script: string) => gzipSync(Buffer.from(script)).toString("base64");
const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Where a captured workspace's scripts are written: on its root filesystem, because `/run` can be
 * a tmpfs mounted noexec (Ubuntu's initramfs mounts it so, and a Boat workspace is an Ubuntu VM),
 * where nothing staged under `/run/mend` would run.
 */
export const WORKSPACE_SCRIPT_HOME = "/usr/local/lib/mend/bin";

/**
 * Shell that writes the helper and the shim from inside a workspace, reachable at `<dir>/bin`. A
 * captured workspace mounts nothing (ADR-0002), so the socket dir `stageScripts` fills never
 * reaches it; the scripts then talk to this machine over the session endpoint. They are written
 * into `home` and `<dir>/bin` is made a link to it, so every path that names `/run/mend/bin`
 * runs them. A `<dir>/bin` that is already a directory, staged by an older Mend, is written in
 * place. Gzip keeps the shared helper within the launch argument budget; base64 needs no quoting
 * beyond the fixed program.
 */
export const workspaceScriptStaging = (
  dir: string,
  options: {
    /** A person-layout executor also gets `mend-git-credential` (docs/adr/0016, decision 4). */
    readonly gitCredentialHelper?: boolean;
    /** Where the scripts are written; a test passes a directory of its own. */
    readonly home?: string;
  } = {},
): string => {
  const names = [
    "mend",
    "mend-git-ssh",
    "chromium",
    "mend-pi-mcp.mjs",
    ...(options.gitCredentialHelper === true ? ["mend-git-credential"] : []),
  ];
  const scripts = [
    HELPER_SCRIPT,
    GIT_SSH_SHIM_SCRIPT,
    CHROMIUM_WRAPPER_SCRIPT,
    PI_MCP_EXTENSION,
    ...(options.gitCredentialHelper === true ? [GIT_CREDENTIAL_HELPER_SCRIPT] : []),
  ];
  return (
    `node -e 'const fs=require("fs");const [d,h,...s]=process.argv.slice(1);const b=d+"/bin";` +
    `fs.mkdirSync(h,{recursive:true});fs.mkdirSync(d,{recursive:true});` +
    `let t=h;try{if(fs.lstatSync(b).isDirectory())t=b}catch{fs.symlinkSync(h,b)}` +
    `${JSON.stringify(names)}.forEach((n,i)=>{const f=t+"/"+n;` +
    `fs.writeFileSync(f+".new",require("node:zlib").gunzipSync(Buffer.from(s[i],"base64")),{mode:0o755});fs.renameSync(f+".new",f)})' ` +
    `${quoted(dir)} ${quoted(options.home ?? WORKSPACE_SCRIPT_HOME)} ${scripts.map(encoded).join(" ")}`
  );
};
