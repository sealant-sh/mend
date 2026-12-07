import * as crypto from "node:crypto";

import {
  EventPublisher,
  OrganizationSettingsRepo,
  PreviewsRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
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
  type Project,
  type ReadOnlyServerPreviewState,
  type ReadOnlyServerPreviewStatus,
  RECIPE_NAME,
  type ServiceHostPolicy,
  type SetupDeclaration,
  type Worktree,
  previewDialOf,
} from "@mend/domain/workbench";
import {
  asSealantUser,
  ForwardSessionOwner,
  SealantProcesses,
  SealantWorkspaceAccess,
  SealantWorkspaces,
} from "@mend/sealant";
import { DeploymentConfig, SecretCipher, sessionRuntimeOfferOf } from "@mend/store";
import { logFailure } from "@mend/telemetry";
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Result,
  Schedule,
  Schema,
  Scope,
  Semaphore,
} from "effect";

import {
  brokeredForLaunch,
  configuredPolicyMirrors,
  type BrokeredForLaunch,
} from "../../access-policy-enforcement.ts";
import {
  accessPolicyAdmissionRefusal,
  AccessPolicyStore,
  brokeredSecretsFor,
  deliverableSecrets,
  launchAccessPolicyOf,
  launchNeedsNetworkPolicy,
  networkPolicyFor,
  pinOrStandard,
  revocationsToCarry,
  type LaunchAccessPolicy,
} from "../../access-policy.ts";
import type { SessionCaptureApi } from "../../capture-channel.ts";
import { CaptureRuntime } from "../../capture-runtime.ts";
import {
  EXECUTOR_SOCKET_CHANNEL_URL,
  executorScopeOf,
  LaunchExecutorSockets,
} from "../../executor-sockets.ts";
import { ForwardAdapter, type ForwardTarget } from "../../forward.ts";
import { McpCallerUnavailableError } from "../../mend-mcp/caller.ts";
import {
  EMPTY_MEND_TOML,
  LEGACY_MEND_TOML,
  MEND_TOML,
  parseMendToml,
  resolveDeclarations,
} from "../../recipes.ts";
import { SessionChannelRegistry } from "../../session-channel.ts";
import { HelperRequestRefused, type SessionSocketApi } from "../../session-socket.ts";
import { WorktreeReads } from "../../worktree-reads.ts";
import { platformShape } from "../provisioning/workspace-inputs.ts";

/** Tunable timings for read-only server previews (overridden in tests for fast deterministic runs). */
export interface ReadOnlyPreviewTimingConfig {
  readonly refreshDebounceMs: number;
  readonly readyTimeoutMs: number;
  readonly readyPollMs: number;
  readonly livenessTimeoutMs: number;
  readonly drainGraceMs: number;
  readonly idleMs: number;
  readonly idleSweepMs: number;
  readonly workspaceTtl: string;
}

export const DEFAULT_READ_ONLY_PREVIEW_TIMING: ReadOnlyPreviewTimingConfig = {
  refreshDebounceMs: 2_000,
  readyTimeoutMs: 60_000,
  readyPollMs: 250,
  livenessTimeoutMs: 2_000,
  drainGraceMs: 15_000,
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
      "invalid-service-name",
      "no-preview-service",
      "policy-refused",
      "rate-limited",
      "launch-failed",
      "readiness-timeout",
      "not-running",
    ]),
    message: Schema.String,
    budget: Schema.optional(Schema.String),
    limit: Schema.optional(Schema.Int),
    retryAfterSeconds: Schema.optional(Schema.NullOr(Schema.Int)),
  },
) {}

/**
 * Per-account start budget (wired in `apps/api` to `Budgets.previewStarts` and
 * `Budgets.previewStartSlot` so read-only server previews share the 4/min and 4-in-flight limits
 * with request-triggered preview starts, including background auto-refresh).
 */
export interface ReadOnlyPreviewBudgetShape {
  readonly claim: (ownerUserId: string) => Effect.Effect<void, ReadOnlyPreviewError, Scope.Scope>;
}

const UNLIMITED_BUDGET: ReadOnlyPreviewBudgetShape = {
  claim: () => Effect.void,
};

export const ReadOnlyPreviewBudget: Context.Reference<ReadOnlyPreviewBudgetShape> =
  Context.Reference<ReadOnlyPreviewBudgetShape>(
    "@mend/sessions/engine/services-and-previews/ReadOnlyPreviewBudget",
    { defaultValue: () => UNLIMITED_BUDGET },
  );

export interface StartReadOnlyPreviewInput {
  readonly worktreeId: WorktreeId;
  readonly serviceName?: string | null;
  readonly ownerUserId: string;
  readonly autoRefresh?: boolean;
}

export interface ReadOnlyPreviewsShape {
  /**
   * Start (or return existing) dedicated read-only server preview for a worktree from its latest
   * capture on server compute without claiming or mutating `worktree_leases` (ADR 0030 §6).
   * Validates capture, service name, runnable command, Access policy, and budget synchronously,
   * then runs provisioning in the service scope so HTTP disconnects cannot interrupt boot.
   */
  readonly start: (
    input: StartReadOnlyPreviewInput,
  ) => Effect.Effect<ReadOnlyServerPreviewStatus, ReadOnlyPreviewError>;
  /** Zero-downtime refresh of a running read-only server preview to the worktree's latest capture. */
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
const MAX_MEND_TOML_BYTES = 256 * 1024;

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

interface DrainingLaunch {
  readonly launch: ActiveLaunch;
  readonly fiber: Fiber.Fiber<void>;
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
  readonly draining: Set<DrainingLaunch>;
  readonly lock: Semaphore.Semaphore;
  state: ReadOnlyServerPreviewState;
  revision: number;
  active: ActiveLaunch | null;
  autoRefresh: boolean;
  updatedAt: Date;
  lastAdmittedAt: Date;
  error: string | null;
  bootFiber: Fiber.Fiber<void> | null;
  pendingRefreshFiber: Fiber.Fiber<void> | null;
  refreshQueued: boolean;
  stopped: boolean;
}

interface ResolvedPreviewCommand {
  readonly serviceName: string;
  readonly argv: ReadonlyArray<string>;
  readonly port: number;
  readonly host: ServiceHostPolicy;
  readonly dial: PreviewDial;
  readonly setup: SetupDeclaration | null;
}

interface ResolvedAccessPolicyInputs {
  readonly launchPolicy: LaunchAccessPolicy;
  readonly brokered: BrokeredForLaunch;
  readonly networkPolicy: ReturnType<typeof networkPolicyFor> | null;
  readonly secretEnv: Record<string, string>;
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
  port: record.active?.port ?? null,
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

/** Exact same `ForwardTarget` shape used by `PreviewPools` so readiness matches serving. */
const forwardTargetOf = (
  workspaceId: SealantWorkspaceId,
  port: number,
  dial: PreviewDial,
  platformSessionId: string,
): ForwardTarget => ({
  workspaceId,
  port,
  binding:
    dial === "port-scoped"
      ? { kind: "port" }
      : { kind: "session", session: ForwardSessionOwner.make(platformSessionId) },
});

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
  for (const session of worktreeSessions) {
    const list = yield* services.listForSession(session.id);
    for (const svc of list) {
      if (svc.browserScheme !== "http") continue;
      if (requestedName !== null && svc.name !== requestedName) continue;
      const history = yield* processes.listForService(svc.id);
      const withCmd = history.find((p) => p.argv.length > 0);
      if (withCmd === undefined) continue;
      return {
        name: svc.name,
        port: svc.workspacePort,
        argv: withCmd.argv,
        host: svc.hostPolicy,
        dial: previewDialOf(svc.address),
      };
    }
  }
  return null;
});

const readWorktreeMendToml = Effect.fnUntraced(function* (
  worktreeReads: WorktreeReads["Service"],
  projectId: ProjectId,
  worktreeId: WorktreeId,
) {
  for (const candidate of [MEND_TOML, LEGACY_MEND_TOML] as const) {
    const read = yield* worktreeReads
      .readFile(projectId, worktreeId, candidate, null, MAX_MEND_TOML_BYTES)
      .pipe(Effect.orElseSucceed(() => null));
    if (read !== null && read.value !== null && !read.value.binary) {
      return yield* parseMendToml(new TextDecoder().decode(read.value.bytes), candidate).pipe(
        Effect.orElseSucceed(() => EMPTY_MEND_TOML),
      );
    }
  }
  return EMPTY_MEND_TOML;
});

interface PrecheckDeps {
  readonly worktreeReads: WorktreeReads["Service"];
  readonly projectRecipes: ProjectServiceRecipesRepo["Service"];
  readonly sessionLists: SessionListsRepo["Service"];
  readonly services: ServicesRepo["Service"];
  readonly processes: SessionProcessesRepo["Service"];
  readonly policyStore: AccessPolicyStore["Service"];
  readonly projectSecrets: ProjectSecretsRepo["Service"];
  readonly secretCipher: SecretCipher["Service"];
}

/**
 * Validates `requestedName` and resolves the runnable HTTP preview command directly from the
 * captured worktree's `.mend/mend.toml`, project recipes, or recorded services — BEFORE creating
 * a preview row or allocating a workspace.
 */
const resolvePreviewCommand = Effect.fnUntraced(function* (
  deps: PrecheckDeps,
  projectId: ProjectId,
  worktreeId: WorktreeId,
  rawRequestedName: string | null | undefined,
): Effect.fn.Return<ResolvedPreviewCommand, ReadOnlyPreviewError> {
  const requestedName =
    rawRequestedName !== undefined && rawRequestedName !== null && rawRequestedName !== ""
      ? rawRequestedName
      : null;
  if (requestedName !== null && !RECIPE_NAME.test(requestedName)) {
    return yield* new ReadOnlyPreviewError({
      code: "invalid-service-name",
      message: "Service names use lowercase letters, digits, and hyphens.",
    });
  }

  const toml = yield* readWorktreeMendToml(deps.worktreeReads, projectId, worktreeId);
  const savedRecipes = yield* deps.projectRecipes.listForProject(projectId);
  const declared = resolveDeclarations(toml, savedRecipes);

  const httpRecipes = declared.recipes.filter(
    (r) => r.shadowedBy === null && r.command !== null && r.browserScheme === "http",
  );
  const preferredName = requestedName ?? declared.preview?.service ?? httpRecipes[0]?.name ?? null;

  const matchedRecipe =
    preferredName === null ? undefined : httpRecipes.find((r) => r.name === preferredName);

  if (matchedRecipe !== undefined && matchedRecipe.command !== null) {
    return {
      serviceName: matchedRecipe.name,
      argv: ["sh", "-lc", matchedRecipe.command],
      port: matchedRecipe.port,
      host: matchedRecipe.host,
      dial: previewDialOf(matchedRecipe.address),
      setup: declared.setup,
    };
  }

  const fallback = yield* findRecordedService(
    deps.sessionLists,
    deps.services,
    deps.processes,
    worktreeId,
    requestedName,
  );
  if (fallback !== null) {
    return {
      serviceName: fallback.name,
      argv: fallback.argv,
      port: fallback.port,
      host: fallback.host,
      dial: fallback.dial,
      setup: declared.setup,
    };
  }

  return yield* new ReadOnlyPreviewError({
    code: "no-preview-service",
    message:
      requestedName !== null
        ? `${requestedName} has no command to run. Declare one in .mend/mend.toml.`
        : "No web service is declared for this worktree. Add one in .mend/mend.toml.",
  });
});

/**
 * Enforces the worktree's pinned Access policy and organization host revocations (identical rules
 * to `workspace-launch-inputs.ts:418-455`) before any workspace is allocated.
 */
const resolveReadOnlyAccessPolicy = Effect.fnUntraced(function* (
  deps: PrecheckDeps,
  project: Project,
  worktree: Worktree,
  workspaceImage: Parameters<typeof workspaceImagePackages>[0],
  serverRuntime: SessionRuntime | undefined,
): Effect.fn.Return<ResolvedAccessPolicyInputs, ReadOnlyPreviewError> {
  const revocations = yield* deps.policyStore.revocationsForProject(project.id);
  const launchPolicy = launchAccessPolicyOf(pinOrStandard(worktree.accessPolicy), revocations);
  const sealedSecrets = yield* deps.projectSecrets.sealedForLaunch(project.id).pipe(
    Effect.mapError(
      () =>
        new ReadOnlyPreviewError({
          code: "launch-failed",
          message: "Mend couldn't read this project's secrets. Try again.",
        }),
    ),
  );
  const deliverable = deliverableSecrets(sealedSecrets.secrets, launchPolicy);
  const brokeredNames = deliverable.brokered.map((secret) => secret.name);
  const admissionRefusal = accessPolicyAdmissionRefusal({
    rules: launchPolicy.rules,
    runtime: serverRuntime ?? null,
    dockerInside: workspaceImage.services.docker,
    brokeredCount: brokeredNames.length,
    brokeredNames,
    revokesHosts: launchPolicy.revokedAll || launchPolicy.revokedHosts.length > 0,
    pairedNode: null,
  });
  if (admissionRefusal !== null) {
    return yield* new ReadOnlyPreviewError({
      code: "policy-refused",
      message: admissionRefusal,
    });
  }

  const brokered = yield* brokeredForLaunch(
    deliverable.brokered,
    launchPolicy,
    deps.secretCipher.decrypt,
  ).pipe(
    Effect.mapError(
      () =>
        new ReadOnlyPreviewError({
          code: "launch-failed",
          message: "Mend couldn't prepare this project's secrets for the server preview.",
        }),
    ),
  );
  const networkPolicy = launchNeedsNetworkPolicy(launchPolicy, brokered.secrets.length)
    ? networkPolicyFor({
        policy: launchPolicy,
        autoHosts: [],
        mirrors: yield* configuredPolicyMirrors,
        brokered: brokered.secrets,
      })
    : null;
  const decrypted = yield* Effect.forEach(deliverable.direct, (secret) =>
    deps.secretCipher.decrypt(secret.sealedValue).pipe(
      Effect.map((value) => [secret.name, value] as const),
      Effect.mapError(
        () =>
          new ReadOnlyPreviewError({
            code: "launch-failed",
            message: `Mend couldn't decrypt secret ${secret.name} for the server preview.`,
          }),
      ),
    ),
  );
  return {
    launchPolicy,
    brokered,
    networkPolicy,
    secretEnv: Object.fromEntries(decrypted),
  };
});

interface BootDeps extends PrecheckDeps {
  readonly clock: Clock.Clock;
  readonly timing: ReadOnlyPreviewTimingConfig;
  readonly budget: ReadOnlyPreviewBudgetShape;
  readonly deployment: DeploymentConfig["Service"];
  readonly capture: CaptureRuntime["Service"];
  readonly channelTokens: SessionChannelTokensRepo["Service"];
  readonly launchSockets: Context.Service.Shape<typeof LaunchExecutorSockets>;
  readonly sealantWorkspaces: SealantWorkspaces["Service"];
  readonly sealantWorkspaceAccess: SealantWorkspaceAccess["Service"];
  readonly sealantProcesses: SealantProcesses["Service"];
  readonly forwardAdapter: ForwardAdapter["Service"];
  readonly projects: ProjectsRepo["Service"];
  readonly worktrees: WorktreesRepo["Service"];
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
  options: { readonly preclaimedBudget: boolean },
) {
  const {
    clock,
    timing,
    budget,
    deployment,
    capture,
    channelTokens,
    launchSockets,
    sealantWorkspaces,
    sealantWorkspaceAccess,
    sealantProcesses,
    forwardAdapter,
    projects,
    worktrees,
    projectEnv,
    orgSettings,
    tearDownLaunch,
  } = deps;
  if (!capture.enabled || deployment.sessionEndpoint === undefined) {
    return yield* new ReadOnlyPreviewError({
      code: "capture-unavailable",
      message: "Server previews aren't available on this Mend server.",
    });
  }
  const [project, worktree] = yield* Effect.all([
    projects.byId(record.projectId).pipe(
      Effect.mapError(
        () =>
          new ReadOnlyPreviewError({
            code: "project-not-found",
            message: "This project could not be found.",
          }),
      ),
    ),
    worktrees.byId(record.worktreeId).pipe(
      Effect.mapError(
        () =>
          new ReadOnlyPreviewError({
            code: "worktree-not-found",
            message: "This worktree could not be found.",
          }),
      ),
    ),
  ]);
  const head = (yield* capture.chains.headOf(record.worktreeId))?.head ?? null;
  if (head === null) {
    return yield* new ReadOnlyPreviewError({
      code: "no-capture",
      message:
        "No saved capture exists yet for this worktree. Wait for a turn or checkpoint to save before starting a server preview.",
    });
  }

  const commandSpec = yield* resolvePreviewCommand(
    deps,
    record.projectId,
    record.worktreeId,
    record.serviceName,
  );
  const orgDefaults = yield* orgSettings.get(project.organizationId);
  const workspaceImage = orgImage(project, orgDefaults);
  const serverRuntime = pickServerRuntime(deployment);
  const accessPolicy = yield* resolveReadOnlyAccessPolicy(
    deps,
    project,
    worktree,
    workspaceImage,
    serverRuntime,
  );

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

  const scopeRuntime = serverRuntime ?? "docker";
  const executorScope =
    launchSockets !== null && (scopeRuntime === "docker" || scopeRuntime === "host-vm")
      ? executorScopeOf(launchId)
      : null;

  let createStarted = false;
  let createdWorkspaceId: SealantWorkspaceId | null = null;
  const cleanupOnFailure = Effect.gen(function* () {
    if (createdWorkspaceId === null && createStarted) {
      const fenced = yield* sealantWorkspaces.fenceWorkspaceCreate(launchId).pipe(
        asSealantUser(record.ownerUserId),
        logFailure("read-only previews: fencing interrupted create failed", { launchId }),
        Effect.orElseSucceed(() => null),
      );
      if (fenced !== null && fenced.kind === "found") {
        createdWorkspaceId = SealantWorkspaceId.make(fenced.workspaceId);
      }
    }
    yield* tearDownLaunch(record, { launchId, executorScope, workspaceId: createdWorkspaceId });
  });

  return yield* Effect.scoped(
    Effect.gen(function* () {
      if (!options.preclaimedBudget) {
        yield* budget.claim(record.ownerUserId);
      }
      if (launchSockets !== null && executorScope !== null) {
        yield* launchSockets.bind({ scope: executorScope, launchId, mode: "normal" }).pipe(
          Effect.mapError(
            () =>
              new ReadOnlyPreviewError({
                code: "launch-failed",
                message: "Mend couldn't prepare the server preview channel. Try again.",
              }),
          ),
        );
      }

      const token = yield* channelTokens.issue(record.channelSessionId, launchId);
      const envSnap = yield* projectEnv
        .snapshot(record.projectId)
        .pipe(Effect.orElseSucceed(() => ({ revision: 0, variables: [] })));
      const overSocket = executorScope !== null;
      const stated = deployment.executorTransport;
      const transport = {
        ...(overSocket || stated?.plaintext ? { plaintext: true } : {}),
        ...(stated?.channelCaPem === undefined ? {} : { channelCaPem: stated.channelCaPem }),
        ...(stated?.objectCaPem === undefined ? {} : { objectCaPem: stated.objectCaPem }),
      };

      createStarted = true;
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
            ...(Object.keys(accessPolicy.secretEnv).length === 0
              ? {}
              : { secretEnv: accessPolicy.secretEnv }),
            ...(accessPolicy.networkPolicy === null
              ? {}
              : { networkPolicy: accessPolicy.networkPolicy }),
            ...(accessPolicy.brokered.secrets.length === 0
              ? {}
              : {
                  brokeredSecrets: brokeredSecretsFor(accessPolicy.brokered.secrets),
                  brokeredSecretValues: accessPolicy.brokered.values,
                }),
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
          (workspaceId) =>
            Effect.sync(() => {
              createdWorkspaceId = SealantWorkspaceId.make(workspaceId);
            }),
        )
        .pipe(
          asSealantUser(record.ownerUserId),
          Effect.tapError((err) =>
            Effect.logWarning("read-only previews: createWorkspace failed").pipe(
              Effect.annotateLogs({ previewId: record.previewId, launchId, cause: err.message }),
            ),
          ),
          Effect.mapError(
            () =>
              new ReadOnlyPreviewError({
                code: "launch-failed",
                message: "Mend couldn't start the server preview workspace. Try again.",
              }),
          ),
        );
      createdWorkspaceId = SealantWorkspaceId.make(workspace.id);

      // Push organization host revocations immediately after create, before any setup or service runs.
      const carried = revocationsToCarry(accessPolicy.launchPolicy);
      if (carried !== null) {
        const revoked = yield* sealantWorkspaceAccess
          .revokeAccess(workspace.id, carried)
          .pipe(asSealantUser(record.ownerUserId), Effect.result);
        if (Result.isFailure(revoked) || revoked.success.enforcement === "next-start") {
          return yield* new ReadOnlyPreviewError({
            code: "policy-refused",
            message:
              "Mend couldn't apply this organization's revoked hosts to the server preview workspace.",
          });
        }
      }

      if (commandSpec.setup !== null) {
        for (const setupCommand of commandSpec.setup.run) {
          const res = yield* sealantProcesses
            .execSync(workspace.id, ["sh", "-lc", setupCommand], {
              cwd: "/workspace/repo",
            })
            .pipe(
              asSealantUser(record.ownerUserId),
              Effect.tapError((err) =>
                Effect.logWarning("read-only previews: setup command failed").pipe(
                  Effect.annotateLogs({ previewId: record.previewId, cause: err.message }),
                ),
              ),
              Effect.mapError(
                () =>
                  new ReadOnlyPreviewError({
                    code: "launch-failed",
                    message: "Setup failed while starting the server preview.",
                  }),
              ),
            );
          if (res.exitCode !== 0) {
            return yield* new ReadOnlyPreviewError({
              code: "launch-failed",
              message: `Setup exited with code ${String(res.exitCode ?? 1)} while starting ${record.serviceName}.`,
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
          Effect.tapError((err) =>
            Effect.logWarning("read-only previews: openSession failed").pipe(
              Effect.annotateLogs({ previewId: record.previewId, cause: err.message }),
            ),
          ),
          Effect.mapError(
            () =>
              new ReadOnlyPreviewError({
                code: "launch-failed",
                message: `Mend couldn't start ${record.serviceName} in the server preview. Try again.`,
              }),
          ),
        );

      // Probe the exact gateway target (session-bound PTY or port-scoped) so a conflicting listener
      // can never satisfy readiness and displace a healthy preview.
      const readyTarget = forwardTargetOf(
        createdWorkspaceId,
        commandSpec.port,
        commandSpec.dial,
        pty.id,
      );
      const deadline = clock.currentTimeMillisUnsafe() + timing.readyTimeoutMs;
      let ready = false;
      while (clock.currentTimeMillisUnsafe() <= deadline) {
        const probe = yield* forwardAdapter
          .probe(readyTarget, { purpose: "readiness" })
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
          message: `${record.serviceName} didn't answer on :${String(commandSpec.port)} in time.`,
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
    }),
  ).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? cleanupOnFailure : Effect.void)));
});

/**
 * Dedicated read-only server preview workspaces for paired-node (and server) worktrees (ADR 0030 §6,
 * SLNT-1586):
 * - Launches strictly on server compute (never a paired node) using `ReadOnlyPreviewScope`, so it
 *   materializes the worktree's head capture without ever acquiring or touching `worktree_leases`.
 * - Enforces the worktree's Access policy, host revocations, and per-account preview start budgets.
 * - Survives the paired PC sleeping, disconnecting, or shutting down.
 * - Zero-downtime debounced refresh with bounded grace drain when new captures register.
 * - Automatically idles out after `timing.idleMs` of real viewer inactivity.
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
    | SealantWorkspaceAccess
    | SealantProcesses
    | ForwardAdapter
    | ProjectsRepo
    | WorktreesRepo
    | WorktreeReads
    | PreviewsRepo
    | ServicesRepo
    | SessionProcessesRepo
    | ProjectServiceRecipesRepo
    | SessionListsRepo
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | SecretCipher
    | AccessPolicyStore
    | OrganizationSettingsRepo
    | EventPublisher
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const clock = yield* Clock.Clock;
    const timing = yield* ReadOnlyPreviewTiming;
    const budget = yield* ReadOnlyPreviewBudget;
    const deployment = yield* DeploymentConfig;
    const capture = yield* CaptureRuntime;
    const registry = yield* SessionChannelRegistry;
    const channelTokens = yield* SessionChannelTokensRepo;
    const launchSockets = yield* LaunchExecutorSockets;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sealantWorkspaceAccess = yield* SealantWorkspaceAccess;
    const sealantProcesses = yield* SealantProcesses;
    const forwardAdapter = yield* ForwardAdapter;
    const projects = yield* ProjectsRepo;
    const worktrees = yield* WorktreesRepo;
    const worktreeReads = yield* WorktreeReads;
    const previews = yield* PreviewsRepo;
    const services = yield* ServicesRepo;
    const processes = yield* SessionProcessesRepo;
    const projectRecipes = yield* ProjectServiceRecipesRepo;
    const sessionLists = yield* SessionListsRepo;
    const projectEnv = yield* ProjectEnvironmentRepo;
    const projectSecrets = yield* ProjectSecretsRepo;
    const secretCipher = yield* SecretCipher;
    const policyStore = yield* AccessPolicyStore;
    const orgSettings = yield* OrganizationSettingsRepo;
    const events = yield* EventPublisher;
    const runSync = Effect.runSyncWith(yield* Effect.context());

    const records = new Map<PreviewId, ReadOnlyPreviewRecord>();
    const nowDate = (): Date => new Date(clock.currentTimeMillisUnsafe());

    const publishWorktree = (projectId: ProjectId, worktreeId: WorktreeId) =>
      events
        .publish({ type: "worktree", projectId, worktreeId })
        .pipe(logFailure("read-only previews: failed to publish worktree event"), Effect.ignore);

    const stopWorkspaceReliably = (ownerUserId: string, workspaceId: SealantWorkspaceId) =>
      Effect.gen(function* () {
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const stopped = yield* sealantWorkspaces
            .stopWorkspace(workspaceId, { discardUnsaved: true })
            .pipe(asSealantUser(ownerUserId), Effect.result);
          if (Result.isSuccess(stopped) && stopped.success.state === "stopped") return;
          const detail = Result.isFailure(stopped)
            ? stopped.failure.message
            : `non-terminal stop state '${stopped.success.state}'`;
          yield* Effect.logWarning(
            "read-only previews: workspace teardown did not confirm stop",
          ).pipe(Effect.annotateLogs({ workspaceId, attempt, detail }));
          if (attempt < 2) yield* Effect.sleep(Duration.millis(500));
        }
      });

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
        yield* channelTokens
          .revokeLaunch(launch.launchId)
          .pipe(logFailure("read-only previews: revokeLaunch failed"), Effect.ignore);
        if (launch.workspaceId !== null) {
          yield* stopWorkspaceReliably(record.ownerUserId, launch.workspaceId);
        }
        if (launchSockets !== null && launch.executorScope !== null) {
          yield* launchSockets
            .unbind(launch.executorScope)
            .pipe(logFailure("read-only previews: unbind executor socket failed"), Effect.ignore);
        }
      });

    const probeActiveLaunch = (record: ReadOnlyPreviewRecord, launch: ActiveLaunch) =>
      forwardAdapter
        .probe(
          forwardTargetOf(launch.workspaceId, launch.port, launch.dial, launch.platformSessionId),
          { purpose: "readiness", timeoutMs: timing.livenessTimeoutMs },
        )
        .pipe(
          asSealantUser(record.ownerUserId),
          Effect.map((reading) => reading.kind === "ready"),
          Effect.orElseSucceed(() => false),
        );

    const scheduleGraceDrain = (record: ReadOnlyPreviewRecord, previous: ActiveLaunch) =>
      Effect.gen(function* () {
        if (timing.drainGraceMs <= 0) {
          yield* tearDownLaunch(record, previous);
          return;
        }
        let entry: DrainingLaunch | null = null;
        const fiber = yield* Effect.sleep(Duration.millis(timing.drainGraceMs)).pipe(
          Effect.andThen(tearDownLaunch(record, previous)),
          Effect.ensuring(
            Effect.sync(() => {
              if (entry !== null) record.draining.delete(entry);
            }),
          ),
          logFailure("read-only previews: grace drain teardown failed"),
          Effect.forkIn(scope),
        );
        entry = { launch: previous, fiber };
        record.draining.add(entry);
      });

    const bootDeps: BootDeps = {
      clock,
      timing,
      budget,
      deployment,
      capture,
      channelTokens,
      launchSockets,
      sealantWorkspaces,
      sealantWorkspaceAccess,
      sealantProcesses,
      forwardAdapter,
      projects,
      worktrees,
      worktreeReads,
      projectRecipes,
      sessionLists,
      services,
      processes,
      policyStore,
      projectSecrets,
      secretCipher,
      projectEnv,
      orgSettings,
      tearDownLaunch,
    };

    const runRefreshLocked = (
      record: ReadOnlyPreviewRecord,
      options: {
        readonly source: "viewer" | "auto";
        readonly force: boolean;
        readonly preclaimedBudget: boolean;
      },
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
          if (record.active !== null && record.active.captureId === head.id && !options.force) {
            if (yield* probeActiveLaunch(record, record.active)) {
              if (options.source === "viewer") record.lastAdmittedAt = nowDate();
              return statusFromRecord(record);
            }
          }

          const previous = record.active;
          record.state = previous === null ? "starting" : "refreshing";
          record.updatedAt = nowDate();
          record.error = null;
          yield* publishWorktree(record.projectId, record.worktreeId);

          const booted = yield* Effect.result(
            bootReadOnlyLaunch(bootDeps, record, { preclaimedBudget: options.preclaimedBudget }),
          );
          if (Result.isFailure(booted)) {
            record.error = booted.failure.message;
            record.state = previous === null ? "failed" : "running";
            record.updatedAt = nowDate();
            if (previous === null) {
              registry.unregister(record.channelSessionId);
              yield* channelTokens
                .revoke(record.channelSessionId)
                .pipe(logFailure("read-only previews: revoke failed"), Effect.ignore);
            }
            yield* publishWorktree(record.projectId, record.worktreeId);
            return yield* booted.failure;
          }

          if (record.stopped) {
            yield* tearDownLaunch(record, booted.success);
            return yield* new ReadOnlyPreviewError({
              code: "not-running",
              message: "Server preview was stopped while starting.",
            });
          }

          record.active = booted.success;
          record.state = "running";
          record.revision += 1;
          record.updatedAt = nowDate();
          if (options.source === "viewer") {
            record.lastAdmittedAt = record.updatedAt;
          }
          record.error = null;
          yield* publishWorktree(record.projectId, record.worktreeId);

          if (previous !== null) {
            yield* scheduleGraceDrain(record, previous);
          }
          return statusFromRecord(record);
        }),
      );

    const launchInScope = (
      record: ReadOnlyPreviewRecord,
      slotScope: Scope.Closeable,
      options: { readonly source: "viewer" | "auto"; readonly force: boolean },
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const fiber = yield* runRefreshLocked(record, {
          source: options.source,
          force: options.force,
          preclaimedBudget: true,
        }).pipe(
          Effect.ensuring(
            Scope.close(slotScope, Exit.void).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  if (record.bootFiber === fiber) record.bootFiber = null;
                }),
              ),
            ),
          ),
          Effect.ignore,
          Effect.forkIn(scope),
        );
        record.bootFiber = fiber;
      });

    const scheduleDebouncedRefresh = (record: ReadOnlyPreviewRecord): void => {
      if (record.stopped || !record.autoRefresh) return;
      if (record.pendingRefreshFiber !== null) {
        record.refreshQueued = true;
        return;
      }
      const loop = Effect.gen(function* () {
        yield* Effect.sleep(Duration.millis(timing.refreshDebounceMs));
        for (;;) {
          record.refreshQueued = false;
          if (record.stopped) return;
          yield* runRefreshLocked(record, {
            source: "auto",
            force: false,
            preclaimedBudget: false,
          }).pipe(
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
      record.pendingRefreshFiber = runSync(loop);
    };

    const claimBudgetSlot = (ownerUserId: string) =>
      Effect.gen(function* () {
        const slotScope = yield* Scope.make();
        const claimed = yield* budget
          .claim(ownerUserId)
          .pipe(Scope.provide(slotScope), Effect.result);
        if (Result.isFailure(claimed)) {
          yield* Scope.close(slotScope, Exit.void);
          return yield* claimed.failure;
        }
        return slotScope;
      });

    const stop: ReadOnlyPreviewsShape["stop"] = Effect.fn("ReadOnlyPreviews.stop")(function* (
      previewId: PreviewId,
    ) {
      const record = records.get(previewId);
      if (record === undefined) return false;
      record.stopped = true;
      if (records.get(previewId) === record) records.delete(previewId);
      const pending = record.pendingRefreshFiber;
      record.pendingRefreshFiber = null;
      if (pending !== null) yield* Fiber.interrupt(pending).pipe(Effect.ignore);
      const boot = record.bootFiber;
      record.bootFiber = null;
      if (boot !== null) yield* Fiber.interrupt(boot).pipe(Effect.ignore);
      const drains = Array.from(record.draining);
      record.draining.clear();
      for (const entry of drains) {
        yield* Fiber.interrupt(entry.fiber).pipe(Effect.ignore);
      }
      yield* record.lock.withPermit(
        Effect.gen(function* () {
          const active = record.active;
          record.active = null;
          if (active !== null) yield* tearDownLaunch(record, active);
          for (const entry of drains) yield* tearDownLaunch(record, entry.launch);
          registry.unregister(record.channelSessionId);
          yield* channelTokens
            .revoke(record.channelSessionId)
            .pipe(logFailure("read-only previews: revoke on stop failed"), Effect.ignore);
        }),
      );
      yield* publishWorktree(record.projectId, record.worktreeId);
      return true;
    });

    const start: ReadOnlyPreviewsShape["start"] = Effect.fn("ReadOnlyPreviews.start")(function* (
      input: StartReadOnlyPreviewInput,
    ) {
      if (!capture.enabled || deployment.sessionEndpoint === undefined) {
        return yield* new ReadOnlyPreviewError({
          code: "capture-unavailable",
          message: "Server previews aren't available on this Mend server.",
        });
      }
      const worktree = yield* worktrees.byId(input.worktreeId).pipe(
        Effect.mapError(
          () =>
            new ReadOnlyPreviewError({
              code: "worktree-not-found",
              message: "This worktree could not be found.",
            }),
        ),
      );
      const project = yield* projects.byId(worktree.projectId).pipe(
        Effect.mapError(
          () =>
            new ReadOnlyPreviewError({
              code: "project-not-found",
              message: "This project could not be found.",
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

      // Validate serviceName, runnable HTTP service, and Access policy BEFORE allocating any
      // preview row or workspace.
      const command = yield* resolvePreviewCommand(
        bootDeps,
        worktree.projectId,
        worktree.id,
        input.serviceName,
      );
      const orgDefaults = yield* orgSettings.get(project.organizationId);
      yield* resolveReadOnlyAccessPolicy(
        bootDeps,
        project,
        worktree,
        orgImage(project, orgDefaults),
        pickServerRuntime(deployment),
      );

      const previewId = yield* previews.ensureNamed(worktree.id, command.serviceName).pipe(
        Effect.mapError(
          () =>
            new ReadOnlyPreviewError({
              code: "worktree-not-found",
              message: "This worktree could not be found.",
            }),
        ),
      );

      const existing = records.get(previewId);
      if (existing !== undefined && !existing.stopped && existing.state !== "failed") {
        if (input.autoRefresh !== undefined) existing.autoRefresh = input.autoRefresh;
        existing.lastAdmittedAt = nowDate();
        if (existing.state === "starting" || existing.state === "refreshing") {
          return statusFromRecord(existing);
        }
        if (existing.active !== null && existing.active.captureId === head.id) {
          if (yield* probeActiveLaunch(existing, existing.active)) {
            return statusFromRecord(existing);
          }
        }
        const slotScope = yield* claimBudgetSlot(input.ownerUserId);
        existing.state = "refreshing";
        existing.updatedAt = nowDate();
        existing.error = null;
        yield* publishWorktree(existing.projectId, existing.worktreeId);
        yield* launchInScope(existing, slotScope, { source: "viewer", force: true });
        return statusFromRecord(existing);
      }
      if (existing !== undefined) {
        yield* stop(previewId);
      }

      const slotScope = yield* claimBudgetSlot(input.ownerUserId);
      const now = nowDate();
      // Distinct per-incarnation channelSessionId prevents a stopping incarnation's cleanup from
      // unregistering or revoking a newly started replacement.
      const channelSessionId = SessionId.make(
        `ro-preview-${previewId}-${crypto.randomUUID().slice(0, 8)}`,
      );
      const captureApis = new Map<string, SessionCaptureApi>();
      const record: ReadOnlyPreviewRecord = {
        previewId,
        projectId: worktree.projectId,
        worktreeId: worktree.id,
        serviceName: command.serviceName,
        ownerUserId: input.ownerUserId,
        channelSessionId,
        syntheticServiceId: ServiceId.make(`ro-svc-${previewId}`),
        captureApis,
        draining: new Set(),
        lock: Semaphore.makeUnsafe(1),
        state: "starting",
        revision: 1,
        active: null,
        autoRefresh: input.autoRefresh ?? true,
        updatedAt: now,
        lastAdmittedAt: now,
        error: null,
        bootFiber: null,
        pendingRefreshFiber: null,
        refreshQueued: false,
        stopped: false,
      };
      records.set(previewId, record);
      registry.register(channelSessionId, buildReadOnlyChannelApi(channelSessionId, captureApis));
      yield* publishWorktree(record.projectId, record.worktreeId);
      yield* launchInScope(record, slotScope, { source: "viewer", force: true });
      return statusFromRecord(record);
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

    const triggerViewerRefresh = (
      record: ReadOnlyPreviewRecord | undefined,
      missingMessage: string,
    ): Effect.Effect<ReadOnlyServerPreviewStatus, ReadOnlyPreviewError> =>
      Effect.gen(function* () {
        if (record === undefined || record.stopped) {
          return yield* new ReadOnlyPreviewError({
            code: "not-running",
            message: missingMessage,
          });
        }
        record.lastAdmittedAt = nowDate();
        if (record.state === "starting" || record.state === "refreshing") {
          return statusFromRecord(record);
        }
        const slotScope = yield* claimBudgetSlot(record.ownerUserId);
        record.state = record.active === null ? "starting" : "refreshing";
        record.updatedAt = nowDate();
        record.error = null;
        yield* publishWorktree(record.projectId, record.worktreeId);
        yield* launchInScope(record, slotScope, { source: "viewer", force: true });
        return statusFromRecord(record);
      });

    const refresh: ReadOnlyPreviewsShape["refresh"] = (previewId) =>
      triggerViewerRefresh(
        records.get(previewId),
        "No active read-only server preview exists for this preview.",
      );

    const refreshForWorktree: ReadOnlyPreviewsShape["refreshForWorktree"] = (
      worktreeId,
      serviceName,
    ) =>
      triggerViewerRefresh(
        findForWorktree(worktreeId, serviceName),
        "No active read-only server preview exists for this worktree.",
      );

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

  static readonly layer: Layer.Layer<
    ReadOnlyPreviews,
    never,
    | DeploymentConfig
    | CaptureRuntime
    | SessionChannelRegistry
    | SessionChannelTokensRepo
    | SealantWorkspaces
    | SealantWorkspaceAccess
    | SealantProcesses
    | ForwardAdapter
    | ProjectsRepo
    | WorktreesRepo
    | WorktreeReads
    | PreviewsRepo
    | ServicesRepo
    | SessionProcessesRepo
    | ProjectServiceRecipesRepo
    | SessionListsRepo
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | SecretCipher
    | AccessPolicyStore
    | OrganizationSettingsRepo
    | EventPublisher
  > = Layer.effect(this, this.make);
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
