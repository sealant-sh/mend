import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  UserGitAuthorRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  ServiceObservationsRepo,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  InstanceRolesRepo,
  HotWorkspacesRepo,
  SetupRunsRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
  ScreensRepo,
  ImportedConversationsRepo,
  ReferencesRepo,
  ProjectMountsRepo,
  ProjectLinksRepo,
  SessionRepositoriesRepo,
  FoldersRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  ProjectServiceRecipesRepo,
  SessionGitOpsRepo,
  SessionNotFoundError,
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  PreviewsRepo,
  ExecutorRetirementsRepo,
  SharedConversationsRepo,
  LinuxIdentitiesRepo,
  AgentMemoryHomesRepo,
  SessionRollbacksRepo,
  CaptureRetentionRepo,
  SessionListsRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionCaptureObservationsRepo,
  SessionRecoveryReadsRepo,
  SessionControlEventsRepo,
} from "@mend/db";
import {
  SessionRunsRepo,
  SessionsRepo,
  SessionLaunchRecordsRepo,
  SessionLifecycleRepo,
  SessionExecutorsRepo,
  PreviewControlsRepo,
  WorktreesRepo,
  ProjectRepositories,
  ProjectsRepo,
  HarnessLayoutsRepo,
  type OrganizationsRepo,
  type SessionHistoryRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  CheckpointsRepo,
  SessionProcessesRepo,
  type EventPublisher,
} from "@mend/db";
import { SessionId, type SealantRunId, type SealantWorkspaceId } from "@mend/domain";
import {
  isCloudPlacementTarget,
  isHardwarePlacementTarget,
  type ServiceStartCause,
  type Worktree,
  type Project,
  type SessionOrigin,
  type SessionPurpose,
  type ComputePlacementTarget,
  SessionHistoryRefusedError,
  type Session,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  asSealantUser,
  PersonLayoutPlatform,
  type WorkspaceRef,
  type SealantPlatformServices,
  SealantWorkspaces,
} from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { GitError } from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Option, Cause, Context, Layer } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../capture-runtime.ts";
import type { DotfilesCloner } from "../dotfiles.ts";
import type { ForwardAdapter } from "../forward.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../host-user-namespaces.ts";
import type { ProtocolHost } from "../protocol-host.ts";
import type { ProtocolTurns } from "../protocol-host/turns.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import type { ServiceHost } from "../service-host.ts";
import type { PreviewUrls } from "../service-launch.ts";
import {
  type WorktreeStart,
  WorktreeNameTakenError,
  SessionRepository,
  type SessionRepositoryError,
  type WorktreeStartUnsupportedError,
  type HandoffReplayedError,
} from "../session-repository.ts";
import type { SessionSocketHost } from "../session-socket.ts";
import type { WorkspaceCaller } from "../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../workspace-git-hooks.ts";
import { makeWorktreeGitGate, type WorktreeGitGate } from "../worktree-git.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { WorktreeBaseConflictError, HarnessLayoutNotAppliedError } from "./errors.ts";
import { type AcceptedStart } from "./executors.ts";
import { Checkpoints } from "./executors/checkpoints.ts";
import { ExecutorLayouts } from "./executors/layouts.ts";
import { SessionRunWrites } from "./executors/session-runs.ts";
import { WorktreeCreation } from "./executors/worktree-creation.ts";
import { HotPoolReconciles } from "./hot-pool/hot-pool-reconciles.ts";
import { HotSessionClaims } from "./hot-pool/hot-session-claims.ts";
import { LaunchSupervision } from "./launches/supervision.ts";
import { memoizedLayer } from "./memoized-layer.ts";
import { ComputePlacement } from "./placement/index.ts";
import { SessionPrincipals } from "./principals.ts";
import { PersonDeliveries } from "./provisioning/person-delivery.ts";
import { refuseUnsupportedRepository } from "./provisioning/session-repositories.ts";
import { type ProvisionInput } from "./service.ts";
import type { SessionScopeRegistry } from "./session-scope-registry.ts";

export const forkRefused = (reason: SessionHistoryRefusedError["reason"], message: string) =>
  new SessionHistoryRefusedError({ reason, message });

/** Join guard: a durable worktree is never silently re-based. */
const refuseBaseConflict = (worktree: Worktree, base: string | null) =>
  base === null || base === worktree.baseRef || base === worktree.baseSha
    ? Effect.void
    : new WorktreeBaseConflictError({
        worktreeId: worktree.id,
        name: worktree.name,
        requestedBase: base,
        baseRef: worktree.baseRef,
      });

/** A session's worktree and row: provisioned, joined to an existing worktree, given a standby when one is ready, and its run attached; and what boot leaves behind reconciled. */
export interface SessionProvisioningShape {
  readonly withWorktreeGit: WorktreeGitGate;
  /**
   * Runs left `running` under sessions that settled, each settled with its session's outcome
   * and summary and said once. Startup runs it and the lease reaper every tick. A run whose
   * session is not settled is live work, or the fold's to settle: left alone.
   */
  readonly reconcileStaleRuns: () => Effect.Effect<void>;
  /** Every live person executor's homes against sealant's `GET`, once, at startup. */
  readonly reconcileLoginsAtStartup: () => Effect.Effect<void>;
  readonly provision: (
    input: ProvisionInput,
  ) => Effect.Effect<
    Session,
    | HarnessLayoutNotAppliedError
    | WorktreeNameTakenError
    | SessionRepositoryError
    | WorktreeStartUnsupportedError
    | HandoffReplayedError
    | WorktreeBaseConflictError
  >;
  /**
   * The container half of provisioning: return the named worktree (join)
   * or create it — git worktree, row, ordinal-0 checkpoint (the place's
   * base state, no session attached), change row. A worktree with zero
   * sessions is a legal durable place.
   */
  readonly ensureWorktreeIn: (
    project: Project,
    input: { readonly name: string | null; readonly start: WorktreeStart },
    ownerUserId: string | null,
  ) => Effect.Effect<
    Worktree,
    | WorktreeNameTakenError
    | SessionRepositoryError
    | WorktreeStartUnsupportedError
    | HandoffReplayedError
    | WorktreeBaseConflictError
  >;
  /**
   * A new conversation in a worktree, hot when the pool can serve it (ADR-0001): a standby
   * skeleton serves ANY worktree — new, joined, or one that already holds sessions — because
   * the pool mounts the project's worktrees root and the launch binds this one. Any failure
   * here falls back to the cold path; a claim must never cost a session.
   */
  readonly provisionInWorktree: (
    project: Project,
    worktree: Worktree,
    input: {
      readonly harness: string;
      readonly label: string | null;
      readonly ownerUserId: string | null;
      readonly origin?: SessionOrigin;
      readonly autoLand?: boolean | null;
      readonly purpose?: SessionPurpose | null;
      readonly requestedPlacement?: ComputePlacementTarget | null;
    },
  ) => Effect.Effect<Session>;
  readonly attachRun: (
    sessionId: SessionId,
    sealantRunId: SealantRunId,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<void, SessionNotFoundError>;
  readonly acceptStart: (cause: ServiceStartCause) => Effect.Effect<AcceptedStart>;
}

/** A session's worktree and row: provisioned, joined to an existing worktree, given a standby when one is ready, and its run attached; and what boot leaves behind reconciled. */
export class SessionProvisioning extends Context.Service<
  SessionProvisioning,
  SessionProvisioningShape
>()("@mend/sessions/engine/SessionProvisioning") {
  static readonly make: Effect.Effect<
    SessionProvisioningShape,
    never,
    | SealantPlatformServices
    | SessionRunsRepo
    | WorktreesRepo
    | SessionPrincipals
    | SessionRunWrites
    | WorktreeCreation
    | Checkpoints
    | ExecutorLayouts
    | PersonDeliveries
    | LaunchSupervision
    | HotSessionClaims
    | HotPoolReconciles
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ProjectsRepo
    | ProjectRepositories
    | SessionProcessesRepo
    | ComputePlacement
  > = Effect.gen(function* () {
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sessions = yield* SessionsRepo;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const processes = yield* SessionProcessesRepo;
    const previews = yield* PreviewControlsRepo;
    const projects = yield* ProjectsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const worktreesRepo = yield* WorktreesRepo;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* HarnessLayoutsRepo;
    const { owned } = yield* SessionPrincipals;
    const { settleRunsOfSettled, createSessionRun } = yield* SessionRunWrites;
    const { completeWorktreeCreation, createWorktreeIn } = yield* WorktreeCreation;
    const { tryCheckpoint } = yield* Checkpoints;
    const { layoutSteps, conversationSteps } = yield* ExecutorLayouts;
    const { peopleLiveIn } = yield* PersonDeliveries;
    const { forkSupervision } = yield* LaunchSupervision;
    const { claimHotSession } = yield* HotSessionClaims;
    const { requestHotReconcile } = yield* HotPoolReconciles;
    const computePlacement = yield* ComputePlacement;

    /**
     * Runs left `running` under sessions that settled, each settled with its session's outcome
     * and summary and said once. Startup runs it and the lease reaper every tick. A run whose
     * session is not settled is live work, or the fold's to settle: left alone.
     */
    const reconcileStaleRuns = Effect.fnUntraced(function* () {
      for (const run of yield* sessionRuns.listActive()) {
        const session = yield* sessions
          .byId(run.sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (session === null || session.settledAt === null) continue;
        const settled = yield* settleRunsOfSettled(session.id);
        if (settled === null) continue;
        yield* Effect.logInfo(
          "session engine: a run left open under a settled session · settled with it",
        ).pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            sealantRunId: settled.sealantRunId,
            outcome: session.status,
            summary: session.summary,
          }),
        );
      }
    });

    const withWorktreeGit = makeWorktreeGitGate();

    const acceptStart = (cause: ServiceStartCause): Effect.Effect<AcceptedStart> =>
      cause.kind === "person"
        ? Effect.map(previews.nextControlSeq(), (seq) => ({ ...cause, seq }))
        : Effect.succeed(cause);

    const provision = Effect.fn("SessionEngine.provision")(
      function* (input: ProvisionInput) {
        return yield* provisionAs(input);
      },
      (effect, input) => effect.pipe(asSealantUser(input.ownerUserId)),
    );

    /**
     * The container half of provisioning: return the named worktree (join)
     * or create it — git worktree, row, ordinal-0 checkpoint (the place's
     * base state, no session attached), change row. A worktree with zero
     * sessions is a legal durable place.
     */
    const ensureWorktreeIn = Effect.fnUntraced(function* (
      project: Project,
      input: { readonly name: string | null; readonly start: WorktreeStart },
      ownerUserId: string | null,
    ) {
      const repository = yield* projectRepositories.ofProject(project);
      yield* refuseUnsupportedRepository(repository);
      if (input.start.kind === "local") {
        const existing = yield* worktreesRepo
          .byId(input.start.worktreeId)
          .pipe(Effect.catchTag("WorktreeNotFoundError", () => Effect.succeed(null)));
        if (existing !== null) {
          if (existing.projectId !== project.id)
            return yield* Effect.die(new Error("Local worktree belongs to another project"));
          yield* completeWorktreeCreation(project, existing);
          return existing;
        }
        const holder = (yield* worktreesRepo.listForProject(project.id)).find(
          (row) => row.branch === repository.defaultBranch,
        );
        if (holder !== undefined)
          return yield* new WorktreeNameTakenError({
            branch: repository.defaultBranch,
            message: `Local cannot start: branch "${repository.defaultBranch}" is already checked out by worktree "${holder.name}". Switch that worktree to another branch before starting Local. Mend has left it unchanged.`,
          });
      }
      if (input.start.kind === "base" && input.start.targetBranch !== undefined) {
        if (ownerUserId === null || input.start.base !== null)
          return yield* new GitError({
            args: ["worktree", "add"],
            cwd: repository.storePath,
            exitCode: null,
            stderr:
              ownerUserId === null
                ? "An identified person must create a worktree on a selected branch."
                : "Choose either base or targetBranch, not both.",
          });
      }
      if (input.name !== null && input.start.kind === "base") {
        const existing = yield* worktreesRepo.byName(project.id, input.name);
        if (existing !== null) {
          if (input.start.targetBranch !== undefined)
            return yield* new GitError({
              args: ["worktree", "add"],
              cwd: repository.storePath,
              exitCode: null,
              stderr: `Worktree "${input.name}" already exists. Choose another name.`,
            });
          yield* refuseBaseConflict(existing, input.start.base);
          yield* completeWorktreeCreation(project, existing);
          return existing;
        }
      }
      return yield* createWorktreeIn(project, input, ownerUserId);
    });

    /** A new conversation inside a worktree: session row + its start checkpoint. */
    const provisionSessionIn = Effect.fnUntraced(function* (
      project: Project,
      worktree: Worktree,
      input: {
        readonly harness: string;
        readonly label: string | null;
        readonly ownerUserId: string | null;
        readonly origin?: SessionOrigin;
        readonly autoLand?: boolean | null;
        readonly purpose?: SessionPurpose | null;
        readonly requestedPlacement?: ComputePlacementTarget | null;
      },
    ) {
      const session = yield* sessions.create({
        id: SessionId.make(crypto.randomUUID()),
        projectId: project.id,
        worktreeId: worktree.id,
        harness: input.harness,
        label: input.label,
        ownerUserId: input.ownerUserId,
        origin: input.origin ?? "mend",
        autoLand: input.autoLand ?? null,
        purpose: input.purpose ?? null,
        worktree: worktree.directory,
        branch: worktree.branch,
        baseSha: worktree.baseSha,
        // Legacy rows never recorded the human base name; the pinned sha is the honest stand-in.
        baseRef: worktree.baseRef ?? worktree.baseSha,
        contextSnapshotId: null,
        ...(input.requestedPlacement === undefined
          ? {}
          : { requestedPlacement: input.requestedPlacement }),
      });
      yield* tryCheckpoint(session, "session-start", { sealantRunId: null, sequence: 0n });
      return session;
    });

    /**
     * A new conversation in a worktree, hot when the pool can serve it (ADR-0001): a standby
     * skeleton serves ANY worktree — new, joined, or one that already holds sessions — because
     * the pool mounts the project's worktrees root and the launch binds this one. Any failure
     * here falls back to the cold path; a claim must never cost a session.
     */
    const provisionInWorktree = Effect.fnUntraced(function* (
      project: Project,
      worktree: Worktree,
      input: {
        readonly harness: string;
        readonly label: string | null;
        readonly ownerUserId: string | null;
        readonly origin?: SessionOrigin;
        readonly autoLand?: boolean | null;
        readonly purpose?: SessionPurpose | null;
        readonly requestedPlacement?: ComputePlacementTarget | null;
      },
    ) {
      const wantsHardware =
        isHardwarePlacementTarget(input.requestedPlacement) ||
        isCloudPlacementTarget(input.requestedPlacement) ||
        (input.requestedPlacement == null &&
          input.ownerUserId !== null &&
          computePlacement.prefersHardware !== undefined &&
          (yield* computePlacement.prefersHardware(input.ownerUserId)));
      if (project.hotSessions > 0 && input.purpose !== "setup" && !wantsHardware) {
        const claimed = yield* claimHotSession(project, worktree, input).pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: hot claim failed — cold provision").pipe(
              Effect.annotateLogs({ projectId: project.id, error: String(error) }),
              Effect.as(null),
            ),
          ),
        );
        if (claimed !== null) return claimed;
        // Nothing of this owner's was ready. Their new session makes them a recent owner, so
        // the pool starts warming for them now instead of at the next heartbeat.
        const session = yield* provisionSessionIn(project, worktree, input);
        yield* requestHotReconcile(project.id);
        return session;
      }
      return yield* provisionSessionIn(project, worktree, input);
    });

    const provisionAs = Effect.fnUntraced(function* (input: ProvisionInput) {
      const project = yield* projects.byId(input.projectId);
      // The operator's layout is for a worktree this start makes (docs/adr/0016): an existing
      // one keeps its own, and asking for another is refused before anything is made.
      const requested = input.harnessLayout;
      const joined =
        requested === undefined || input.name === null
          ? null
          : yield* worktreesRepo.byName(project.id, input.name);
      if (requested !== undefined && joined !== null) {
        const current = (yield* harnessLayouts.worktreeLayout(joined.id)).layout ?? "shared";
        if (current !== requested) {
          return yield* new HarnessLayoutNotAppliedError({
            message: `worktree "${joined.name}" runs the ${current} layout; harnessLayout ${requested} applies only to a start that creates its worktree`,
          });
        }
      }
      // The place first: join by name (an existing name IS "a new conversation in that
      // worktree") or create it — git worktree, row, ordinal-0 checkpoint.
      const worktree = yield* ensureWorktreeIn(project, input, input.ownerUserId);
      if (requested !== undefined && joined === null) {
        // Noted before the write: a start interrupted once the write commits (its client gone)
        // must not leave the worktree requested in the store and unseen here until a restart.
        // Noted for a write that then fails only turns the store reads back on.
        layoutSteps.noteRecorded();
        yield* harnessLayouts.requestLayout(worktree.id, requested);
      }
      return yield* provisionInWorktree(project, worktree, input);
    });

    const attachRun = Effect.fn("SessionEngine.attachRun")(function* (
      sessionId: SessionId,
      sealantRunId: SealantRunId,
      workspaceId: SealantWorkspaceId,
    ) {
      const session = yield* sessions.byId(sessionId);
      const existing = yield* sessionRuns.bySealantRunId(sealantRunId).pipe(Effect.orDie);
      if (existing === null) {
        // A run of the session still open and still live refuses this one: the session keeps
        // the run it has, and the attach changes nothing. Said in the log, never raised.
        const recorded = yield* createSessionRun({
          sessionId,
          harness: session.harness,
          sealantRunId,
          sealantWorkspaceId: workspaceId,
          sealantSessionId: null,
        }).pipe(
          Effect.as(true),
          Effect.catchTag("SessionBusyError", (error) =>
            Effect.logWarning("session engine: attached run not recorded").pipe(
              Effect.annotateLogs({ sessionId, sealantRunId, message: error.message }),
              Effect.as(false),
            ),
          ),
        );
        if (!recorded) return;
      }
      yield* sessionLaunchRecords.setSealantIds(sessionId, sealantRunId, workspaceId);
      yield* sessionLifecycle.setStatus(sessionId, "running", [session.status]);
      yield* forkSupervision(sessionId, sealantRunId);
    });

    /** Every live person executor's homes against sealant's `GET`, once, at startup. */
    const reconcileLoginsAtStartup = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        const workspaceIds = new Set(
          (yield* processes.listLive()).map((process) => process.sealantWorkspaceId),
        );
        for (const workspaceId of workspaceIds) {
          const creator = yield* sessionExecutors.executorSessionOf(workspaceId).pipe(Effect.orDie);
          if (creator === null || creator.ownerUserId === null) continue;
          const launch = yield* sessionExecutors.executorLaunchOf(creator.id);
          if (launch === null || launch.workspaceId !== workspaceId) continue;
          if ((yield* layoutSteps.layoutOfLaunch(launch.launchId)) !== "person") continue;
          const workspace = yield* owned(creator.id)(
            sealantWorkspaces
              .workspaceStatus(workspaceId)
              .pipe(Effect.as<WorkspaceRef>({ id: workspaceId })),
          ).pipe(Effect.option);
          if (Option.isNone(workspace)) continue;
          const handle = workspace.value;
          yield* layoutSteps.reconcileLogins({
            workspace: handle,
            launchId: launch.launchId,
            launcher: creator.ownerUserId,
            live: peopleLiveIn(workspaceId),
            // A conversation home stays its live process's; one whose conversation runs
            // nothing here is released (docs/adr/0016, decision 6).
            conversationHome: (held) =>
              Effect.gen(function* () {
                const sessionId = held.home.slice(held.home.lastIndexOf("/") + 1);
                conversationSteps.noteHeld(workspaceId, sessionId);
                const running = (yield* processes.listLiveForWorkspace(workspaceId)).find(
                  (process) => process.sessionId === sessionId && process.kind === "agent-protocol",
                );
                if (running !== undefined) {
                  conversationSteps.started(workspaceId, sessionId, running.id);
                  return;
                }
                yield* conversationSteps.release({
                  workspace: Effect.succeed(handle),
                  workspaceId,
                  sessionId,
                  processId: null,
                });
              }),
          });
        }
      }).pipe(
        catchUnlessInterrupted((cause) =>
          Effect.logWarning("session engine: logins were not reconciled at startup").pipe(
            Effect.annotateLogs({ cause: Cause.pretty(cause) }),
          ),
        ),
      );

    return SessionProvisioning.of({
      withWorktreeGit,
      reconcileStaleRuns,
      reconcileLoginsAtStartup,
      provision,
      ensureWorktreeIn,
      provisionInWorktree,
      attachRun,
      acceptStart,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    SessionProvisioning,
    never,
    | SealantPlatformServices
    | SessionRunsRepo
    | WorktreesRepo
    | SessionPrincipals
    | SessionRunWrites
    | WorktreeCreation
    | Checkpoints
    | ExecutorLayouts
    | PersonDeliveries
    | LaunchSupervision
    | HotSessionClaims
    | HotPoolReconciles
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ProjectsRepo
    | ProjectRepositories
    | SessionProcessesRepo
    | ComputePlacement
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SessionProvisioning,
    never,
    | SessionControlEventsRepo
    | SealantPlatformServices
    | SessionRunsRepo
    | WorktreesRepo
    | ResourceRuntime
    | CaptureDrainPolicy
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionRepository
    | HotWorkspacesRepo
    | ServiceForwardsRepo
    | SetupRunsRepo
    | RemovalFencesRepo
    | CheckpointsRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | ServicesRepo
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceStatusReads
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | McpServersRepo
    | DopplerRepo
    | ScreensRepo
    | ImportedConversationsRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | SessionRepositoriesRepo
    | FoldersRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | SessionSocketHost
    | EventPublisher
    | WorkspaceCaller
    | WorkspaceHostUserNamespaces
    | ProtocolHost
    | ProtocolTurns
    | WorkspaceGitHooks
    | AccessPolicies
    | SessionGitOpsRepo
    | PreviewUrls
    | ForwardAdapter
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | ExecutorRetirementsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionCaptureObservationsRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationItemsRepo
    | ConversationProtocolStateRepo
    | ConversationRequestsRepo
    | ConversationSteersRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
    | ProjectRepositories
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ComputePlacement
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionRunWrites.layer,
          WorktreeCreation.layer,
          Checkpoints.layer,
          HotSessionClaims.layer,
          HotPoolReconciles.layer,
          ExecutorLayouts.layer,
          LaunchSupervision.layer,
          SessionPrincipals.layer,
          PersonDeliveries.layer,
        ),
      ),
    ),
  );
}
