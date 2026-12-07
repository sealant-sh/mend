import * as crypto from "node:crypto";

import {
  EventPublisher,
  OrganizationSettingsRepo,
  PreviewsRepo,
  ProjectEnvironmentRepo,
  ProjectServiceRecipesRepo,
  ProjectsRepo,
  ServicesRepo,
  SessionChannelTokensRepo,
  SessionListsRepo,
  SessionProcessesRepo,
  WorktreesRepo,
  type CaptureRow,
} from "@mend/db";
import {
  PreviewId,
  SealantWorkspaceId,
  ServiceId,
  SessionId,
  SessionProcessId,
  type ProjectId,
  type SessionRuntime,
  type WorktreeId,
  workspaceImagePackages,
} from "@mend/domain";
import {
  type PreviewDial,
  type PreviewGatewayResolution,
  type ReadOnlyServerPreviewState,
  type ReadOnlyServerPreviewStatus,
  type ServiceHostPolicy,
  previewDialOf,
} from "@mend/domain/workbench";
import { asSealantUser, SealantProcesses, SealantWorkspaces } from "@mend/sealant";
import { DeploymentConfig, sessionRuntimeOfferOf } from "@mend/store";
import { logFailure } from "@mend/telemetry";
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Fiber,
  Layer,
  Result,
  Schedule,
  Schema,
  Semaphore,
  type Scope,
} from "effect";

import type { SessionCaptureApi } from "../../capture-channel.ts";
import { CaptureRuntime } from "../../capture-runtime.ts";
import {
  EXECUTOR_SOCKET_CHANNEL_URL,
  executorScopeOf,
  LaunchExecutorSockets,
} from "../../executor-sockets.ts";
import { ForwardAdapter, portTarget } from "../../forward.ts";
import { McpCallerUnavailableError } from "../../mend-mcp/caller.ts";
import {
  EMPTY_MEND_TOML,
  parseWorkspaceMendToml,
  resolveDeclarations,
  WORKSPACE_MEND_TOML_SCRIPT,
} from "../../recipes.ts";
import { SessionChannelRegistry } from "../../session-channel.ts";
import { HelperRequestRefused, type SessionSocketApi } from "../../session-socket.ts";
import { platformShape } from "../provisioning/workspace-inputs.ts";

/** Tunable timings for read-only server previews (overridden in tests for fast deterministic runs). */
export interface ReadOnlyPreviewTimingConfig {
  readonly refreshDebounceMs: number;
  readonly readyTimeoutMs: number;
  readonly readyPollMs: number;
  readonly idleMs: number;
  readonly idleSweepMs: number;
  readonly workspaceTtl: string;
}

export const DEFAULT_READ_ONLY_PREVIEW_TIMING: ReadOnlyPreviewTimingConfig = {
  refreshDebounceMs: 2_000,
  readyTimeoutMs: 60_000,
  readyPollMs: 250,
  idleMs: 30 * 60_000,
  idleSweepMs: 60_000,
  workspaceTtl: "4h",
};

export const ReadOnlyPreviewTiming: Context.Reference<ReadOnlyPreviewTimingConfig> =
  Context.Reference<ReadOnlyPreviewTimingConfig>(
    "@mend/sessions/engine/services-and-previews/ReadOnlyPreviewTiming",
    { defaultValue: () => DEFAULT_READ_ONLY_PREVIEW_TIMING },
  );

export class ReadOnlyPreviewError extends Schema.TaggedError<ReadOnlyPreviewError>()(
  "ReadOnlyPreviewError",
  {
    code: Schema.Literals([
      "capture-unavailable",
      "no-capture",
      "worktree-not-found",
      "project-not-found",
      "no-preview-service",
      "launch-failed",
      "readiness-timeout",
      "not-running",
    ]),
    message: Schema.String,
  },
) {}

export interface StartReadOnlyPreviewInput {
  readonly worktreeId: WorktreeId;
  readonly serviceName?: string | null;
  readonly ownerUserId: string;
  readonly autoRefresh?: boolean;
}

export interface ReadOnlyPreviewsShape {
  /**
   * Launch (or return existing) dedicated read-only server preview for a worktree from its latest
   * capture on server compute without claiming or mutating `worktree_leases` (ADR 0030 §6).
   */
  readonly start: (
    input: StartReadOnlyPreviewInput,
  ) => Effect.Effect<ReadOnlyServerPreviewStatus, ReadOnlyPreviewError>;
  /** Zero-downtime refresh of a running read-only server preview to the worktree's latest head capture. */
  readonly refresh: (
    previewId: PreviewId,
  ) => Effect.Effect<ReadOnlyServerPreviewStatus, ReadOnlyPreviewError>;
  /** Refresh by worktree + optional service name (finds the active read-only preview for that worktree). */
  readonly refreshForWorktree: (
    worktreeId: WorktreeId,
    serviceName?: string | null,
  ) => Effect.Effect<ReadOnlyServerPreviewStatus, ReadOnlyPreviewError>;
  /** Stop a read-only server preview, tearing down its server workspace and revoking its channel token. */
  readonly stop: (previewId: PreviewId) => Effect.Effect<boolean>;
  /** Stop by worktree + optional service name. */
  readonly stopForWorktree: (
    worktreeId: WorktreeId,
    serviceName?: string | null,
  ) => Effect.Effect<boolean>;
  /** Gateway resolution override when a read-only server preview is active for `previewId`; else null. */
  readonly resolutionOf: (previewId: PreviewId) => PreviewGatewayResolution | null;
  /** Current status for one `previewId`, or null when no read-only server preview is active. */
  readonly statusOf: (previewId: PreviewId) => ReadOnlyServerPreviewStatus | null;
  /** All active read-only server previews for `worktreeId`. */
  readonly statusesForWorktree: (
    worktreeId: WorktreeId,
  ) => ReadonlyArray<ReadOnlyServerPreviewStatus>;
  /** Record gateway traffic timestamps so active server previews stay warm. */
  readonly touchActivity: (stamps: ReadonlyMap<PreviewId, Date>) => Effect.Effect<void>;
}

const SYNTHETIC_READ_ONLY_EPOCH = 1;
const REFRESH_TRIGGER_KINDS = new Set(["turn", "checkpoint", "final"]);

interface ActiveLaunch {
  readonly launchId: string;
  readonly executorScope: string | null;
  readonly workspaceId: SealantWorkspaceId;
  readonly platformSessionId: string;
  readonly port: number;
  readonly host: ServiceHostPolicy;
  readonly dial: PreviewDial;
  readonly captureN: number | null;
  readonly captureId: string | null;
}

interface ReadOnlyPreviewRecord {
  readonly previewId: PreviewId;
  readonly projectId: ProjectId;
  readonly worktreeId: WorktreeId;
  readonly serviceName: string;
  readonly ownerUserId: string;
  readonly channelSessionId: SessionId;
  readonly syntheticServiceId: ServiceId;
  readonly captureApis: Map<string, SessionCaptureApi>;
  readonly lock: Semaphore.Semaphore;
  state: ReadOnlyServerPreviewState;
  revision: number;
  active: ActiveLaunch | null;
  autoRefresh: boolean;
  updatedAt: Date;
  lastAdmittedAt: Date;
  error: string | null;
  pendingRefreshFiber: Fiber.Fiber<void> | null;
  refreshQueued: boolean;
  stopped: boolean;
}

const refusedHelper = <A>(message: string): Effect.Effect<A, HelperRequestRefused> =>
  Effect.fail(new HelperRequestRefused({ message }));

/** Strict fail-closed session channel API for a read-only server preview workspace. */
const buildReadOnlyChannelApi = (
  channelSessionId: SessionId,
  captureApis: ReadonlyMap<string, SessionCaptureApi>,
): SessionSocketApi => ({
  recipes: () => refusedHelper("read-only server preview does not serve recipes"),
  listServices: () => Effect.succeed([]),
  runServiceRecipe: () => refusedHelper("read-only server preview cannot start workspace services"),
  runService: () => refusedHelper("read-only server preview cannot start workspace services"),
  addService: () => refusedHelper("read-only server preview cannot adopt workspace ports"),
  stopService: () => refusedHelper("read-only server preview cannot stop workspace services"),
  restartService: () => refusedHelper("read-only server preview cannot restart workspace services"),
  stopSession: () => refusedHelper("read-only server preview cannot stop sessions"),
  land: () =>
    Effect.succeed({
      landed: false,
      lines: ["not landed · read-only server preview cannot land changes"],
    }),
  agentHook: () => Effect.succeed("ignored"),
  resourceSession: () => Effect.succeed(channelSessionId),
  mcpCaller: () =>
    Effect.fail(
      new McpCallerUnavailableError({
        message: "read-only server preview cannot call MCP",
      }),
    ),
  keepMcpSignIns: () =>
    Effect.succeed({ _tag: "Refused", why: "read-only server preview cannot store sign-ins" }),
  listRepositories: () => refusedHelper("read-only server preview cannot list repositories"),
  addableProjects: () => refusedHelper("read-only server preview cannot add projects"),
  addRepository: () => refusedHelper("read-only server preview cannot add repositories"),
  gitTransport: () => refusedHelper("read-only server preview cannot open git transport"),
  gitTransportDone: () => Effect.void,
  captureAs: (launchId) => {
    const api = captureApis.get(launchId);
    if (api !== undefined) return api;
    return {
      planGet: () => Effect.die(new Error("unknown read-only preview launch")),
      uploadUrls: () => Effect.die(new Error("unknown read-only preview launch")),
      uploadComplete: () => Effect.die(new Error("unknown read-only preview launch")),
      register: () => Effect.die(new Error("unknown read-only preview launch")),
      changeSummary: () => Effect.die(new Error("unknown read-only preview launch")),
      heartbeat: () => Effect.die(new Error("unknown read-only preview launch")),
    };
  },
});

const statusFromRecord = (record: ReadOnlyPreviewRecord): ReadOnlyServerPreviewStatus => ({
  previewId: record.previewId,
  worktreeId: record.worktreeId,
  serviceName: record.serviceName,
  state: record.state,
  captureN: record.active?.captureN ?? null,
  captureId: record.active?.captureId ?? null,
  autoRefresh: record.autoRefresh,
  updatedAt: record.updatedAt,
  error: record.error,
});

const resolutionFromRecord = (record: ReadOnlyPreviewRecord): PreviewGatewayResolution | null => {
  if (record.stopped) return null;
  if (record.active !== null && (record.state === "running" || record.state === "refreshing")) {
    return {
      _tag: "Bound",
      revision: record.revision,
      attempt: {
        serviceId: record.syntheticServiceId,
        attemptId: SessionProcessId.make(`ro-attempt-${record.previewId}-${record.revision}`),
        sessionId: record.channelSessionId,
        workspaceId: record.active.workspaceId,
        port: record.active.port,
        platformSessionId: record.active.platformSessionId,
        host: record.active.host,
        dial: record.active.dial,
        serverPreview: {
          ownerUserId: record.ownerUserId,
          captureN: record.active.captureN,
          autoRefresh: record.autoRefresh,
        },
      },
    };
  }
  if (record.state === "starting") {
    return {
      _tag: "Starting",
      revision: record.revision,
      attemptId: null,
      workspaceId: null,
    };
  }
  return null;
};

const pickServerRuntime = (deployment: DeploymentConfig["Service"]): SessionRuntime | undefined => {
  const offer = sessionRuntimeOfferOf(deployment);
  const candidate = offer?.default;
  if (candidate === undefined || candidate === null) return undefined;
  return candidate;
};

const orgImage = (
  project: { readonly workspaceImage: Parameters<typeof workspaceImagePackages>[0] | null },
  orgDefaults: { readonly workspaceImage: Parameters<typeof workspaceImagePackages>[0] },
) => project.workspaceImage ?? orgDefaults.workspaceImage;

interface RecordedServiceFallback {
  readonly name: string;
  readonly port: number;
  readonly argv: ReadonlyArray<string>;
  readonly host: ServiceHostPolicy;
  readonly dial: PreviewDial;
}

const findRecordedService = Effect.fnUntraced(function* (
  sessionLists: SessionListsRepo["Service"],
  services: ServicesRepo["Service"],
  processes: SessionProcessesRepo["Service"],
  worktreeId: WorktreeId,
  requestedName: string | null,
): Effect.fn.Return<RecordedServiceFallback | null> {
  const worktreeSessions = yield* sessionLists.listForWorktree(worktreeId);
  const candidates: Array<RecordedServiceFallback> = [];
  for (const session of worktreeSessions) {
    const list = yield* services.listForSession(session.id);
    for (const svc of list) {
      if (svc.browserScheme !== "http") continue;
      if (requestedName !== null && svc.name !== requestedName) continue;
      const history = yield* processes.listForService(svc.id);
      const withCmd = history.find((p) => p.argv.length > 0);
      if (withCmd === undefined) continue;
      candidates.push({
        name: svc.name,
        port: svc.workspacePort,
        argv: withCmd.argv,
        host: svc.hostPolicy,
        dial: previewDialOf(svc.address),
      });
    }
  }
  return candidates[0] ?? null;
});

interface BootDeps {
  readonly clock: Clock.Clock;
  readonly timing: ReadOnlyPreviewTimingConfig;
  readonly deployment: DeploymentConfig["Service"];
  readonly capture: CaptureRuntime["Service"];
  readonly channelTokens: SessionChannelTokensRepo["Service"];
  readonly launchSockets: Context.Service.Shape<typeof LaunchExecutorSockets>;
  readonly sealantWorkspaces: SealantWorkspaces["Service"];
  readonly sealantProcesses: SealantProcesses["Service"];
  readonly forwardAdapter: ForwardAdapter["Service"];
  readonly projects: ProjectsRepo["Service"];
  readonly projectRecipes: ProjectServiceRecipesRepo["Service"];
  readonly projectEnv: ProjectEnvironmentRepo["Service"];
  readonly orgSettings: OrganizationSettingsRepo["Service"];
  readonly tearDownLaunch: (
    record: ReadOnlyPreviewRecord,
    launch: {
      readonly launchId: string;
      readonly executorScope: string | null;
      readonly workspaceId: SealantWorkspaceId | null;
    },
  ) => Effect.Effect<void>;
}

const bootReadOnlyLaunch = Effect.fn("ReadOnlyPreviews.bootReadOnlyLaunch")(function* (
  deps: BootDeps,
  record: ReadOnlyPreviewRecord,
  fallback: RecordedServiceFallback | null,
) {
  const {
    clock,
    timing,
    deployment,
    capture,
    channelTokens,
    launchSockets,
    sealantWorkspaces,
    sealantProcesses,
    forwardAdapter,
    projects,
    projectRecipes,
    projectEnv,
    orgSettings,
    tearDownLaunch,
  } = deps;
  if (!capture.enabled || deployment.sessionEndpoint === undefined) {
    return yield* new ReadOnlyPreviewError({
      code: "capture-unavailable",
      message:
        "Server previews require capture mode and a session channel endpoint on this Mend server.",
    });
  }
  const project = yield* projects.byId(record.projectId).pipe(
    Effect.mapError(
      () =>
        new ReadOnlyPreviewError({
          code: "project-not-found",
          message: `Project '${record.projectId}' was not found.`,
        }),
    ),
  );
  const head = (yield* capture.chains.headOf(record.worktreeId))?.head ?? null;
  if (head === null) {
    return yield* new ReadOnlyPreviewError({
      code: "no-capture",
      message:
        "No saved capture exists yet for this worktree. Wait for a turn or checkpoint to save before starting a server preview.",
    });
  }

  const launchId = `ro-preview-${crypto.randomUUID()}`;
  let plannedHead: { readonly n: number; readonly captureId: string } | null = {
    n: head.n,
    captureId: head.id,
  };
  const captureApi = capture.channel.readOnlyPreviewApiFor({
    worktreeId: record.worktreeId,
    projectId: record.projectId,
    executorId: record.channelSessionId,
    launchId,
    epoch: SYNTHETIC_READ_ONLY_EPOCH,
    onPlanned: (resolved) =>
      Effect.sync(() => {
        if (resolved !== null) plannedHead = resolved;
      }),
  });
  record.captureApis.set(launchId, captureApi);

  const serverRuntime = pickServerRuntime(deployment);
  const scopeRuntime = serverRuntime ?? "docker";
  const executorScope =
    launchSockets !== null && (scopeRuntime === "docker" || scopeRuntime === "host-vm")
      ? executorScopeOf(launchId)
      : null;

  let createdWorkspaceId: SealantWorkspaceId | null = null;
  const cleanupOnFailure = Effect.suspend(() =>
    tearDownLaunch(record, { launchId, executorScope, workspaceId: createdWorkspaceId }),
  );

  return yield* Effect.gen(function* () {
    if (launchSockets !== null && executorScope !== null) {
      yield* launchSockets.bind({ scope: executorScope, launchId, mode: "normal" }).pipe(
        Effect.mapError(
          (err) =>
            new ReadOnlyPreviewError({
              code: "launch-failed",
              message: `Could not open server preview channel sockets: ${err.message}`,
            }),
        ),
      );
    }

    const token = yield* channelTokens.issue(record.channelSessionId, launchId);
    const envSnap = yield* projectEnv
      .snapshot(record.projectId)
      .pipe(Effect.orElseSucceed(() => ({ revision: 0, variables: [] })));
    const orgDefaults = yield* orgSettings.get(project.organizationId);
    const workspaceImage = orgImage(project, orgDefaults);
    const overSocket = executorScope !== null;
    const stated = deployment.executorTransport;
    const transport = {
      ...(overSocket || stated?.plaintext ? { plaintext: true } : {}),
      ...(stated?.channelCaPem === undefined ? {} : { channelCaPem: stated.channelCaPem }),
      ...(stated?.objectCaPem === undefined ? {} : { objectCaPem: stated.objectCaPem }),
    };

    const workspace = yield* sealantWorkspaces
      .createWorkspace(
        {
          ...(serverRuntime === undefined ? {} : { runtime: serverRuntime }),
          source: {
            kind: "capture",
            endpoint: overSocket ? EXECUTOR_SOCKET_CHANNEL_URL : deployment.sessionEndpoint!.url,
            worktreeId: record.worktreeId,
            token,
            ...(Object.keys(transport).length === 0 ? {} : { transport }),
          },
          harness: platformShape("shell").harness,
          name: `mend-ro-${record.previewId.slice(0, 8)}`,
          ...(workspaceImage.mode === "custom"
            ? { baseImage: workspaceImage.baseImage }
            : { os: workspaceImage.os }),
          packages: workspaceImagePackages(workspaceImage),
          services: workspaceImage.services,
          env: {
            ...Object.fromEntries(envSnap.variables.map((v) => [v.name, v.value] as const)),
            MEND_READ_ONLY_PREVIEW: "1",
          },
          ...(executorScope === null
            ? {}
            : {
                controlScope: executorScope,
                ...(scopeRuntime === "docker"
                  ? { executorSockets: { capture: true, session: true } }
                  : {}),
              }),
          ttl: timing.workspaceTtl,
        },
        { idempotencyKey: launchId, launchId },
      )
      .pipe(
        asSealantUser(record.ownerUserId),
        Effect.mapError(
          (err) =>
            new ReadOnlyPreviewError({
              code: "launch-failed",
              message: `Could not launch read-only server preview workspace: ${err.message}`,
            }),
        ),
      );
    createdWorkspaceId = SealantWorkspaceId.make(workspace.id);

    // Read .mend/mend.toml from the materialized read-only capture (falls back to recorded service).
    const tomlRead = yield* sealantProcesses
      .execSync(workspace.id, ["sh", "-c", WORKSPACE_MEND_TOML_SCRIPT, "mend", "/workspace/repo"])
      .pipe(
        asSealantUser(record.ownerUserId),
        Effect.flatMap((res) =>
          parseWorkspaceMendToml(
            { exitCode: res.exitCode ?? 1, stdout: res.stdout, stderr: res.stderr },
            "/workspace/repo",
          ),
        ),
        Effect.orElseSucceed(() => EMPTY_MEND_TOML),
      );
    const savedRecipes = yield* projectRecipes.listForProject(record.projectId);
    const declared = resolveDeclarations(tomlRead, savedRecipes);
    const recipe = declared.recipes.find(
      (r) =>
        r.name === record.serviceName &&
        r.shadowedBy === null &&
        r.command !== null &&
        r.browserScheme === "http",
    );

    const commandSpec =
      recipe !== undefined && recipe.command !== null
        ? {
            argv: ["sh", "-lc", recipe.command] as ReadonlyArray<string>,
            port: recipe.port,
            host: recipe.host,
            dial: previewDialOf(recipe.address),
          }
        : fallback !== null
          ? {
              argv: fallback.argv,
              port: fallback.port,
              host: fallback.host,
              dial: fallback.dial,
            }
          : null;

    if (commandSpec === null) {
      return yield* new ReadOnlyPreviewError({
        code: "no-preview-service",
        message: `No runnable HTTP preview command was found for '${record.serviceName}'.`,
      });
    }

    if (declared.setup !== null) {
      for (const setupCommand of declared.setup.run) {
        const res = yield* sealantProcesses
          .execSync(workspace.id, ["sh", "-lc", setupCommand], {
            cwd: "/workspace/repo",
          })
          .pipe(
            asSealantUser(record.ownerUserId),
            Effect.mapError(
              (err) =>
                new ReadOnlyPreviewError({
                  code: "launch-failed",
                  message: `Server preview setup failed: ${err.message}`,
                }),
            ),
          );
        if (res.exitCode !== 0) {
          return yield* new ReadOnlyPreviewError({
            code: "launch-failed",
            message: `Server preview setup command failed (exit ${String(res.exitCode ?? 1)}): ${res.stderr.trim() || setupCommand}`,
          });
        }
      }
    }

    const pty = yield* sealantProcesses
      .openSession(workspace.id, [...commandSpec.argv], {
        cwd: "/workspace/repo",
        cols: 120,
        rows: 36,
      })
      .pipe(
        asSealantUser(record.ownerUserId),
        Effect.mapError(
          (err) =>
            new ReadOnlyPreviewError({
              code: "launch-failed",
              message: `Could not start preview service '${record.serviceName}': ${err.message}`,
            }),
        ),
      );

    // Wait until the service answers on its declared port inside the read-only server workspace.
    const deadline = clock.currentTimeMillisUnsafe() + timing.readyTimeoutMs;
    let ready = false;
    while (clock.currentTimeMillisUnsafe() <= deadline) {
      const probe = yield* forwardAdapter
        .probe(portTarget(createdWorkspaceId, commandSpec.port), { purpose: "readiness" })
        .pipe(asSealantUser(record.ownerUserId));
      if (probe.kind === "ready") {
        ready = true;
        break;
      }
      const left = deadline - clock.currentTimeMillisUnsafe();
      if (left <= 0) break;
      yield* Effect.sleep(Duration.millis(Math.min(timing.readyPollMs, left)));
    }

    if (!ready) {
      return yield* new ReadOnlyPreviewError({
        code: "readiness-timeout",
        message: `Server preview '${record.serviceName}' did not answer on :${String(commandSpec.port)} within ${String(Math.round(timing.readyTimeoutMs / 1000))}s.`,
      });
    }

    return {
      launchId,
      executorScope,
      workspaceId: createdWorkspaceId,
      platformSessionId: pty.id,
      port: commandSpec.port,
      host: commandSpec.host,
      dial: commandSpec.dial,
      captureN: plannedHead?.n ?? head.n,
      captureId: plannedHead?.captureId ?? head.id,
    } satisfies ActiveLaunch;
  }).pipe(Effect.onError(() => cleanupOnFailure));
});

/**
 * Dedicated read-only server preview workspaces for paired-node (and server) worktrees (ADR 0030 §6,
 * SLNT-1586):
 * - Always launches on server compute (never a paired node) using `ReadOnlyPreviewScope`, so it
 *   materializes the worktree's head capture without ever acquiring or touching `worktree_leases`.
 * - Survives the paired PC sleeping, disconnecting, or shutting down.
 * - Zero-downtime debounced refresh when new `turn`, `checkpoint`, or `final` captures register.
 * - Automatically idles out after `timing.idleMs` of gateway inactivity.
 */
export class ReadOnlyPreviews extends Context.Service<ReadOnlyPreviews, ReadOnlyPreviewsShape>()(
  "@mend/sessions/engine/services-and-previews/ReadOnlyPreviews",
) {
  static readonly make: Effect.Effect<
    ReadOnlyPreviewsShape,
    never,
    | Scope.Scope
    | DeploymentConfig
    | CaptureRuntime
    | SessionChannelRegistry
    | SessionChannelTokensRepo
    | SealantWorkspaces
    | SealantProcesses
    | ForwardAdapter
    | ProjectsRepo
    | WorktreesRepo
    | PreviewsRepo
    | ServicesRepo
    | SessionProcessesRepo
    | ProjectServiceRecipesRepo
    | SessionListsRepo
    | ProjectEnvironmentRepo
    | OrganizationSettingsRepo
    | EventPublisher
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const clock = yield* Clock.Clock;
    const timing = yield* ReadOnlyPreviewTiming;
    const deployment = yield* DeploymentConfig;
    const capture = yield* CaptureRuntime;
    const registry = yield* SessionChannelRegistry;
    const channelTokens = yield* SessionChannelTokensRepo;
    const launchSockets = yield* LaunchExecutorSockets;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sealantProcesses = yield* SealantProcesses;
    const forwardAdapter = yield* ForwardAdapter;
    const projects = yield* ProjectsRepo;
    const worktrees = yield* WorktreesRepo;
    const previews = yield* PreviewsRepo;
    const services = yield* ServicesRepo;
    const processes = yield* SessionProcessesRepo;
    const projectRecipes = yield* ProjectServiceRecipesRepo;
    const sessionLists = yield* SessionListsRepo;
    const projectEnv = yield* ProjectEnvironmentRepo;
    const orgSettings = yield* OrganizationSettingsRepo;
    const events = yield* EventPublisher;

    const records = new Map<PreviewId, ReadOnlyPreviewRecord>();

    const nowDate = (): Date => new Date(clock.currentTimeMillisUnsafe());

    const publishWorktree = (projectId: ProjectId, worktreeId: WorktreeId) =>
      events
        .publish({ type: "worktree", projectId, worktreeId })
        .pipe(logFailure("read-only previews: failed to publish worktree event"), Effect.ignore);

    const tearDownLaunch = (
      record: ReadOnlyPreviewRecord,
      launch: {
        readonly launchId: string;
        readonly executorScope: string | null;
        readonly workspaceId: SealantWorkspaceId | null;
      },
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        record.captureApis.delete(launch.launchId);
        yield* channelTokens.revokeLaunch(launch.launchId).pipe(Effect.ignore);
        if (launch.workspaceId !== null) {
          yield* sealantWorkspaces
            .stopWorkspace(launch.workspaceId, { discardUnsaved: true })
            .pipe(asSealantUser(record.ownerUserId), Effect.ignore);
        }
        if (launchSockets !== null && launch.executorScope !== null) {
          yield* launchSockets.unbind(launch.executorScope).pipe(Effect.ignore);
        }
      });

    const bootDeps: BootDeps = {
      clock,
      timing,
      deployment,
      capture,
      channelTokens,
      launchSockets,
      sealantWorkspaces,
      sealantProcesses,
      forwardAdapter,
      projects,
      projectRecipes,
      projectEnv,
      orgSettings,
      tearDownLaunch,
    };

    const runRefreshLocked = (
      record: ReadOnlyPreviewRecord,
    ): Effect.Effect<ReadOnlyServerPreviewStatus, ReadOnlyPreviewError> =>
      record.lock.withPermit(
        Effect.gen(function* () {
          if (record.stopped || !capture.enabled) {
            return yield* new ReadOnlyPreviewError({
              code: "not-running",
              message: "Server preview is no longer active.",
            });
          }
          const head = (yield* capture.chains.headOf(record.worktreeId))?.head ?? null;
          if (head === null) {
            return yield* new ReadOnlyPreviewError({
              code: "no-capture",
              message: "No saved capture exists for this worktree.",
            });
          }
          if (record.active !== null && record.active.captureId === head.id) {
            return statusFromRecord(record);
          }

          const previous = record.active;
          record.state = previous === null ? "starting" : "refreshing";
          record.updatedAt = nowDate();
          record.error = null;
          yield* publishWorktree(record.projectId, record.worktreeId);

          const fallback = yield* findRecordedService(
            sessionLists,
            services,
            processes,
            record.worktreeId,
            record.serviceName,
          );
          const booted = yield* Effect.result(bootReadOnlyLaunch(bootDeps, record, fallback));
          if (Result.isFailure(booted)) {
            record.error = booted.failure.message;
            record.state = previous === null ? "failed" : "running";
            record.updatedAt = nowDate();
            yield* publishWorktree(record.projectId, record.worktreeId);
            return yield* booted.failure;
          }

          if (record.stopped) {
            yield* tearDownLaunch(record, booted.success);
            return yield* new ReadOnlyPreviewError({
              code: "not-running",
              message: "Server preview was stopped while refreshing.",
            });
          }

          record.active = booted.success;
          record.state = "running";
          record.revision += 1;
          record.updatedAt = nowDate();
          record.lastAdmittedAt = record.updatedAt;
          record.error = null;
          yield* publishWorktree(record.projectId, record.worktreeId);

          if (previous !== null) {
            yield* tearDownLaunch(record, previous);
          }
          return statusFromRecord(record);
        }),
      );

    const scheduleDebouncedRefresh = (record: ReadOnlyPreviewRecord): void => {
      if (record.stopped || !record.autoRefresh) return;
      if (record.pendingRefreshFiber !== null) {
        record.refreshQueued = true;
        return;
      }
      const effect = Effect.gen(function* () {
        yield* Effect.sleep(Duration.millis(timing.refreshDebounceMs));
        for (;;) {
          record.refreshQueued = false;
          if (record.stopped) return;
          yield* runRefreshLocked(record).pipe(
            logFailure("read-only previews: automatic capture refresh failed"),
            Effect.ignore,
          );
          if (!record.refreshQueued || record.stopped) return;
          yield* Effect.sleep(Duration.millis(timing.refreshDebounceMs));
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            record.pendingRefreshFiber = null;
          }),
        ),
        logFailure("read-only previews: debounced refresh loop failed"),
        Effect.forkIn(scope),
      );
      record.pendingRefreshFiber = Effect.runSync(effect);
    };

    const start: ReadOnlyPreviewsShape["start"] = Effect.fn("ReadOnlyPreviews.start")(function* (
      input: StartReadOnlyPreviewInput,
    ) {
      if (!capture.enabled || deployment.sessionEndpoint === undefined) {
        return yield* new ReadOnlyPreviewError({
          code: "capture-unavailable",
          message:
            "Server previews require capture mode and a session channel endpoint on this Mend server.",
        });
      }
      const worktree = yield* worktrees.byId(input.worktreeId).pipe(
        Effect.mapError(
          () =>
            new ReadOnlyPreviewError({
              code: "worktree-not-found",
              message: `Worktree '${input.worktreeId}' was not found.`,
            }),
        ),
      );
      const head = (yield* capture.chains.headOf(worktree.id))?.head ?? null;
      if (head === null) {
        return yield* new ReadOnlyPreviewError({
          code: "no-capture",
          message:
            "No saved capture exists yet for this worktree. Wait for the first capture or checkpoint before starting a server preview.",
        });
      }

      const fallback = yield* findRecordedService(
        sessionLists,
        services,
        processes,
        worktree.id,
        input.serviceName ?? null,
      );
      const savedRecipes = yield* projectRecipes.listForProject(worktree.projectId);
      const recipeCandidate = savedRecipes.find(
        (r) =>
          r.browserScheme === "http" &&
          r.command !== null &&
          (input.serviceName === undefined ||
            input.serviceName === null ||
            r.name === input.serviceName),
      );
      const existingPreviews = yield* previews
        .readForWorktree(worktree.id)
        .pipe(Effect.orElseSucceed(() => []));
      const serviceName =
        (input.serviceName !== undefined && input.serviceName !== null && input.serviceName !== ""
          ? input.serviceName
          : null) ??
        fallback?.name ??
        recipeCandidate?.name ??
        existingPreviews[0]?.preview.serviceName ??
        "web";

      const previewId = yield* previews.ensureNamed(worktree.id, serviceName).pipe(
        Effect.mapError(
          () =>
            new ReadOnlyPreviewError({
              code: "worktree-not-found",
              message: `Worktree '${worktree.id}' was not found.`,
            }),
        ),
      );

      let record = records.get(previewId);
      if (record !== undefined && !record.stopped) {
        if (input.autoRefresh !== undefined) record.autoRefresh = input.autoRefresh;
        if (record.state === "running" && record.active?.captureId === head.id) {
          record.lastAdmittedAt = nowDate();
          return statusFromRecord(record);
        }
        return yield* runRefreshLocked(record);
      }

      const now = nowDate();
      const channelSessionId = SessionId.make(`ro-preview-${previewId}`);
      const captureApis = new Map<string, SessionCaptureApi>();
      record = {
        previewId,
        projectId: worktree.projectId,
        worktreeId: worktree.id,
        serviceName,
        ownerUserId: input.ownerUserId,
        channelSessionId,
        syntheticServiceId: ServiceId.make(`ro-svc-${previewId}`),
        captureApis,
        lock: Semaphore.makeUnsafe(1),
        state: "starting",
        revision: 1,
        active: null,
        autoRefresh: input.autoRefresh ?? true,
        updatedAt: now,
        lastAdmittedAt: now,
        error: null,
        pendingRefreshFiber: null,
        refreshQueued: false,
        stopped: false,
      };
      records.set(previewId, record);
      registry.register(channelSessionId, buildReadOnlyChannelApi(channelSessionId, captureApis));

      const started = yield* Effect.result(runRefreshLocked(record));
      if (Result.isFailure(started)) {
        if (record.active === null) {
          record.stopped = true;
          records.delete(previewId);
          registry.unregister(channelSessionId);
          yield* publishWorktree(record.projectId, record.worktreeId);
        }
        return yield* started.failure;
      }
      return started.success;
    });

    const stop: ReadOnlyPreviewsShape["stop"] = Effect.fn("ReadOnlyPreviews.stop")(function* (
      previewId: PreviewId,
    ) {
      const record = records.get(previewId);
      if (record === undefined) return false;
      record.stopped = true;
      records.delete(previewId);
      const pending = record.pendingRefreshFiber;
      record.pendingRefreshFiber = null;
      if (pending !== null) {
        yield* Fiber.interrupt(pending).pipe(Effect.ignore);
      }
      yield* record.lock.withPermit(
        Effect.gen(function* () {
          const active = record.active;
          record.active = null;
          if (active !== null) {
            yield* tearDownLaunch(record, active);
          }
          registry.unregister(record.channelSessionId);
          yield* channelTokens.revoke(record.channelSessionId).pipe(Effect.ignore);
        }),
      );
      yield* publishWorktree(record.projectId, record.worktreeId);
      return true;
    });

    const findForWorktree = (
      worktreeId: WorktreeId,
      serviceName?: string | null,
    ): ReadOnlyPreviewRecord | undefined => {
      for (const record of records.values()) {
        if (record.worktreeId !== worktreeId || record.stopped) continue;
        if (
          serviceName !== undefined &&
          serviceName !== null &&
          serviceName !== "" &&
          record.serviceName !== serviceName
        ) {
          continue;
        }
        return record;
      }
      return undefined;
    };

    const refresh: ReadOnlyPreviewsShape["refresh"] = (previewId) =>
      Effect.suspend(() => {
        const record = records.get(previewId);
        if (record === undefined || record.stopped) {
          return Effect.fail(
            new ReadOnlyPreviewError({
              code: "not-running",
              message: "No active read-only server preview exists for this preview.",
            }),
          );
        }
        return runRefreshLocked(record);
      });

    const refreshForWorktree: ReadOnlyPreviewsShape["refreshForWorktree"] = (
      worktreeId,
      serviceName,
    ) =>
      Effect.suspend(() => {
        const record = findForWorktree(worktreeId, serviceName);
        if (record === undefined) {
          return Effect.fail(
            new ReadOnlyPreviewError({
              code: "not-running",
              message: "No active read-only server preview exists for this worktree.",
            }),
          );
        }
        return runRefreshLocked(record);
      });

    const stopForWorktree: ReadOnlyPreviewsShape["stopForWorktree"] = (worktreeId, serviceName) =>
      Effect.suspend(() => {
        const record = findForWorktree(worktreeId, serviceName);
        return record === undefined ? Effect.succeed(false) : stop(record.previewId);
      });

    const touchActivity: ReadOnlyPreviewsShape["touchActivity"] = (stamps) =>
      Effect.sync(() => {
        for (const [previewId, at] of stamps) {
          const record = records.get(previewId);
          if (record !== undefined && at.getTime() > record.lastAdmittedAt.getTime()) {
            record.lastAdmittedAt = at;
          }
        }
      });

    // Subscribe to capture registrations so a turn/checkpoint/final capture refreshes active
    // read-only server previews automatically (ADR 0030 §6, SLNT-1586).
    if (capture.enabled) {
      const unsubscribe = capture.channel.subscribeRegister((row: CaptureRow) => {
        if (!REFRESH_TRIGGER_KINDS.has(row.kind)) return;
        for (const record of records.values()) {
          if (record.stopped || record.worktreeId !== row.worktreeId || !record.autoRefresh) {
            continue;
          }
          if (
            record.active !== null &&
            record.active.captureN !== null &&
            row.n <= record.active.captureN
          ) {
            continue;
          }
          scheduleDebouncedRefresh(record);
        }
      });
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    }

    // Idle sweep: tear down read-only server previews left idle past `timing.idleMs`.
    yield* Effect.gen(function* () {
      const now = clock.currentTimeMillisUnsafe();
      for (const record of Array.from(records.values())) {
        if (record.stopped || record.state !== "running") continue;
        if (now - record.lastAdmittedAt.getTime() >= timing.idleMs) {
          yield* stop(record.previewId).pipe(Effect.ignore);
        }
      }
    }).pipe(
      Effect.repeat(Schedule.spaced(Duration.millis(timing.idleSweepMs))),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("read-only previews: idle sweep failed").pipe(
              Effect.annotateLogs({ cause: Cause.pretty(cause) }),
            ),
      ),
      Effect.forkScoped,
    );

    // Finalizer: stop every active read-only server preview workspace cleanly on process shutdown.
    yield* Effect.addFinalizer(() =>
      Effect.forEach(Array.from(records.keys()), (id) => stop(id).pipe(Effect.ignore), {
        concurrency: 4,
        discard: true,
      }),
    );

    return ReadOnlyPreviews.of({
      start,
      refresh,
      refreshForWorktree,
      stop,
      stopForWorktree,
      resolutionOf: (previewId) => {
        const record = records.get(previewId);
        return record === undefined ? null : resolutionFromRecord(record);
      },
      statusOf: (previewId) => {
        const record = records.get(previewId);
        return record === undefined || record.stopped ? null : statusFromRecord(record);
      },
      statusesForWorktree: (worktreeId) => {
        const out: Array<ReadOnlyServerPreviewStatus> = [];
        for (const record of records.values()) {
          if (record.worktreeId === worktreeId && !record.stopped) {
            out.push(statusFromRecord(record));
          }
        }
        return out;
      },
      touchActivity,
    });
  });

  static readonly layerNoDeps: Layer.Layer<
    ReadOnlyPreviews,
    never,
    | DeploymentConfig
    | CaptureRuntime
    | SessionChannelRegistry
    | SessionChannelTokensRepo
    | SealantWorkspaces
    | SealantProcesses
    | ForwardAdapter
    | ProjectsRepo
    | WorktreesRepo
    | PreviewsRepo
    | ServicesRepo
    | SessionProcessesRepo
    | ProjectServiceRecipesRepo
    | SessionListsRepo
    | ProjectEnvironmentRepo
    | OrganizationSettingsRepo
    | EventPublisher
  > = Layer.effect(this, this.make);

  static readonly layer: Layer.Layer<
    ReadOnlyPreviews,
    never,
    | DeploymentConfig
    | CaptureRuntime
    | SessionChannelRegistry
    | SessionChannelTokensRepo
    | SealantWorkspaces
    | SealantProcesses
    | ForwardAdapter
    | ProjectsRepo
    | WorktreesRepo
    | PreviewsRepo
    | ServicesRepo
    | SessionProcessesRepo
    | ProjectServiceRecipesRepo
    | SessionListsRepo
    | ProjectEnvironmentRepo
    | OrganizationSettingsRepo
    | EventPublisher
  > = this.layerNoDeps;
}

/** A no-op `ReadOnlyPreviews` layer for tests that do not exercise read-only server previews. */
export const readOnlyPreviewsOffLayer: Layer.Layer<ReadOnlyPreviews> = Layer.succeed(
  ReadOnlyPreviews,
  ReadOnlyPreviews.of({
    start: () =>
      Effect.fail(
        new ReadOnlyPreviewError({
          code: "capture-unavailable",
          message: "Read-only server previews are not enabled in this test environment.",
        }),
      ),
    refresh: () =>
      Effect.fail(
        new ReadOnlyPreviewError({
          code: "not-running",
          message: "No active read-only server preview.",
        }),
      ),
    refreshForWorktree: () =>
      Effect.fail(
        new ReadOnlyPreviewError({
          code: "not-running",
          message: "No active read-only server preview.",
        }),
      ),
    stop: () => Effect.succeed(false),
    stopForWorktree: () => Effect.succeed(false),
    resolutionOf: () => null,
    statusOf: () => null,
    statusesForWorktree: () => [],
    touchActivity: () => Effect.void,
  }),
);
