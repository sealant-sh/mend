import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";

import {
  ComputeNode,
  ComputeNodePairing,
  type ComputeNodeRuntime,
  type ComputeNodeScope,
  RevokedComputeNode,
} from "@mend/domain/workbench";
import { Effect, Fiber, Redacted, Result, Schema } from "effect";

import { usageOf } from "../help.ts";
import type { ApiCall } from "../pair.ts";
import { MendRequestError } from "../server-request.ts";
import { isFlag, jsonWithoutCredentials, redactCredentials } from "../shared.ts";
import {
  isNodeDraining,
  NodeConfigError,
  readNodeConfig,
  redactNodeSecret,
  removeNodeConfig,
  resolveNodeConfigPath,
  resolveNodeStateDir,
  resolveScopedNodeStateDir,
  setNodeDraining,
  type StoredNodeConfig,
  writeNodeConfig,
} from "./config.ts";
import { runNodeDaemon } from "./daemon.ts";
import {
  createDockerNodeRuntime,
  defaultCommandRunner,
  type DockerNodeRuntime,
  type DockerNodeRuntimeOptions,
} from "./docker-runtime.ts";
import {
  createHostVmNodeExecutor,
  type HostVmAvailability,
  probeNodeHostVm,
} from "./host-vm-runtime.ts";
import { NodeExchangeResponsePayload } from "./protocol.ts";

export interface NodeCommandBoundary {
  /** Signed-in Mend CLI connection (throws if `cli.json` cannot be read or not logged in). */
  readonly connect: () => { readonly url: string; readonly api: ApiCall };
  /** Best-effort server URL from `MEND_URL` / `cli.json` (may be null if not configured). */
  readonly defaultServerUrl: () => string | null;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly hostname?: () => string;
  readonly agentVersion?: string;
  readonly fetchImpl?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly createRuntime?: (options: DockerNodeRuntimeOptions) => DockerNodeRuntime;
  /** Whether this computer can run host-vm workspaces (`probeNodeHostVm` by default). */
  readonly probeHostVm?: () => Promise<HostVmAvailability>;
  /** Register SIGINT/SIGTERM cleanup; defaults to process signal listeners. */
  readonly onShutdownSignal?: (handler: () => void) => () => void;
  /** Prompt the user explicitly for Personal vs. Team scope (no default). */
  readonly promptScope?: () => Promise<ComputeNodeScope | null>;
}

type NodeCommandRequest =
  | {
      readonly _tag: "Pair";
      readonly name: string | null;
      readonly scope: ComputeNodeScope | null;
      readonly code: string | null;
      readonly server: string | null;
      readonly configPath: string | null;
      readonly json: boolean;
    }
  | {
      readonly _tag: "Up";
      readonly runtime: "docker" | "host-vm" | null;
      readonly maxSessions: number | null;
      readonly server: string | null;
      readonly configPath: string | null;
      readonly stateDir: string | null;
    }
  | {
      readonly _tag: "Drain";
      readonly draining: boolean;
      readonly configPath: string | null;
      readonly stateDir: string | null;
      readonly json: boolean;
    }
  | {
      readonly _tag: "Status";
      readonly configPath: string | null;
      readonly stateDir: string | null;
      readonly json: boolean;
    }
  | {
      readonly _tag: "Revoke";
      readonly nodeId: string | null;
      readonly configPath: string | null;
      readonly stateDir: string | null;
      readonly json: boolean;
    }
  | { readonly _tag: "Invalid"; readonly message: string; readonly json: boolean };

const looksLikeUrl = (value: string): boolean => /^https?:\/\//i.test(value.trim());

const parseScopeFlag = (value: string): ComputeNodeScope | null => {
  const normalized = value.trim().toLowerCase();
  if (normalized === "personal") return "personal";
  if (normalized === "team" || normalized === "organization" || normalized === "org") {
    return "organization";
  }
  return null;
};

const parseNodeArgs = (args: ReadonlyArray<string>): NodeCommandRequest => {
  const json = args.includes("--json");
  const words: Array<string> = [];
  let code: string | null = null;
  let server: string | null = null;
  let runtime: "docker" | "host-vm" | null = null;
  let scope: ComputeNodeScope | null = null;
  let maxSessions: number | null = null;
  let configPath: string | null = null;
  let stateDir: string | null = null;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--json") continue;
    if (
      arg === "--code" ||
      arg === "--server" ||
      arg === "--runtime" ||
      arg === "--scope" ||
      arg === "--max-sessions" ||
      arg === "--config" ||
      arg === "--state-dir"
    ) {
      const next = args[i + 1];
      if (next === undefined || isFlag(next)) {
        return { _tag: "Invalid", message: `${arg} needs a value`, json };
      }
      if (arg === "--code") code = next.trim();
      else if (arg === "--server") server = next.trim();
      else if (arg === "--config") configPath = next.trim();
      else if (arg === "--state-dir") stateDir = next.trim();
      else if (arg === "--scope") {
        const parsed = parseScopeFlag(next);
        if (parsed === null) {
          return {
            _tag: "Invalid",
            message: `--scope takes personal or team, not "${next}"`,
            json,
          };
        }
        scope = parsed;
      } else if (arg === "--max-sessions") {
        const parsed = Number(next);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 128) {
          return {
            _tag: "Invalid",
            message: `--max-sessions takes a whole number between 1 and 128, not "${next}"`,
            json,
          };
        }
        maxSessions = parsed;
      } else if (arg === "--runtime") {
        if (next !== "docker" && next !== "host-vm") {
          return {
            _tag: "Invalid",
            message: `--runtime takes docker or host-vm, not "${next}"`,
            json,
          };
        }
        runtime = next;
      }
      i += 1;
      continue;
    }
    if (!isFlag(arg)) words.push(arg);
  }

  const [verb, first, second, ...extra] = words;
  switch (verb) {
    case undefined:
    case "status":
      if (
        first !== undefined ||
        code !== null ||
        runtime !== null ||
        server !== null ||
        scope !== null ||
        maxSessions !== null
      ) {
        return { _tag: "Invalid", message: usageOf("node status"), json };
      }
      return { _tag: "Status", configPath, stateDir, json };

    case "pair": {
      if (runtime !== null || stateDir !== null || maxSessions !== null || extra.length > 0) {
        return { _tag: "Invalid", message: usageOf("node pair"), json };
      }
      // Support both `mend node pair <server-url> <code>` and `mend node pair [name]` and flags.
      if (first !== undefined && second !== undefined) {
        if (!looksLikeUrl(first)) {
          return { _tag: "Invalid", message: usageOf("node pair"), json };
        }
        if (server !== null || code !== null) {
          return { _tag: "Invalid", message: usageOf("node pair"), json };
        }
        return {
          _tag: "Pair",
          name: null,
          scope,
          server: first.trim(),
          code: second.trim(),
          configPath,
          json,
        };
      }
      if (first !== undefined && code !== null) {
        return { _tag: "Invalid", message: usageOf("node pair"), json };
      }
      return {
        _tag: "Pair",
        name: first?.trim() || null,
        scope,
        code,
        server,
        configPath,
        json,
      };
    }

    case "up":
      if (first !== undefined || code !== null || scope !== null || json) {
        return { _tag: "Invalid", message: usageOf("node up"), json };
      }
      return { _tag: "Up", runtime, maxSessions, server, configPath, stateDir };

    case "drain":
    case "undrain":
      if (
        first !== undefined ||
        code !== null ||
        runtime !== null ||
        server !== null ||
        scope !== null ||
        maxSessions !== null
      ) {
        return { _tag: "Invalid", message: usageOf(`node ${verb}`), json };
      }
      return { _tag: "Drain", draining: verb === "drain", configPath, stateDir, json };

    case "revoke":
      if (
        second !== undefined ||
        code !== null ||
        runtime !== null ||
        server !== null ||
        scope !== null ||
        maxSessions !== null
      ) {
        return { _tag: "Invalid", message: usageOf("node revoke"), json };
      }
      return { _tag: "Revoke", nodeId: first?.trim() || null, configPath, stateDir, json };

    default:
      return {
        _tag: "Invalid",
        message: `unknown subcommand ${verb} · mend help node`,
        json,
      };
  }
};

const tagOf = (error: unknown): string => {
  if (error instanceof NodeConfigError) return "NodeConfigError";
  if (error instanceof MendRequestError) {
    if (error.refused?.tag) return error.refused.tag;
    if (error.status === 401) return "Unauthorized";
    return error.kind === "http" ? "NodeRefused" : "NodeNoAnswer";
  }
  return "NodeError";
};

const exchangePairingCode = async (
  serverUrl: string,
  code: string,
  fetchImpl: typeof fetch,
): Promise<
  | { readonly ok: true; readonly exchanged: typeof NodeExchangeResponsePayload.Type }
  | { readonly ok: false; readonly tag: string; readonly message: string }
> => {
  const url = `${serverUrl.replace(/\/+$/, "")}/api/nodes/pairings/exchange`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    return {
      ok: false,
      tag: "NodeNoAnswer",
      message: `could not reach ${serverUrl}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    raw = null;
  }
  if (res.status !== 200 && res.status !== 201) {
    const rawMessage =
      typeof raw === "object" && raw !== null && "message" in raw
        ? Reflect.get(raw, "message")
        : undefined;
    const serverMsg =
      typeof rawMessage === "string" && rawMessage.length > 0
        ? rawMessage
        : `server returned HTTP ${res.status}`;
    return {
      ok: false,
      tag: res.status === 401 ? "PairingInvalid" : "PairingRefused",
      message: redactNodeSecret(serverMsg, code),
    };
  }
  const decoded = Schema.decodeUnknownResult(NodeExchangeResponsePayload)(raw);
  if (decoded._tag === "Failure") {
    return {
      ok: false,
      tag: "NodeUnreadable",
      message: "this CLI could not read the server's pairing exchange answer",
    };
  }
  return { ok: true, exchanged: decoded.success };
};

const defaultShutdownSignal: NonNullable<NodeCommandBoundary["onShutdownSignal"]> = (handler) => {
  const onSigInt = () => handler();
  const onSigTerm = () => handler();
  process.once("SIGINT", onSigInt);
  process.once("SIGTERM", onSigTerm);
  return () => {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
  };
};

const defaultPromptScope = async (): Promise<ComputeNodeScope | null> => {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (question: string): Promise<string | null> =>
    new Promise((resolve) => {
      let settled = false;
      const onClose = () => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      };
      rl.once("close", onClose);
      rl.question(question, (answer) => {
        if (!settled) {
          settled = true;
          rl.off("close", onClose);
          resolve(answer);
        }
      });
    });
  try {
    process.stdout.write(
      "Who can run sessions on this computer? (no default — pick one)\n" +
        "  1) Personal — only your sessions\n" +
        "  2) Team — shared with your organization for cloud sessions\n",
    );
    while (true) {
      const answer = await ask("Choice [personal/team]: ");
      if (answer === null) return null;
      const trimmed = answer.trim().toLowerCase();
      if (trimmed === "1" || trimmed === "p" || trimmed === "personal") return "personal";
      if (
        trimmed === "2" ||
        trimmed === "t" ||
        trimmed === "team" ||
        trimmed === "org" ||
        trimmed === "organization"
      ) {
        return "organization";
      }
      process.stdout.write("Please enter 1 (personal) or 2 (team).\n");
    }
  } finally {
    rl.close();
  }
};

const formatGiB = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** A VM's boot, base disk conversion excluded: the runner, the guest kernel and sealantd. */
const HOST_VM_READINESS_TIMEOUT_MS = 180_000;

/** host-vm when this run of the node neither probed nor offers it. */
const NOT_OFFERED: HostVmAvailability = {
  available: false,
  observed: "host-vm is not offered (mend node up --runtime docker)",
  remedy: "run mend node up without --runtime docker",
};

const scopeLabel = (scope: ComputeNodeScope | undefined): string =>
  scope === "organization" ? "team" : "personal";

/** `mend node [pair|up|drain|undrain|status|revoke]` entrypoint (ADR 0030). */
export const nodeCommand = async (
  args: ReadonlyArray<string>,
  boundary: NodeCommandBoundary,
): Promise<0 | 1> => {
  const asked = parseNodeArgs(args);
  const env = boundary.env ?? process.env;
  const fetchImpl = boundary.fetchImpl ?? fetch;
  const runtimeFactory = boundary.createRuntime ?? createDockerNodeRuntime;
  const agentVersion = boundary.agentVersion ?? "0.36.0";
  const probeHostVm =
    boundary.probeHostVm ??
    (() => probeNodeHostVm({ platform: process.platform, runner: defaultCommandRunner }));
  /**
   * What a runtime gets for host-vm: the executor always (a revoke or a later stop must remove the
   * VMs and disks a run left, whatever this run offers), and `availability` as last observed.
   */
  const hostVmOption = (
    availability: HostVmAvailability,
  ): NonNullable<DockerNodeRuntimeOptions["hostVm"]> => ({
    availability: () => availability,
    createExecutor: (roots) =>
      createHostVmNodeExecutor({ ...roots, readinessTimeoutMs: HOST_VM_READINESS_TIMEOUT_MS }),
  });

  const fail = (tag: string, message: string, secret?: string | null): 1 => {
    const clean = redactCredentials(redactNodeSecret(message, secret));
    if ("json" in asked && asked.json) {
      boundary.stdout(
        `${jsonWithoutCredentials({ version: 1, error: { tag, message: clean } })}\n`,
      );
    } else {
      boundary.stderr(`mend: ${clean}\n`);
    }
    return 1;
  };

  if (asked._tag === "Invalid") {
    return fail("InvalidNodeArguments", asked.message);
  }

  switch (asked._tag) {
    case "Pair": {
      const configPath = resolveNodeConfigPath(asked.configPath, env);
      let serverUrl = asked.server;
      let pairingCode = asked.code;

      if (pairingCode === null) {
        let chosenScope = asked.scope;
        if (chosenScope === null) {
          if (asked.json) {
            return fail(
              "MissingNodeScope",
              "pass --scope personal or --scope team (there is no default scope)",
            );
          }
          const promptFn = boundary.promptScope ?? defaultPromptScope;
          chosenScope = await promptFn();
          if (chosenScope === null) {
            return fail(
              "MissingNodeScope",
              "choose a scope by passing --scope personal or --scope team (there is no default scope)",
            );
          }
        }
        let server: { readonly url: string; readonly api: ApiCall };
        try {
          server = boundary.connect();
        } catch (error) {
          return fail(
            "CliConfigUnreadable",
            error instanceof Error ? error.message : String(error),
          );
        }
        serverUrl = serverUrl ?? server.url;
        const nodeName = asked.name ?? boundary.hostname?.() ?? os.hostname();
        let rawMint: unknown;
        try {
          rawMint = await server.api<unknown>("POST", "/nodes/pairings", {
            name: nodeName,
            scope: chosenScope,
          });
        } catch (error) {
          return fail(tagOf(error), error instanceof Error ? error.message : String(error));
        }
        const minted = Schema.decodeUnknownResult(ComputeNodePairing)(rawMint);
        if (minted._tag === "Failure") {
          return fail("NodeUnreadable", "this CLI could not read the server's pairing code answer");
        }
        pairingCode = minted.success.code;
      } else {
        serverUrl = serverUrl ?? boundary.defaultServerUrl();
        if (serverUrl === null || serverUrl.trim() === "") {
          return fail(
            "MissingServerUrl",
            "pass --server <url> (or sign in with mend login) when pairing with --code",
            pairingCode,
          );
        }
      }

      const exchanged = await exchangePairingCode(serverUrl, pairingCode, fetchImpl);
      if (!exchanged.ok) {
        return fail(exchanged.tag, exchanged.message, pairingCode);
      }

      const resolvedScope: ComputeNodeScope =
        exchanged.exchanged.node.scope ?? asked.scope ?? "personal";
      const stored: StoredNodeConfig = {
        version: 1,
        serverUrl: serverUrl.replace(/\/+$/, ""),
        nodeId: exchanged.exchanged.node.id,
        nodeName: exchanged.exchanged.node.name,
        scope: resolvedScope,
        organizationId: exchanged.exchanged.node.organizationId,
        nodeToken: Redacted.make(exchanged.exchanged.token),
      };
      const writeResult = await Effect.runPromise(
        Effect.result(writeNodeConfig(configPath, stored)),
      );
      if (Result.isFailure(writeResult)) {
        return fail(
          "NodeConfigWriteFailed",
          writeResult.failure.message,
          exchanged.exchanged.token,
        );
      }

      if (asked.json) {
        boundary.stdout(
          `${jsonWithoutCredentials({
            version: 1,
            node: {
              id: stored.nodeId,
              name: stored.nodeName,
              scope: resolvedScope,
              organizationId: stored.organizationId,
              serverUrl: stored.serverUrl,
            },
            configPath,
          })}\n`,
        );
      } else {
        boundary.stdout(
          `✓ paired ${stored.nodeName} (${stored.nodeId} · ${scopeLabel(resolvedScope)}) with ${stored.serverUrl}\n` +
            `  credentials saved to ${configPath} (mode 0600)\n` +
            `  run mend node up to bring this computer online\n`,
        );
      }
      return 0;
    }

    case "Up": {
      const configPath = resolveNodeConfigPath(asked.configPath, env);
      const stateDir = resolveNodeStateDir(asked.stateDir, env);
      const loaded = await Effect.runPromise(Effect.result(readNodeConfig(configPath)));
      if (Result.isFailure(loaded)) {
        return fail(tagOf(loaded.failure), loaded.failure.message);
      }
      const config: StoredNodeConfig =
        asked.server === null
          ? loaded.success
          : { ...loaded.success, serverUrl: asked.server.replace(/\/+$/, "") };

      // host-vm is probed once, here (the first probe pulls the VM runner image): the heartbeat
      // advertises what it observed. `--runtime docker` offers Docker alone and never probes.
      let hostVm: HostVmAvailability = NOT_OFFERED;
      if (asked.runtime !== "docker") {
        boundary.stdout("mend node: checking host-vm (KVM and the VM runner's self-test)…\n");
        hostVm = await probeHostVm();
        if (!hostVm.available) {
          if (asked.runtime === "host-vm") {
            return fail(
              "HostVmUnavailable",
              `host-vm is not available on this computer: ${hostVm.observed}. To use it, ${hostVm.remedy}.`,
            );
          }
          boundary.stdout(
            `mend node: host-vm unavailable: ${hostVm.observed}. Offering docker only; to offer host-vm, ${hostVm.remedy}.\n`,
          );
        }
      }
      const offered: ReadonlyArray<ComputeNodeRuntime> | undefined =
        asked.runtime === null ? undefined : [asked.runtime];

      // Record the resolved stateDir in node.json so a later `mend node revoke` invoked without
      // repeating `--state-dir` still sweeps staged secrets, TLS keys, and control dirs here.
      const resolvedStateDir = path.resolve(stateDir);
      const existingStateDirs = (loaded.success.stateDirs ?? []).map((dir) => path.resolve(dir));
      if (!existingStateDirs.includes(resolvedStateDir)) {
        const updatedStored: StoredNodeConfig = {
          ...loaded.success,
          stateDirs: [...existingStateDirs, resolvedStateDir],
        };
        const saveResult = await Effect.runPromise(
          Effect.result(writeNodeConfig(configPath, updatedStored)),
        );
        if (Result.isFailure(saveResult)) {
          return fail("NodeConfigWriteFailed", saveResult.failure.message);
        }
      }

      const maxWorkspaces = asked.maxSessions ?? loaded.success.maxSessions;
      const runtime = runtimeFactory({
        nodeId: config.nodeId,
        stateDir,
        agentVersion,
        ...(offered === undefined ? {} : { runtimes: offered }),
        hostVm: hostVmOption(hostVm),
        ...(maxWorkspaces === undefined ? {} : { maxWorkspaces }),
        imagePull: {
          serverUrl: config.serverUrl,
          nodeToken: config.nodeToken,
          fetchImpl,
        },
      });

      const initialCaps = await Effect.runPromise(runtime.probeCapabilities());
      if (initialCaps.runtimes.length === 0) {
        return fail(
          "DockerUnavailable",
          "Docker is not reachable on this computer. Start Docker and run mend node up again.",
        );
      }

      boundary.stdout(
        `mend node: starting ${config.nodeName} (${config.nodeId}) · runtimes: ${initialCaps.runtimes.join(", ")}\n`,
      );

      const signalHook = boundary.onShutdownSignal ?? defaultShutdownSignal;
      const outcome = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => runtime.closeRelays());
            yield* runtime.reconcileRunningContainers();
            const daemonFiber = yield* Effect.forkScoped(
              runNodeDaemon({
                config,
                runtime,
                loopbackStateDir: resolveScopedNodeStateDir(stateDir, config.nodeId),
                log: (line) => boundary.stdout(`${line}\n`),
                logError: (line) => boundary.stderr(`${line}\n`),
              }),
            );
            const cleanup = signalHook(() => {
              boundary.stdout("mend node: shutting down…\n");
              void Effect.runPromise(Fiber.interrupt(daemonFiber));
            });
            yield* Effect.addFinalizer(() => Effect.sync(cleanup));
            const exit = yield* Fiber.await(daemonFiber);
            if (exit._tag === "Success") return exit.value;
            return { outcome: "stopped" as const };
          }),
        ),
      );

      return outcome.outcome === "stopped" ? 0 : 1;
    }

    case "Drain": {
      const configPath = resolveNodeConfigPath(asked.configPath, env);
      const stateDir = resolveNodeStateDir(asked.stateDir, env);
      const loaded = await Effect.runPromise(Effect.result(readNodeConfig(configPath)));
      if (Result.isFailure(loaded)) {
        return fail(tagOf(loaded.failure), loaded.failure.message);
      }
      const local = loaded.success;
      const setRes = await Effect.runPromise(
        Effect.result(setNodeDraining(stateDir, local.nodeId, asked.draining)),
      );
      if (Result.isFailure(setRes)) {
        return fail(tagOf(setRes.failure), setRes.failure.message);
      }
      if (asked.json) {
        boundary.stdout(
          `${jsonWithoutCredentials({
            version: 1,
            nodeId: local.nodeId,
            nodeName: local.nodeName,
            draining: asked.draining,
          })}\n`,
        );
      } else {
        boundary.stdout(
          asked.draining
            ? `✓ ${local.nodeName} (${local.nodeId}) is draining · running sessions continue, no new cloud sessions will land here\n`
            : `✓ ${local.nodeName} (${local.nodeId}) is accepting new sessions again\n`,
        );
      }
      return 0;
    }

    case "Status": {
      const configPath = resolveNodeConfigPath(asked.configPath, env);
      const stateDir = resolveNodeStateDir(asked.stateDir, env);
      const loaded = await Effect.runPromise(Effect.result(readNodeConfig(configPath)));
      const local = Result.isSuccess(loaded) ? loaded.success : null;

      const hostVm = await probeHostVm();
      const runtime = runtimeFactory({
        nodeId: local?.nodeId ?? "probe",
        stateDir,
        agentVersion,
        hostVm: hostVmOption(hostVm),
      });
      const caps = await Effect.runPromise(runtime.probeCapabilities());
      const dockerReachable = caps.runtimes.includes("docker");
      const runtimeReport = [
        {
          runtime: "docker",
          available: dockerReachable,
          ...(dockerReachable
            ? {}
            : { observed: "Docker is not reachable", remedy: "start Docker" }),
        },
        hostVm.available
          ? { runtime: "host-vm", available: true, backend: hostVm.backend }
          : {
              runtime: "host-vm",
              available: false,
              observed: hostVm.observed,
              remedy: hostVm.remedy,
            },
      ];

      let remoteNodes: ReadonlyArray<ComputeNode> | null = null;
      let remoteError: string | null = null;
      try {
        const server = boundary.connect();
        const raw = await server.api<unknown>("GET", "/nodes");
        const decoded = Schema.decodeUnknownResult(Schema.Array(ComputeNode))(raw);
        if (decoded._tag === "Success") remoteNodes = decoded.success;
      } catch (error) {
        remoteError = error instanceof Error ? error.message : String(error);
      }

      const matchingRemote =
        local === null || remoteNodes === null
          ? null
          : (remoteNodes.find((n) => n.id === local.nodeId) ?? null);

      if (asked.json) {
        boundary.stdout(
          `${jsonWithoutCredentials({
            version: 1,
            local:
              local === null
                ? null
                : {
                    nodeId: local.nodeId,
                    nodeName: local.nodeName,
                    serverUrl: local.serverUrl,
                    organizationId: local.organizationId,
                    configPath,
                  },
            capabilities: caps,
            runtimes: runtimeReport,
            remote: matchingRemote,
            nodes: remoteNodes,
          })}\n`,
        );
        return 0;
      }

      const lines: Array<string> = [];
      if (local === null) {
        lines.push("local pairing: not paired (run mend node pair)");
      } else {
        const remoteStatus = matchingRemote === null ? "unknown" : matchingRemote.status;
        const drainingNote = isNodeDraining(stateDir, local.nodeId) ? " · draining" : "";
        lines.push(
          `local node: ${local.nodeName} (${local.nodeId}) · ${scopeLabel(matchingRemote?.scope ?? local.scope)} · ${remoteStatus}${drainingNote} · ${local.serverUrl}`,
        );
      }
      const freeMemText =
        caps.memoryAvailableBytes !== undefined
          ? ` · ${formatGiB(caps.memoryAvailableBytes)} free`
          : "";
      const sessionsText =
        caps.activeWorkspaces !== undefined && caps.maxWorkspaces !== undefined
          ? ` · ${caps.activeWorkspaces}/${caps.maxWorkspaces} sessions`
          : "";
      lines.push(
        `local runtimes: ${caps.runtimes.length > 0 ? caps.runtimes.join(", ") : "none (Docker unreachable)"} · ${caps.os}/${caps.arch} · ${caps.cpuCount} CPU${freeMemText}${sessionsText}`,
      );
      lines.push(
        `  docker: ${dockerReachable ? "available" : "unavailable: Docker is not reachable. Start Docker."}`,
      );
      lines.push(
        hostVm.available
          ? "  host-vm: available (a virtual machine of its own per session, on this computer's KVM)"
          : `  host-vm: unavailable: ${hostVm.observed}. To use it, ${hostVm.remedy}.`,
      );
      if (remoteNodes !== null && remoteNodes.length > 0) {
        lines.push("");
        lines.push("paired computers:");
        for (const node of remoteNodes) {
          const runtimes =
            node.capabilities !== null && node.capabilities.runtimes.length > 0
              ? node.capabilities.runtimes.join(",")
              : "-";
          const loadParts: Array<string> = [];
          if (node.capabilities?.memoryAvailableBytes !== undefined) {
            loadParts.push(`${formatGiB(node.capabilities.memoryAvailableBytes)} free`);
          }
          if (
            node.capabilities?.activeWorkspaces !== undefined &&
            node.capabilities.maxWorkspaces !== undefined
          ) {
            loadParts.push(
              `${node.capabilities.activeWorkspaces}/${node.capabilities.maxWorkspaces} sessions`,
            );
          }
          if (node.capabilities?.draining === true) loadParts.push("draining");
          const loadSuffix = loadParts.length > 0 ? `  (${loadParts.join(" · ")})` : "";
          lines.push(
            `  ${node.id}  ${node.name}  ${scopeLabel(node.scope)}  ${node.status}  ${runtimes}${loadSuffix}`,
          );
        }
      } else if (remoteError !== null && local === null) {
        lines.push(`server: ${redactCredentials(remoteError)}`);
      }
      boundary.stdout(`${lines.join("\n")}\n`);
      return 0;
    }

    case "Revoke": {
      const configPath = resolveNodeConfigPath(asked.configPath, env);
      const loaded = await Effect.runPromise(Effect.result(readNodeConfig(configPath)));
      const local = Result.isSuccess(loaded) ? loaded.success : null;
      const targetNodeId = asked.nodeId ?? local?.nodeId ?? null;
      if (targetNodeId === null) {
        return fail("InvalidNodeArguments", usageOf("node revoke"));
      }
      let server: { readonly url: string; readonly api: ApiCall };
      try {
        server = boundary.connect();
      } catch (error) {
        return fail("CliConfigUnreadable", error instanceof Error ? error.message : String(error));
      }
      let raw: unknown;
      try {
        raw = await server.api<unknown>("DELETE", `/nodes/${encodeURIComponent(targetNodeId)}`);
      } catch (error) {
        return fail(tagOf(error), error instanceof Error ? error.message : String(error));
      }
      const decoded = Schema.decodeUnknownResult(RevokedComputeNode)(raw);
      if (decoded._tag === "Failure") {
        return fail("NodeUnreadable", "this CLI could not read the server's revoke answer");
      }
      const revoked = decoded.success;
      let removedLocal = false;
      let cleanupErrors: ReadonlyArray<string> = [];
      if (local !== null && local.nodeId === revoked.node.id) {
        const stateDirsToSweep = Array.from(
          new Set([
            path.resolve(resolveNodeStateDir(asked.stateDir, env)),
            ...(local.stateDirs ?? []).map((dir) => path.resolve(dir)),
          ]),
        );
        const aggregatedErrors: Array<string> = [];
        for (const stateDir of stateDirsToSweep) {
          const runtime = (boundary.createRuntime ?? createDockerNodeRuntime)({
            nodeId: local.nodeId,
            stateDir,
            agentVersion,
            // Its VMs' disks belong to the runner's uid: only the executor can remove them.
            hostVm: hostVmOption(NOT_OFFERED),
          });
          const errors = await Effect.runPromise(runtime.stopAllManagedContainers());
          aggregatedErrors.push(...errors);
        }
        cleanupErrors = aggregatedErrors;
        if (cleanupErrors.length === 0) {
          const rmResult = await Effect.runPromise(Effect.result(removeNodeConfig(configPath)));
          removedLocal = Result.isSuccess(rmResult) && rmResult.success;
        }
      }
      if (cleanupErrors.length > 0) {
        const detail = `Server revoked ${revoked.node.name} (${revoked.node.id}), but local cleanup failed (local credentials kept so you can retry 'mend node revoke'): ${cleanupErrors.join("; ")}`;
        if (asked.json) {
          boundary.stdout(
            `${jsonWithoutCredentials({
              version: 1,
              node: revoked.node,
              disconnected: revoked.disconnected,
              removedLocalConfig: false,
              cleanupErrors,
            })}\n`,
          );
        } else {
          boundary.stderr(`error: ${redactCredentials(detail)}\n`);
        }
        return 1;
      }
      if (asked.json) {
        boundary.stdout(
          `${jsonWithoutCredentials({
            version: 1,
            node: revoked.node,
            disconnected: revoked.disconnected,
            removedLocalConfig: removedLocal,
          })}\n`,
        );
      } else {
        boundary.stdout(
          `✓ revoked ${revoked.node.name} (${revoked.node.id})${
            revoked.disconnected ? " · disconnected active daemon" : ""
          }${removedLocal ? " · removed local credentials" : ""}\n`,
        );
      }
      return 0;
    }
  }
};
