import { createHash } from "node:crypto";
import * as path from "node:path";

import { type AgentStartOptions, nativeBootstrapArgv } from "@mend/agent-protocol";
import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SetupRunsRepo,
  ServiceForwardsRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  WorktreeChangesRepo,
  InstanceRolesRepo,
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
  MessageSettingsRepo,
  SessionNotFoundError,
  ProjectNotFoundError,
} from "@mend/db";
import {
  whileAdmittedOrRefused,
  SessionsRepo,
  ProjectsRepo,
  WorktreesRepo,
  SessionRunsRepo,
  RemovalFencesRepo,
  AgentConversationRepo,
  SessionProcessesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  HarnessLayoutsRepo,
  ServicesRepo,
  OrganizationsRepo,
  type EventPublisher,
} from "@mend/db";
import {
  type SessionId,
  SealantWorkspaceId,
  type ServiceId,
  Sha,
  SessionProcessId,
  SealantRunId,
  type OrganizationId,
  type ProjectId,
  type WorktreeId,
  type AgentTurnId,
  type CheckpointId,
} from "@mend/domain";
import {
  type CheckpointTrigger,
  type Worktree,
  type Session,
  WorktreeGitRefused,
  type RollbackOperation,
  type SessionProcess,
  type HistoryNativeBinding,
  type LaunchStart,
  composeProtocolArgv,
  ProtocolHarnessUnsupportedError,
  type RollbackRefusedError,
  type RollbackRequest,
  type HistoryOperationId,
  captureSaved,
  type ServiceStartCause,
  type TurnBoundaryId,
  type RollbackRecoveryId,
  type Checkpoint,
  type WorktreeBranchAction,
  type WorktreeBranchResult,
  type WorktreeCommitRequest,
  type WorktreeCommitResult,
  type CheckpointRestore,
  type WorktreePullResult,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  withInteractiveSealant,
  SealantClient,
  PersonLayoutPlatform,
  type WorkspaceRef,
  type SealantPlatformError,
} from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
  GitError,
} from "@mend/store";
import { worktreePathOf, makeFsBlobStore } from "@mend/store";
import { Effect, Result, Schema, Duration, Context, Layer } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../access-policy.ts";
import type { CaptureRuntime } from "../capture-runtime.ts";
import { CaptureDrainPolicy } from "../capture-runtime.ts";
import {
  terminalAgentWorking,
  restoreCheckpointExec,
  restoreFailureWords,
  RestoreOutcome,
} from "../checkpoint-restore.ts";
import {
  isConversationHarness,
  conversationDirOf,
  conversationQuiescenceScript,
  parseConversationReport,
  conversationArgv,
} from "../conversation-home.ts";
import type { DotfilesCloner } from "../dotfiles.ts";
import type { ForwardAdapter } from "../forward.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import { savedDirOf } from "../harness-layout.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../harness-state.ts";
import { historyBindingPaths } from "../history-binding.ts";
import type { WorkspaceHostUserNamespaces } from "../host-user-namespaces.ts";
import { MEND_AGENT_PROCESS_ENV } from "../mend-mcp/caller.ts";
import { mcpPersonOf } from "../mend-mcp/personal.ts";
import { personPlacesOf } from "../person-deliveries.ts";
import { ProtocolHost, protocolPipeOf } from "../protocol-host.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import {
  type RollbackFileAuthority,
  hydrateRollbackTarget,
  hydrateRollbackRecovery,
} from "../rollback-files.ts";
import type { ServiceHost } from "../service-host.ts";
import type { PreviewUrls } from "../service-launch.ts";
import { SessionRepository } from "../session-repository.ts";
import {
  continueSessionRollback,
  type RollbackRuntime,
  recoverSessionRollback,
} from "../session-rollback.ts";
import type { SessionSocketHost } from "../session-socket.ts";
import type { WorkspaceCaller } from "../workspace-caller.ts";
import { WorkspaceFileError } from "../workspace-files.ts";
import type { WorkspaceGitHooks } from "../workspace-git-hooks.ts";
import {
  type WorktreeGitExec,
  commitWorktree,
  type WorktreeCommitContext,
} from "../worktree-commit.ts";
import { writeWorktreeFileOnHost } from "../worktree-file-write.ts";
import { changeWorktreeBranch } from "../worktree-git.ts";
import { pullWorktree } from "../worktree-pull.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { withEnvArgv } from "./capture.ts";
import { CaptureObservations } from "./capture/capture-observations.ts";
import { DrainRegistry } from "./capture/drain-registry.ts";
import { EvidenceFences } from "./capture/evidence-fences.ts";
import { ExecutorEndWrites } from "./capture/executor-end-writes.ts";
import { ExecutorIdentity } from "./capture/executor-identity.ts";
import { LeaseHolderFlushes } from "./capture/lease-holder-flushes.ts";
import { WorkspaceLookups } from "./capture/workspace-lookups.ts";
import { WorktreeLeases } from "./capture/worktree-leases.ts";
import { Conversations } from "./conversations.ts";
import { ProcessWatch } from "./drains/process-watch.ts";
import { SessionReconciles } from "./drains/session-reconciles.ts";
import { CapturesBehindError } from "./errors.ts";
import { type PersonExec, sourcedOf, rollbackRefused, neverShared } from "./executors.ts";
import { Checkpoints } from "./executors/checkpoints.ts";
import { ExecutorLayouts } from "./executors/layouts.ts";
import { SessionLaunches } from "./launches.ts";
import { SessionPrincipals } from "./principals.ts";
import { WorkspaceProvisioning } from "./provisioning.ts";
import { type LaunchStepFailedError, type LaunchRefusedError } from "./refusals.ts";
import { WORKSPACE_STOP, ServiceStarts } from "./service-starts.ts";
import { type CaptureFlushObservation, SessionEngine } from "./service.ts";
import { SessionProvisioning } from "./session-provisioning.ts";
import type { SessionScopeRegistry } from "./session-scope-registry.ts";
import { WorkspaceServices } from "./workspace-services.ts";

/** A landing asks the executor this many times for its captures before it says they are behind. */
const LANDING_FLUSH_ATTEMPTS = 4;

const LANDING_FLUSH_PAUSE = Duration.seconds(2);

export const SYSTEM_START: ServiceStartCause = { kind: "system", runsAs: null };

/** Going back to a checkpoint refused before or while it ran, in words a person reads. */
const restoreRefused = (message: string) =>
  new WorktreeGitRefused({ code: "unavailable", message });

/** What the service yields itself, its sibling services included. */
type DeliveriesRequirementsNoDeps =
  | SealantClient
  | AgentConversationRepo
  | CaptureDrainPolicy
  | ProtocolHost
  | SessionsRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ProjectsRepo
  | WorktreesRepo
  | RemovalFencesRepo
  | CheckpointsRepo
  | SessionHistoryRepo
  | OrganizationsRepo
  | SessionRepository
  | HarnessLayoutsRepo
  | PersonLayoutPlatform
  | SessionPrincipals
  | ExecutorIdentity
  | LeaseHolderFlushes
  | ExecutorEndWrites
  | WorktreeLeases
  | DrainRegistry
  | WorkspaceLookups
  | CaptureObservations
  | EvidenceFences
  | ExecutorLayouts
  | Checkpoints
  | WorkspaceProvisioning
  | WorkspaceServices
  | ProcessWatch
  | ServiceStarts
  | SessionLaunches
  | SessionProvisioning
  | Conversations;
/** The infrastructure the composition root provides. */
type DeliveriesRequirements =
  | EventPublisher
  | SealantClient
  | AgentConversationRepo
  | CaptureDrainPolicy
  | ProtocolHost
  | SessionsRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ProjectsRepo
  | WorktreesRepo
  | RemovalFencesRepo
  | CheckpointsRepo
  | SessionHistoryRepo
  | OrganizationsRepo
  | SessionRepository
  | HarnessLayoutsRepo
  | PersonLayoutPlatform
  | SessionScopeRegistry
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | SessionChannelTokensRepo
  | HotWorkspacesRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | SetupRunsRepo
  | ServiceForwardsRepo
  | ResourceRuntime
  | UserGitAuthorRepo
  | McpServersRepo
  | DopplerRepo
  | SessionPagesRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ServiceHost
  | WorktreeChangesRepo
  | WorktreeReads
  | SourcePolicy
  | InstanceRolesRepo
  | MendKeys
  | AgentBridge
  | HarnessLayoutConfig
  | ResourceStatusReads
  | BoatKeysRepo
  | UserDotfilesRepo
  | DotfilesStore
  | DotfilesCloner
  | SkillsRepo
  | PiProfilesRepo
  | SecretFilesRepo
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
  | WorkspaceCaller
  | PreviewUrls
  | ForwardAdapter
  | WorkspaceGitHooks
  | SessionSocketHost
  | WorkspaceHostUserNamespaces
  | AccessPolicies
  | SessionGitOpsRepo
  | MessageSettingsRepo;
const build = Effect.gen(function* () {
  const sealant = yield* SealantClient;

  const conversations = yield* AgentConversationRepo;

  const drainPolicy = yield* CaptureDrainPolicy;

  const protocolHost = yield* ProtocolHost;

  const sessions = yield* SessionsRepo;

  const sessionRuns = yield* SessionRunsRepo;

  const processes = yield* SessionProcessesRepo;

  const services = yield* ServicesRepo;

  const projects = yield* ProjectsRepo;

  const worktreesRepo = yield* WorktreesRepo;

  const removalFences = yield* RemovalFencesRepo;

  const checkpoints = yield* CheckpointsRepo;

  const history = yield* SessionHistoryRepo;

  const organizations = yield* OrganizationsRepo;

  const sessionRepo = yield* SessionRepository;

  // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
  // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
  // reads one row here and runs as before.
  const harnessLayouts = yield* HarnessLayoutsRepo;

  const personPlatform = yield* PersonLayoutPlatform;
  const { capture, owned } = yield* SessionPrincipals;
  const { executorLaunchIdOf } = yield* ExecutorIdentity;
  const { flushLeaseHolder } = yield* LeaseHolderFlushes;
  const { revokeExecutorTokens } = yield* ExecutorEndWrites;
  const { releaseLeaseOfWorkspace } = yield* WorktreeLeases;
  const { adjustHold } = yield* DrainRegistry;
  const { lookupWorkspace } = yield* WorkspaceLookups;
  const { observeCaptureFlush } = yield* CaptureObservations;
  const { stopOptionsFor } = yield* EvidenceFences;
  const {
    layoutSteps,
    turnsBeingQueued,
    retirementRefusalFor,
    requireSharedLoginHolder,
    executorLayoutOf,
    conversationSteps,
    bindConversationProcess,
  } = yield* ExecutorLayouts;
  const {
    withCheckpointWriter,
    takeWorktreeSnapshot,
    refreshChangeHead,
    takeCheckpoint,
    takeWorktreeCheckpoint,
  } = yield* Checkpoints;
  const {
    workspaceForSupportingProcess,
    writeWorkspaceFiles,
    startAsPerson,
    unusedHistoryReplacement,
    boundNativePaths,
    peopleLiveIn,
    deliverNativeBootstrap,
    startInConversation,
    personalMcpFor,
  } = yield* WorkspaceProvisioning;
  const { closeProcessPty } = yield* WorkspaceServices;
  const { reapWorkspaceProcesses } = yield* ProcessWatch;
  const { stopService, restartService } = yield* ServiceStarts;
  const { oneLaunch, awaitStopSettled, executorStopping } = yield* SessionLaunches;
  const { withWorktreeGit } = yield* SessionProvisioning;
  const { wakeWorkspace } = yield* Conversations;

  const writeWorktreeFile = Effect.fnUntraced(function* (
    sessionId: SessionId,
    relative: string,
    contents: string,
    sender: string,
  ) {
    const session = yield* sessions.byId(sessionId);
    if (capture === null) {
      const project = yield* projects.byId(session.projectId);
      return yield* writeWorktreeFileOnHost(
        worktreePathOf(project.storePath, session.worktree),
        relative,
        contents,
      );
    }
    const workspace = yield* workspaceForSupportingProcess(session).pipe(
      Effect.catchTag("SessionNotLiveError", () =>
        oneLaunch(sessionId)(wakeWorkspace(sessionId, { reason: "files", runsAs: sender })).pipe(
          Effect.flatMap(workspaceForSupportingProcess),
          Effect.mapError(
            (error) => new WorkspaceFileError({ path: relative, message: error.message }),
          ),
        ),
      ),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const home = yield* layoutSteps.homeForWrite({
          workspace,
          launchId: yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspace.id)),
          accountId: sender,
          sessionId: session.id,
          worktreeId: session.worktreeId,
        });
        const as: PersonExec | undefined =
          home === null
            ? undefined
            : {
                person: home.identity,
                user: home.user,
                sessionId: session.id,
                places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, home.identity),
                tokenFile: home.tokenFile,
              };
        yield* writeWorkspaceFiles(
          session,
          workspace,
          [
            {
              path: `/workspace/repo/${relative}`,
              bytes: new TextEncoder().encode(contents),
              replaceWithin: "/workspace/repo",
            },
          ],
          "workspace-files",
          as,
        );
      }),
    );
    if ((yield* flushCaptures(sessionId, "file write")) === "incomplete")
      return yield* new WorkspaceFileError({
        path: relative,
        message:
          "The file was written, but its capture has not reached Mend yet. Refresh the file shortly.",
      });
  });

  /**
   * Bring the worktree's registered captures up to its disk: the lease holder's flush, after
   * any checkpoint under way for the worktree (the checkpoint writer's permit), so a turn's own
   * boundary checkpoint finishes first. Takes no checkpoint and records nothing.
   */
  const flushCaptures = Effect.fn("SessionEngine.flushCaptures")(function* (
    sessionId: SessionId,
    why: string,
  ) {
    const session = yield* sessions.byId(sessionId);
    if (capture === null) return "none" satisfies CaptureFlushObservation;
    // A Stop under way is waited out first, outside the writer: its own checkpoint needs it.
    if (!(yield* awaitStopSettled(session.worktreeId, drainPolicy.landingStopWait))) {
      yield* Effect.logInfo(
        `session engine: ${why} · the session is still stopping · not caught up`,
      ).pipe(Effect.annotateLogs({ sessionId, worktreeId: session.worktreeId }));
      return "incomplete" satisfies CaptureFlushObservation;
    }
    return yield* withCheckpointWriter(
      session.worktreeId,
      flushLeaseHolder(session.worktreeId, why, "barrier").pipe(
        Effect.map((look) => sourcedOf(look).observed),
      ),
    );
  });

  /**
   * A landing's step 1 in capture mode: the checkpoint is taken only once the registered head
   * has caught up with the executor (`requireCaughtUp`), asked again after a pause while it has
   * not; `CapturesBehindError` after the last attempt. Answers the capture the checkpoint was
   * derived from, so the landing reads exactly that capture and nothing registered after it.
   */
  const landingCheckpoint = Effect.fn("SessionEngine.landingCheckpoint")(function* (
    sessionId: SessionId,
    trigger: CheckpointTrigger,
  ) {
    const session = yield* sessions.byId(sessionId);
    const worktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
    const latestRun = yield* sessionRuns.latestForSession(sessionId);
    const cursor = {
      sealantRunId: latestRun?.sealantRunId ?? null,
      sequence: latestRun?.lastSeenSequence ?? 0n,
    };
    // A Stop under way is waited out first, outside the checkpoint writer (the Stop's own
    // checkpoint needs it before the executor can end): the landing then reads the chain as
    // the Stop saved it, or the executor as before. Still stopping: refused, honestly.
    if (capture !== null && !(yield* awaitStopSettled(worktree.id, drainPolicy.landingStopWait))) {
      yield* Effect.logWarning(
        "session engine: landing checkpoint · the session is still stopping · nothing taken",
      ).pipe(Effect.annotateLogs({ sessionId, worktreeId: worktree.id }));
      return yield* new CapturesBehindError({
        worktreeId: worktree.id,
        attempts: 0,
        stopping: true,
      });
    }
    for (let attempt = 1; ; attempt += 1) {
      const taken = yield* takeWorktreeSnapshot(
        worktree,
        trigger,
        session.id,
        cursor,
        capture !== null,
      ).pipe(Effect.result);
      if (Result.isSuccess(taken)) {
        yield* refreshChangeHead(session).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: refresh change head failed; skipped",
          }),
        );
        return taken.success;
      }
      if (taken.failure._tag !== "CapturesBehindError") return yield* taken.failure;
      if (attempt >= LANDING_FLUSH_ATTEMPTS) {
        yield* Effect.logWarning(
          "session engine: landing checkpoint · the captures did not catch up · nothing taken",
        ).pipe(Effect.annotateLogs({ sessionId, worktreeId: worktree.id, attempts: attempt }));
        return yield* new CapturesBehindError({
          worktreeId: worktree.id,
          attempts: attempt,
          stopping: (yield* executorStopping(worktree.id)) !== null,
        });
      }
      yield* Effect.logInfo(
        "session engine: landing checkpoint · the captures have not caught up",
      ).pipe(Effect.annotateLogs({ sessionId, attempt, attempts: LANDING_FLUSH_ATTEMPTS }));
      yield* Effect.sleep(LANDING_FLUSH_PAUSE);
    }
  });

  const checkpointNow = Effect.fn("SessionEngine.checkpointNow")(function* (
    sessionId: SessionId,
    trigger: CheckpointTrigger,
  ) {
    const session = yield* sessions.byId(sessionId);
    const latestRun = yield* sessionRuns.latestForSession(sessionId);
    const checkpoint = yield* takeCheckpoint(session, trigger, {
      sealantRunId: latestRun?.sealantRunId ?? null,
      sequence: latestRun?.lastSeenSequence ?? 0n,
    });
    yield* refreshChangeHead(session).pipe(
      Effect.ignore({
        log: "Warn",
        message: "session engine: refresh change head failed; skipped",
      }),
    );
    return checkpoint;
  });

  // One authority for person-scoped Git mutations. Callers supply only the actual Git operation.
  // `files` rewrites the worktree's files under every session in it (going back to a
  // checkpoint): refused while any of them has an agent at work, whatever its mode.
  const withOwnedWorktreeGit = <A>(
    sessionId: SessionId,
    actor: string,
    mutationScope: "checkout" | "branch" | "worktree" | "files",
    operate: (
      execute: WorktreeGitExec,
      worktree: Worktree,
      workspace: { readonly session: Session; readonly workspace: WorkspaceRef },
    ) => Effect.Effect<A, WorktreeGitRefused>,
  ): Effect.Effect<A, WorktreeGitRefused> =>
    Effect.gen(function* () {
      const session = yield* sessions.byId(sessionId);
      return yield* withWorktreeGit(
        session.worktreeId,
        whileAdmittedOrRefused(
          removalFences,
          sessionId,
          Effect.gen(function* () {
            const worktree = yield* worktreesRepo.byId(session.worktreeId);
            if (
              !worktree.changeOwnerProven ||
              worktree.changeOwnerUserId !== actor ||
              session.ownerUserId !== actor
            )
              return yield* new WorktreeGitRefused({
                code: "forbidden",
                message: "Only the change's owner runs Git actions on this worktree.",
              });
            const members = yield* sessions.listForWorktree(session.worktreeId);
            if (mutationScope === "checkout" || mutationScope === "files") {
              for (const member of members) {
                if (
                  (turnsBeingQueued.get(member.id) ?? 0) > 0 ||
                  (yield* conversations.openTurns(member.id)).length > 0 ||
                  (mutationScope === "files" &&
                    terminalAgentWorking(yield* processes.listForSession(member.id)))
                )
                  return yield* new WorktreeGitRefused({
                    code: "busy",
                    message:
                      mutationScope === "files"
                        ? "An agent in this worktree is working. Stop its turn or wait for it to end, then try again."
                        : "Wait for the running turn to finish, or stop the turn before switching branches.",
                  });
              }
            }
            if (mutationScope !== "worktree" && mutationScope !== "files" && members.length !== 1)
              return yield* new WorktreeGitRefused({
                code: "busy",
                message:
                  "This worktree has more than one conversation. Start a separate worktree to change its branch.",
              });
            // Reuse the ordinary shell's workspace, home, uid, groups and umask. A wake starts no agent turn.
            yield* oneLaunch(sessionId)(wakeWorkspace(sessionId, { reason: "git", runsAs: actor }));
            const current = yield* sessions.byId(sessionId);
            const workspace = yield* workspaceForSupportingProcess(current);
            const retired = yield* retirementRefusalFor(
              SealantWorkspaceId.make(workspace.id),
              actor,
            );
            if (retired !== null)
              return yield* new WorktreeGitRefused({ code: "busy", message: retired });
            const person = yield* startAsPerson(current, workspace, Effect.succeed(actor), "shell");
            const result = yield* operate(
              (argv) =>
                sealant
                  .exec(
                    workspace.id,
                    withEnvArgv(person?.env ?? {}, argv),
                    person === null ? {} : { user: person.user },
                  )
                  .pipe(
                    Effect.mapError(
                      (error) =>
                        new WorktreeGitRefused({ code: "unavailable", message: error.message }),
                    ),
                  ),
              worktree,
              { session: current, workspace },
            );
            yield* flushCaptures(sessionId, "Git action finished");
            return result;
          }),
        ),
      );
    }).pipe(
      owned(sessionId),
      withInteractiveSealant,
      // A rollback holding the worktree is a busy worktree; a removal's mark stays the refusal
      // every start answers alike.
      Effect.catchTags({
        HistoryAdmissionRefusedError: (refusal) =>
          Effect.fail(new WorktreeGitRefused({ code: "busy", message: refusal.message })),
        RemovalFencedError: (refusal) => Effect.die(refusal.cause),
      }),
      Effect.mapError((error) =>
        error._tag === "WorktreeGitRefused"
          ? error
          : new WorktreeGitRefused({
              code: "unavailable",
              message:
                "message" in error && typeof error.message === "string"
                  ? error.message
                  : "The workspace is unavailable. Nothing more was started.",
            }),
      ),
    );

  const editWorktreeBranch: SessionEngine["Service"]["changeWorktreeBranch"] = (
    sessionId,
    actor,
    action,
  ) =>
    withOwnedWorktreeGit(
      sessionId,
      actor,
      action.kind === "switch" || action.switchRef ? "checkout" : "branch",
      (execute, worktree) =>
        changeWorktreeBranch("/workspace/repo", action, execute).pipe(
          Effect.tap((result) =>
            result.branch === null
              ? Effect.void
              : worktreesRepo.setBranch(worktree.id, result.branch),
          ),
        ),
    );

  const commitWorktreeAsOwner: SessionEngine["Service"]["commitWorktree"] = (
    sessionId,
    actor,
    input,
    generate,
  ) =>
    withOwnedWorktreeGit(sessionId, actor, "worktree", (execute) =>
      commitWorktree("/workspace/repo", input, execute, generate),
    );

  const pullWorktreeAsOwner: SessionEngine["Service"]["pullWorktree"] = (sessionId, actor) =>
    withOwnedWorktreeGit(sessionId, actor, "worktree", (execute) =>
      pullWorktree("/workspace/repo", execute),
    );

  const restoreCheckpointAsOwner: SessionEngine["Service"]["restoreCheckpoint"] = (
    sessionId,
    checkpointId,
    actor,
  ) =>
    withOwnedWorktreeGit(sessionId, actor, "files", (execute, worktree, live) =>
      Effect.gen(function* () {
        const target = yield* checkpoints.byId(checkpointId);
        if (target === null || target.worktreeId !== worktree.id)
          return yield* restoreRefused("That checkpoint isn't in this worktree.");
        const latestRun = yield* sessionRuns.latestForSession(sessionId);
        const cursor = {
          sealantRunId: latestRun?.sealantRunId ?? null,
          sequence: latestRun?.lastSeenSequence ?? 0n,
        };
        // The files as they are, saved before any is touched: going back to this undoes it.
        // Only from a disk Mend knows it has caught up with, or nothing changes.
        const saved = yield* takeWorktreeSnapshot(
          worktree,
          "restore-save",
          sessionId,
          cursor,
          true,
        ).pipe(
          Effect.map((taken) => taken.checkpoint),
          Effect.catchTag("CapturesBehindError", () =>
            Effect.fail(
              restoreRefused(
                "Mend couldn't save the current files first, so nothing changed. Try again in a moment.",
              ),
            ),
          ),
          Effect.mapError((error) =>
            error._tag === "WorktreeGitRefused"
              ? error
              : restoreRefused(
                  "Mend couldn't save the current files first, so nothing changed. Try again in a moment.",
                ),
          ),
        );
        // Capture mode: Mend made the checkpoint on its side, so the workspace gets its objects.
        const pack =
          capture === null || sessionRepo.packCheckpoint === undefined
            ? null
            : `/tmp/mend-restore-${crypto.randomUUID()}.pack`;
        if (pack !== null && sessionRepo.packCheckpoint !== undefined) {
          const bytes = yield* sessionRepo
            .packCheckpoint({
              projectId: worktree.projectId,
              worktreeId: worktree.id,
              captureId: yield* checkpoints.captureIdOf(target.id, worktree.id),
              sha: target.sha,
              have: worktree.baseSha,
            })
            .pipe(
              Effect.mapError(() =>
                restoreRefused(
                  "Mend couldn't read the checkpoint's files, so nothing changed. Your files are saved as checkpoint " +
                    `${saved.ordinal}.`,
                ),
              ),
            );
          yield* writeWorkspaceFiles(live.session, live.workspace, [
            {
              path: pack,
              bytes,
              absent: true,
              within: { root: "/tmp", directoryMode: 0o700, fileMode: 0o644 },
            },
          ]).pipe(
            Effect.mapError(() =>
              restoreRefused(
                "Mend couldn't send the checkpoint's files to the workspace, so nothing changed.",
              ),
            ),
          );
        }
        const ran = yield* execute(
          restoreCheckpointExec({ repository: "/workspace/repo", commit: target.sha, pack }),
        ).pipe(
          Effect.ensuring(
            pack === null
              ? Effect.void
              : sealant
                  .exec(live.workspace.id, ["rm", "-f", pack])
                  .pipe(
                    Effect.ignore({ log: "Warn", message: "session engine: exec failed; skipped" }),
                  ),
          ),
        );
        if (ran.exitCode !== 0)
          return yield* new WorktreeGitRefused({
            code: "git",
            message: restoreFailureWords(ran.stderr),
          });
        yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RestoreOutcome))(ran.stdout).pipe(
          Effect.mapError(() =>
            restoreRefused("The workspace didn't say whether the files went back."),
          ),
        );
        const result = yield* takeWorktreeCheckpoint(worktree, "restore", sessionId, cursor).pipe(
          Effect.mapError(() =>
            restoreRefused(
              `The files went back, but Mend couldn't take a checkpoint after. Your files from before are checkpoint ${saved.ordinal}.`,
            ),
          ),
        );
        const members = yield* sessions.listForWorktree(worktree.id);
        const restore = yield* checkpoints.recordRestore({
          worktreeId: worktree.id,
          sessionId,
          actorId: actor,
          target,
          saved,
          result,
          notify: members.map((member) => member.id),
        });
        yield* refreshChangeHead(live.session).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: refresh change head failed; skipped",
          }),
        );
        yield* Effect.logInfo("session engine: worktree went back to a checkpoint").pipe(
          Effect.annotateLogs({
            sessionId,
            worktreeId: worktree.id,
            target: target.ordinal,
            saved: saved.ordinal,
            result: result.ordinal,
          }),
        );
        return restore;
      }),
    );

  const liveRollbacks = new Set<string>();

  const runRollback = (claimed: RollbackOperation, token: string, actor: string) =>
    Effect.suspend(() => {
      let held: SealantWorkspaceId | null = null;
      const pausedServices: Array<{
        readonly serviceId: ServiceId;
        readonly attempt: SessionProcess;
      }> = [];
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          liveRollbacks.add(claimed.id);
        }),
        () =>
          Effect.gen(function* () {
            const operation = claimed;
            return yield* continueSessionRollback(claimed, token, history, (checkWorker) =>
              Effect.gen(function* () {
                const session = yield* sessions.byId(operation.intent.sessionId);
                if (!isConversationHarness(session.harness))
                  return yield* rollbackRefused(
                    "unsupported_native_format",
                    "This provider has no retained native rollback format.",
                  );
                const harness = session.harness;
                const check = (files?: boolean) =>
                  checkWorker(files).pipe(
                    Effect.andThen(
                      Effect.gen(function* () {
                        if (claimed.recoveryAttempt?.action !== "restoreSaved")
                          yield* requireSharedLoginHolder(yield* sessions.byId(session.id), actor);
                        if (
                          claimed.recoveryAttempt?.action !== "restoreSaved" &&
                          (yield* personPlatform.loginOf(actor, harness))._tag !== "active"
                        )
                          return yield* rollbackRefused(
                            "login_required",
                            "Your provider login is no longer active. The original recovery remains retained.",
                          );
                      }),
                    ),
                  );
                yield* check();
                const login = yield* personPlatform.loginOf(actor, harness);
                if (claimed.recoveryAttempt?.action !== "restoreSaved" && login._tag !== "active")
                  return yield* rollbackRefused(
                    "login_required",
                    "Connect and select your own provider login before finishing this rollback.",
                  );
                let liveSession = session;
                if (claimed.generation > 1) {
                  if (session.sealantWorkspaceId !== null) {
                    yield* reapWorkspaceProcesses(session.sealantWorkspaceId);
                    yield* revokeExecutorTokens(session.id, session.sealantWorkspaceId);
                    yield* releaseLeaseOfWorkspace(session, session.sealantWorkspaceId);
                  }
                  liveSession = yield* wakeWorkspace(session.id, {
                    reason: "rollback",
                    runsAs: actor,
                  });
                }
                const workspace = yield* workspaceForSupportingProcess(liveSession).pipe(
                  Effect.catchTag("SessionNotLiveError", () =>
                    Effect.gen(function* () {
                      liveSession = yield* wakeWorkspace(session.id, {
                        reason: "rollback",
                        runsAs: actor,
                      });
                      return yield* workspaceForSupportingProcess(liveSession);
                    }),
                  ),
                );
                const workspaceId = SealantWorkspaceId.make(workspace.id);
                held = workspaceId;
                adjustHold(workspaceId, 1);
                const launchId = yield* executorLaunchIdOf(liveSession, workspaceId);
                if (launchId === null)
                  return yield* rollbackRefused(
                    "authority_uncertain",
                    "The authoritative workspace launch could not be identified. The rollback remains held.",
                  );
                const project = yield* projects.byId(session.projectId);
                const binding = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
                const shared = yield* harnessLayouts.sharedConversationOf(session.id);
                const sourceRoot =
                  binding !== null
                    ? historyBindingPaths(binding, session.id).saved
                    : shared !== null
                      ? conversationDirOf(HARNESS_HOME_MOUNT_PATH, shared.owner, session.id)
                      : capture === null ||
                          (yield* executorLayoutOf(liveSession, workspaceId)) !== "person"
                        ? HARNESS_HOME_MOUNT_PATH
                        : savedDirOf(HARNESS_HOME_MOUNT_PATH, session.ownerUserId ?? actor);
                const targetBoundary = yield* history.boundary(operation.intent.targetBoundaryId);
                const observations = yield* history.observations(session.id);
                const sourcePaths = new Set<string>();
                for (const observation of observations)
                  if (observation.kind === "ready" && observation.boundary.nativeSeedId !== null) {
                    const seed = yield* history.seed(observation.boundary.nativeSeedId);
                    for (const file of seed?.manifest.files ?? [])
                      sourcePaths.add(file.relativePath);
                  }
                const blobs =
                  capture?.blobs ?? makeFsBlobStore(path.join(project.storePath, "history-blobs"));
                const authority: RollbackFileAuthority = {
                  operationId: operation.id,
                  worktreeId: session.worktreeId,
                  workspaceId,
                  launchId,
                  generation: claimed.generation,
                  previousExecutionExited: claimed.generation > 1,
                  repository: "/workspace/repo",
                  journalRoot: `${HARNESS_HOME_MOUNT_PATH}/history`,
                  nativeRoot: sourceRoot,
                  nativePaths: [...sourcePaths],
                  target: targetBoundary?.checkpointSha ?? null,
                  blobs,
                  execute: (argv) => check().pipe(Effect.andThen(sealant.exec(workspace.id, argv))),
                  placeRecovery: (files) =>
                    writeWorkspaceFiles(
                      session,
                      workspace,
                      files.map((file) => ({
                        ...file,
                        absent: true,
                        within: {
                          root: `${HARNESS_HOME_MOUNT_PATH}/history`,
                          directoryMode: 0o700,
                          fileMode: 0o600,
                        },
                      })),
                    ),
                };
                let candidateProcess: SessionProcess | null = null;
                const stopWriters = (rows: ReadonlyArray<SessionProcess>) =>
                  Effect.gen(function* () {
                    yield* check();
                    for (const process of rows) {
                      const ptyId = process.sealantSessionId;
                      // Detached once its close is observed (`detachAfter`): a process the
                      // platform would not close stays hosted, as it still runs.
                      const closed =
                        ptyId === null
                          ? yield* protocolHost.detach(process.id).pipe(Effect.as(true))
                          : yield* protocolHost.detachAfter(
                              process.id,
                              closeProcessPty(workspaceId, ptyId),
                              (ended) => ended,
                            );
                      if (!closed)
                        return yield* rollbackRefused(
                          "authority_uncertain",
                          "Mend has not observed this conversation's process exit. No replacement was published.",
                        );
                    }
                    const observed = yield* sealant.exec(workspace.id, [
                      "sh",
                      "-c",
                      conversationQuiescenceScript({
                        sessionId: session.id,
                        processIds: rows.map((row) => row.id),
                      }),
                    ]);
                    if (observed.exitCode !== 0 || !parseConversationReport(observed.stdout).empty)
                      return yield* rollbackRefused(
                        "authority_uncertain",
                        "A process belonging to this conversation still holds its files. The rollback remains held.",
                      );
                    for (const process of rows) {
                      yield* processes.markExited(process.id, "stopped", null);
                      yield* harnessLayouts.releaseConversation(session.id, {
                        processId: process.id,
                      });
                      yield* conversationSteps.release({
                        workspace: Effect.succeed(workspace),
                        workspaceId,
                        sessionId: session.id,
                        processId: process.id,
                      });
                    }
                  }).pipe(
                    Effect.mapError((error) =>
                      error._tag === "RollbackRefusedError"
                        ? error
                        : rollbackRefused("authority_uncertain", error.message),
                    ),
                  );
                const flush = Effect.gen(function* () {
                  yield* check();
                  const observed = yield* flushCaptures(session.id, "checkpoint rollback");
                  if (observed === "incomplete")
                    return yield* rollbackRefused(
                      "authority_uncertain",
                      "The authoritative capture has not caught up. The rollback remains held.",
                    );
                  return capture === null
                    ? null
                    : ((yield* capture.repo.headOf(session.worktreeId))?.head?.id ?? null);
                }).pipe(
                  Effect.mapError((error) =>
                    error._tag === "RollbackRefusedError"
                      ? error
                      : rollbackRefused("authority_uncertain", error.message),
                  ),
                );
                const runtime: RollbackRuntime = {
                  stopTarget: Effect.gen(function* () {
                    for (const service of yield* services.listForSession(session.id)) {
                      const attempt =
                        service.currentAttemptId === null
                          ? null
                          : yield* processes.byId(service.currentAttemptId);
                      if (
                        attempt === null ||
                        attempt.exitedAt !== null ||
                        attempt.kind !== "service"
                      )
                        continue;
                      pausedServices.push({ serviceId: service.id, attempt });
                      yield* stopService(service.id, WORKSPACE_STOP);
                      const stopped = yield* processes.byId(attempt.id);
                      if (stopped === null || stopped.exitedAt === null)
                        return yield* rollbackRefused(
                          "busy",
                          "Undo couldn't stop this session's Service. Nothing changed. Try again after it stops.",
                        );
                    }
                    const rows = yield* processes.listForSession(session.id);
                    yield* stopWriters(rows.filter((row) => row.exitedAt === null));
                    yield* flush;
                  }).pipe(
                    Effect.mapError((error) =>
                      error._tag === "RollbackRefusedError"
                        ? error
                        : rollbackRefused("authority_uncertain", error.message),
                    ),
                  ),
                  files: Effect.gen(function* () {
                    yield* hydrateRollbackTarget(
                      authority,
                      targetBoundary?.repositorySeed?.packs ?? [],
                    );
                    const saved = yield* history.recovery(operation.id);
                    if (saved !== null) yield* hydrateRollbackRecovery(authority, saved);
                    const providerId = binding?.providerSessionId ?? session.providerSessionId;
                    if (providerId === null) return authority;
                    const unused = yield* unusedHistoryReplacement(session);
                    return {
                      ...authority,
                      ...(yield* boundNativePaths(
                        workspace,
                        sourceRoot,
                        harness,
                        providerId,
                        unused !== null,
                      )),
                    };
                  }).pipe(
                    Effect.mapError((error) =>
                      error._tag === "RollbackRefusedError"
                        ? error
                        : rollbackRefused("save_incomplete", error.message),
                    ),
                  ),
                  checkpointSaved: (recovery) =>
                    withCheckpointWriter(
                      session.worktreeId,
                      Effect.gen(function* () {
                        const chain = yield* checkpoints.listForWorktree(session.worktreeId);
                        if (chain.some((checkpoint) => checkpoint.ref === recovery.checkpoint.ref))
                          return;
                        yield* checkpoints.create({
                          worktreeId: session.worktreeId,
                          sessionId: session.id,
                          ordinal: chain.length,
                          ref: recovery.checkpoint.ref,
                          sha: Sha.make(recovery.checkpoint.sha),
                          sealantRunId: null,
                          seq: 0n,
                          trigger: "user-mark",
                        });
                      }),
                    ).pipe(
                      Effect.mapError(() =>
                        rollbackRefused(
                          "save_incomplete",
                          "The saved recovery checkpoint could not be registered.",
                        ),
                      ),
                    ),
                  prepareNative: (current, boundary, _existing) =>
                    Effect.gen(function* () {
                      const attempt = current.nativeAttempts?.at(-1);
                      if (
                        attempt === undefined ||
                        attempt.generation !== claimed.generation ||
                        attempt.actorId !== actor
                      )
                        return yield* rollbackRefused(
                          "authority_uncertain",
                          "This continuation has no persisted native preparation location.",
                        );
                      const candidateKey = attempt.key;
                      yield* check();
                      if ((yield* personPlatform.loginOf(actor, harness))._tag !== "active")
                        return yield* rollbackRefused(
                          "login_required",
                          "Your provider login is no longer active. The original save remains retained.",
                        );
                      const as = yield* layoutSteps.processAs({
                        workspace,
                        launchId,
                        accountId: actor,
                        sessionId: session.id,
                        worktreeId: session.worktreeId,
                        harness,
                        live: peopleLiveIn(workspaceId),
                      });
                      if (as === null) yield* requireSharedLoginHolder(liveSession, actor);
                      const person = yield* harnessLayouts.ensureIdentity(actor);
                      const personExec: PersonExec | undefined =
                        as === null
                          ? undefined
                          : {
                              person,
                              user: as.user,
                              sessionId: session.id,
                              places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, person),
                            };
                      const placement = {
                        location: as === null ? "holderHome" : "revisionHome",
                        ownerId: actor,
                        key: candidateKey,
                      } satisfies Pick<HistoryNativeBinding, "location" | "ownerId" | "key">;
                      const paths = historyBindingPaths(placement, session.id);
                      const root = paths.seed;
                      yield* writeWorkspaceFiles(
                        session,
                        workspace,
                        [
                          {
                            path: `${root}/.mend-history`,
                            bytes: new TextEncoder().encode(current.id),
                            absent: true,
                            within: {
                              root: personExec?.places.saved ?? HARNESS_HOME_MOUNT_PATH,
                              directoryMode: 0o700,
                              fileMode: 0o600,
                            },
                          },
                        ],
                        "workspace-files",
                        personExec,
                      );
                      const seed =
                        boundary.nativeSeedId === null
                          ? null
                          : yield* history.seed(boundary.nativeSeedId);
                      if (boundary.nativeSeedId !== null && seed === null)
                        return yield* rollbackRefused(
                          "boundary_unavailable",
                          "The exact native prefix is no longer retained.",
                        );
                      if (
                        seed === null &&
                        (boundary.anchor.kind !== "threadStart" ||
                          boundary.originProof?.beforeFirstDispatch !== true)
                      )
                        return yield* rollbackRefused(
                          "boundary_unavailable",
                          "This boundary has no proved empty native origin.",
                        );
                      const bootstrap: NonNullable<AgentStartOptions["nativeBootstrap"]> =
                        seed === null
                          ? {
                              kind: "emptyOrigin",
                              purpose: "rollback",
                              childSessionId: candidateKey,
                            }
                          : yield* deliverNativeBootstrap(
                              seed,
                              session,
                              workspace,
                              root,
                              paths.home,
                              candidateKey,
                              "rollback",
                              personExec,
                            );
                      const start: LaunchStart = {
                        mode: "protocol",
                        model: boundary.selection.model ?? undefined,
                        effort: boundary.selection.effort ?? undefined,
                      };
                      const composed = composeProtocolArgv(harness, start);
                      if (composed instanceof ProtocolHarnessUnsupportedError)
                        return yield* rollbackRefused(
                          "unsupported_native_format",
                          composed.message,
                        );
                      const handed =
                        as === null
                          ? { env: {}, fence: null, login: undefined }
                          : yield* startInConversation({
                              session: liveSession,
                              workspace,
                              launchId,
                              conversation: {
                                harness,
                                owner: actor,
                                move: false,
                                revisionKey: candidateKey,
                              },
                              sender: actor,
                              personEnv: as?.env ?? {},
                              providerSessionId: null,
                              model: boundary.selection.model,
                              stop: null,
                            });
                      const processId = SessionProcessId.make(
                        `history-${current.id}-${claimed.generation}`,
                      );
                      // The actor's own MCP servers (docs/adr/0024): a shared home is
                      // theirs here (`requireSharedLoginHolder`).
                      const personal = yield* personalMcpFor({
                        session: liveSession,
                        workspace,
                        harness,
                        person: mcpPersonOf({
                          runsAs: as === null ? null : actor,
                          holder: actor,
                          sessionOwner: liveSession.ownerUserId,
                          onceShared: !neverShared(liveSession),
                          terminal: false,
                        }),
                        as: as === null ? null : { accountId: actor, user: as.user },
                      });
                      const argv = nativeBootstrapArgv(
                        conversationArgv({
                          harness,
                          argv: composed,
                          resumePath: null,
                          terminal: false,
                          login: handed.login,
                          mcp: personal.mcp,
                        }),
                        bootstrap,
                      );
                      yield* check();
                      const pipe = yield* sealant.openSession(workspace.id, argv, {
                        mode: "pipe",
                        cwd: "/workspace/repo",
                        ...(as === null ? {} : { user: as.user }),
                        env: { ...handed.env, [MEND_AGENT_PROCESS_ENV]: processId },
                        metadata: {
                          historyOperation: current.id,
                          historyGeneration: claimed.generation,
                        },
                      });
                      const process = yield* processes.create({
                        id: processId,
                        sessionId: session.id,
                        sealantWorkspaceId: workspaceId,
                        sealantSessionId: pipe.id,
                        sealantRunId: SealantRunId.make(pipe.runId),
                        kind: "agent-protocol",
                        harness,
                        label: "history preparation",
                        // What every process row records: the command before Mend's flags.
                        argv: composed,
                        launchCorrelationId: `history-${current.id}-${claimed.generation}`,
                        runsAs: actor,
                        providerSessionId: harness === "claude" ? candidateKey : null,
                      });
                      candidateProcess = process;
                      if (handed.fence !== null)
                        yield* bindConversationProcess(process, handed.fence);
                      if (
                        protocolHost.prepareHistoryReplacement === undefined ||
                        protocolHost.stopHistoryReplacement === undefined
                      )
                        return yield* rollbackRefused(
                          "native_preparation_failed",
                          "The protocol host does not support retained history preparation.",
                        );
                      const native = yield* protocolHost.prepareHistoryReplacement({
                        process,
                        pipe: protocolPipeOf(sealant, workspaceId, pipe.id),
                        cwd: "/workspace/repo",
                        permissionMode: "bypass",
                        model: boundary.selection.model ?? undefined,
                        effort: boundary.selection.effort ?? undefined,
                        hooks: {
                          onRequestChanged: () => Effect.void,
                          onTurnCompleted: () => Effect.void,
                        },
                        nativeBootstrap: bootstrap,
                        launchedWithLoginOf: actor,
                        runsAs: actor,
                        historyCandidate: {
                          operationId: current.id,
                          sourceProviderSessionId:
                            binding?.providerSessionId ?? session.providerSessionId,
                          key: candidateKey,
                          actorId: actor,
                        },
                      });
                      yield* protocolHost.stopHistoryReplacement(
                        process.id,
                        stopWriters([process]).pipe(
                          Effect.as(true),
                          // Said as this preparation's own refusal, as every failure below is.
                          Effect.mapError((error) =>
                            rollbackRefused("native_preparation_failed", error.message),
                          ),
                        ),
                      );
                      return {
                        provider: harness,
                        providerSessionId: native,
                        ...placement,
                        verifiedDigest: createHash("sha256")
                          .update(
                            JSON.stringify({
                              boundary: boundary.id,
                              seed: seed?.manifest.manifestDigest ?? null,
                              native,
                            }),
                          )
                          .digest("hex"),
                      };
                    }).pipe(
                      Effect.mapError((error) =>
                        error._tag === "RollbackRefusedError"
                          ? error
                          : rollbackRefused("native_preparation_failed", error.message),
                      ),
                    ),
                  flush,
                  candidateFiles: (candidate: HistoryNativeBinding) =>
                    Effect.gen(function* () {
                      yield* check();
                      const nativeRoot = historyBindingPaths(candidate, session.id).saved;
                      return {
                        ...authority,
                        nativeRoot,
                        ...(yield* boundNativePaths(
                          workspace,
                          nativeRoot,
                          harness,
                          candidate.providerSessionId,
                          harness === "claude",
                        )),
                      };
                    }).pipe(
                      Effect.mapError((error) =>
                        error._tag === "RollbackRefusedError"
                          ? error
                          : rollbackRefused("native_preparation_failed", error.message),
                      ),
                    ),
                  publish: (
                    candidate: HistoryNativeBinding,
                    commit: Effect.Effect<RollbackOperation, RollbackRefusedError>,
                  ) =>
                    candidateProcess === null ||
                    protocolHost.publishHistoryReplacement === undefined
                      ? Effect.fail(
                          rollbackRefused(
                            "recovery_required",
                            "The stopped native candidate has not been verified by this host.",
                          ),
                        )
                      : protocolHost.publishHistoryReplacement(
                          candidateProcess.id,
                          {
                            operationId: operation.id,
                            sourceProviderSessionId:
                              binding?.providerSessionId ?? session.providerSessionId,
                            key: candidate.key,
                            actorId: actor,
                            sessionId: session.id,
                            providerSessionId: candidate.providerSessionId,
                          },
                          commit,
                        ),
                };
                return runtime;
              }).pipe(
                Effect.mapError((error) =>
                  error._tag === "RollbackRefusedError"
                    ? error
                    : rollbackRefused("authority_uncertain", error.message),
                ),
              ),
            );
          }),
        () =>
          Effect.gen(function* () {
            // A held recovery must not admit a file writer. Successful publication and
            // a pre-save refusal both clear the fence before Services resume.
            if (
              pausedServices.length > 0 &&
              (yield* history.read(claimed.intent.sessionId)).fence === null
            ) {
              for (const paused of pausedServices) {
                const previous = yield* processes.byId(paused.attempt.id);
                if (previous === null || previous.exitedAt === null) continue;
                yield* restartService(paused.serviceId, SYSTEM_START, previous).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("A session Service could not restart after Undo").pipe(
                      Effect.annotateLogs({
                        sessionId: claimed.intent.sessionId,
                        serviceId: paused.serviceId,
                        error: error.message,
                      }),
                    ),
                  ),
                );
              }
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                liveRollbacks.delete(claimed.id);
                if (held !== null) adjustHold(held, -1);
              }),
            ),
          ),
      );
    });

  /** A request owns one continuation. Replayed requests read the durable original receipt. */
  const rollbackSession = (input: {
    readonly actor: string;
    readonly commandId: string;
    readonly request: RollbackRequest;
  }) =>
    owned(input.request.sessionId)(
      Effect.gen(function* () {
        const target = yield* sessions.byId(input.request.sessionId);
        const targetProject = yield* projects.byId(target.projectId);
        const membership = yield* organizations.membershipIn(
          targetProject.organizationId,
          input.actor,
        );
        if (membership === null)
          return yield* rollbackRefused(
            "forbidden",
            "An organization membership is required to roll back a session.",
          );
        const receipt = yield* history.operation(
          membership.organization.id,
          input.actor,
          input.commandId,
        );
        if (receipt === null) {
          const session = yield* sessions.byId(input.request.sessionId);
          yield* requireSharedLoginHolder(session, input.actor);
          if (!isConversationHarness(session.harness))
            return yield* rollbackRefused(
              "unsupported_native_format",
              "This provider has no retained native rollback format.",
            );
          if ((yield* personPlatform.loginOf(input.actor, session.harness))._tag !== "active")
            return yield* rollbackRefused(
              "login_required",
              "Connect and select your own provider login before rolling back this conversation.",
            );
        }
        const operation = yield* history.admitRollback({
          actorId: input.actor,
          commandId: input.commandId,
          request: input.request,
        });
        if (
          operation.generation > 0 ||
          operation.progress.kind === "complete" ||
          operation.progress.kind === "failed"
        )
          return operation;
        const token = crypto.randomUUID();
        const claimed = yield* history.claimRollback({
          operationId: operation.id,
          token,
          expectedVersion: operation.version,
          previousWorkerExited: false,
        });
        if (claimed === null) return (yield* history.rollback(operation.id)) ?? operation;
        return yield* runRollback(claimed, token, input.actor);
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "RollbackRefusedError"
            ? error
            : rollbackRefused("forbidden", error.message),
        ),
      ),
    );

  const recoverRollback = (input: {
    readonly actor: string;
    readonly operationId: HistoryOperationId;
    readonly expectedProgressVersion: number;
    readonly action: "finish" | "restoreSaved";
  }) =>
    recoverSessionRollback(
      input,
      history,
      (operation, recheck) =>
        owned(operation.intent.sessionId)(
          Effect.gen(function* () {
            if (liveRollbacks.has(operation.id))
              return yield* rollbackRefused(
                "busy",
                "This rollback continuation is still running. Read its receipt before recovering it.",
              );
            yield* recheck;
            const session = yield* sessions.byId(operation.intent.sessionId);
            if (input.action === "finish") yield* requireSharedLoginHolder(session, input.actor);
            if (
              input.action === "finish" &&
              (!isConversationHarness(session.harness) ||
                (yield* personPlatform.loginOf(input.actor, session.harness))._tag !== "active")
            )
              return yield* rollbackRefused(
                "login_required",
                "Connect your own provider login before finishing this rollback.",
              );
            if (session.sealantWorkspaceId === null) return;
            const lookup = yield* lookupWorkspace(session.sealantWorkspaceId);
            if (lookup.kind === "gone") return;
            if (lookup.kind !== "found")
              return yield* rollbackRefused(
                "authority_uncertain",
                "The prior workspace could not be observed. Its rollback remains held.",
              );
            yield* recheck;
            if (capture !== null) {
              const reading = yield* observeCaptureFlush(
                session,
                lookup.workspace,
                "rollback recovery",
                drainPolicy.landingStopWait,
                "final",
              );
              if (reading === null || !captureSaved(reading))
                return yield* rollbackRefused(
                  "authority_uncertain",
                  "The prior workspace has not completed its final capture. It remains retained for recovery.",
                );
            }
            yield* recheck;
            const options = yield* stopOptionsFor(session.id, lookup.workspace);
            const stopped = yield* sealant.stopWorkspace(lookup.workspace.id, options);
            if (stopped.state !== "stopped")
              return yield* rollbackRefused(
                "authority_uncertain",
                `The prior workspace reports ${stopped.state}. Retry recovery after its exit is observed.`,
              );
          }).pipe(
            Effect.mapError((error) =>
              error._tag === "RollbackRefusedError"
                ? error
                : rollbackRefused("authority_uncertain", error.message),
            ),
          ),
        ),
      (claimed, token) => owned(claimed.intent.sessionId)(runRollback(claimed, token, input.actor)),
    );
  return {
    rollbackSession,
    recoverRollback,
    checkpointNow,
    landingCheckpoint,
    flushCaptures,
    editWorktreeBranch,
    commitWorktreeAsOwner,
    restoreCheckpointAsOwner,
    pullWorktreeAsOwner,
    writeWorktreeFile,
  };
});

/** What Deliveries offers the rest of the engine. */
export interface DeliveriesShape {
  readonly rollbackSession: (input: {
    readonly actor: string;
    readonly commandId: string;
    readonly request: RollbackRequest;
  }) => Effect.Effect<
    {
      readonly createdAt: Date;
      readonly updatedAt: Date;
      readonly id: HistoryOperationId;
      readonly organizationId: OrganizationId;
      readonly commandId: string;
      readonly intent: {
        readonly kind: "rollback";
        readonly sessionId: SessionId;
        readonly projectId: ProjectId;
        readonly worktreeId: WorktreeId;
        readonly targetBoundaryId: TurnBoundaryId;
        readonly from: { readonly historyRevision: number; readonly worktreeEpoch: number };
        readonly toRevision: number;
        readonly restoreFiles: boolean;
        readonly removedTurnIds: readonly AgentTurnId[];
        readonly candidateKey: string;
      };
      readonly actorId: string;
      readonly generation: number;
      readonly intentDigest: string;
      readonly request: {
        readonly at: { readonly checkpointId: CheckpointId; readonly boundaryId: TurnBoundaryId };
        readonly sessionId: SessionId;
        readonly expected: { readonly historyRevision: number; readonly worktreeEpoch: number };
        readonly restoreFiles?: boolean | undefined;
      };
      readonly progress:
        | { readonly kind: "admitted" }
        | { readonly kind: "saving" }
        | { readonly recoveryId: RollbackRecoveryId; readonly kind: "saved" }
        | { readonly recoveryId: RollbackRecoveryId; readonly kind: "preparingNative" }
        | {
            readonly candidate: {
              readonly provider: "codex" | "claude";
              readonly providerSessionId: string;
              readonly ownerId: string;
              readonly key: string;
              readonly location: "holderHome" | "revisionHome";
              readonly verifiedDigest: string;
            };
            readonly recoveryId: RollbackRecoveryId;
            readonly kind: "nativeReady";
          }
        | {
            readonly candidate: {
              readonly provider: "codex" | "claude";
              readonly providerSessionId: string;
              readonly ownerId: string;
              readonly key: string;
              readonly location: "holderHome" | "revisionHome";
              readonly verifiedDigest: string;
            };
            readonly recoveryId: RollbackRecoveryId;
            readonly kind: "restoringFiles";
          }
        | {
            readonly evidenceDigest: string;
            readonly evidence: {
              readonly key: string;
              readonly sha256: string;
              readonly byteLength: number;
            };
            readonly filesChanged: boolean;
            readonly candidate: {
              readonly provider: "codex" | "claude";
              readonly providerSessionId: string;
              readonly ownerId: string;
              readonly key: string;
              readonly location: "holderHome" | "revisionHome";
              readonly verifiedDigest: string;
            };
            readonly recoveryId: RollbackRecoveryId;
            readonly kind: "readyToPublish";
          }
        | {
            readonly kind: "complete";
            readonly result: {
              readonly recoveryId: RollbackRecoveryId;
              readonly targetBoundaryId: TurnBoundaryId;
              readonly position: {
                readonly historyRevision: number;
                readonly worktreeEpoch: number;
              };
              readonly files: "restored" | "unchanged";
              readonly native: "replaced" | "already_at_boundary";
              readonly publishedAt: Date;
            };
          }
        | {
            readonly reason: {
              readonly code:
                | "boundary_unavailable"
                | "stale_revision"
                | "busy"
                | "queued_work"
                | "forbidden"
                | "login_required"
                | "unsupported_native_format"
                | "unsupported_file_state"
                | "file_conflict"
                | "save_incomplete"
                | "native_preparation_failed"
                | "authority_uncertain"
                | "actor_revoked"
                | "command_conflict"
                | "recovery_required";
              readonly message: string;
            };
            readonly kind: "failed";
            readonly recoveryId: RollbackRecoveryId | null;
            readonly originalStateEvidence?:
              | { readonly key: string; readonly sha256: string; readonly byteLength: number }
              | undefined;
          }
        | {
            readonly reason: {
              readonly code:
                | "boundary_unavailable"
                | "stale_revision"
                | "busy"
                | "queued_work"
                | "forbidden"
                | "login_required"
                | "unsupported_native_format"
                | "unsupported_file_state"
                | "file_conflict"
                | "save_incomplete"
                | "native_preparation_failed"
                | "authority_uncertain"
                | "actor_revoked"
                | "command_conflict"
                | "recovery_required";
              readonly message: string;
            };
            readonly kind: "recoveryRequired";
            readonly recoveryId: RollbackRecoveryId | null;
            readonly resume?:
              | { readonly kind: "admitted" }
              | { readonly kind: "saving" }
              | { readonly recoveryId: RollbackRecoveryId; readonly kind: "saved" }
              | { readonly recoveryId: RollbackRecoveryId; readonly kind: "preparingNative" }
              | {
                  readonly candidate: {
                    readonly provider: "codex" | "claude";
                    readonly providerSessionId: string;
                    readonly ownerId: string;
                    readonly key: string;
                    readonly location: "holderHome" | "revisionHome";
                    readonly verifiedDigest: string;
                  };
                  readonly recoveryId: RollbackRecoveryId;
                  readonly kind: "nativeReady";
                }
              | {
                  readonly candidate: {
                    readonly provider: "codex" | "claude";
                    readonly providerSessionId: string;
                    readonly ownerId: string;
                    readonly key: string;
                    readonly location: "holderHome" | "revisionHome";
                    readonly verifiedDigest: string;
                  };
                  readonly recoveryId: RollbackRecoveryId;
                  readonly kind: "restoringFiles";
                }
              | {
                  readonly evidenceDigest: string;
                  readonly evidence: {
                    readonly key: string;
                    readonly sha256: string;
                    readonly byteLength: number;
                  };
                  readonly filesChanged: boolean;
                  readonly candidate: {
                    readonly provider: "codex" | "claude";
                    readonly providerSessionId: string;
                    readonly ownerId: string;
                    readonly key: string;
                    readonly location: "holderHome" | "revisionHome";
                    readonly verifiedDigest: string;
                  };
                  readonly recoveryId: RollbackRecoveryId;
                  readonly kind: "readyToPublish";
                }
              | undefined;
            readonly observedEvidence?:
              | { readonly key: string; readonly sha256: string; readonly byteLength: number }
              | undefined;
          };
      readonly version: number;
      readonly nativeAttempts?:
        | readonly { readonly key: string; readonly actorId: string; readonly generation: number }[]
        | undefined;
      readonly recoveryAttempt?:
        | {
            readonly actorId: string;
            readonly action: "finish" | "restoreSaved";
            readonly requestedAt: Date;
          }
        | undefined;
    },
    RollbackRefusedError,
    never
  >;
  readonly recoverRollback: (input: {
    readonly actor: string;
    readonly operationId: HistoryOperationId;
    readonly expectedProgressVersion: number;
    readonly action: "finish" | "restoreSaved";
  }) => Effect.Effect<
    {
      readonly createdAt: Date;
      readonly updatedAt: Date;
      readonly id: HistoryOperationId;
      readonly organizationId: OrganizationId;
      readonly commandId: string;
      readonly intent: {
        readonly kind: "rollback";
        readonly sessionId: SessionId;
        readonly projectId: ProjectId;
        readonly worktreeId: WorktreeId;
        readonly targetBoundaryId: TurnBoundaryId;
        readonly from: { readonly historyRevision: number; readonly worktreeEpoch: number };
        readonly toRevision: number;
        readonly restoreFiles: boolean;
        readonly removedTurnIds: readonly AgentTurnId[];
        readonly candidateKey: string;
      };
      readonly actorId: string;
      readonly generation: number;
      readonly intentDigest: string;
      readonly request: {
        readonly at: { readonly checkpointId: CheckpointId; readonly boundaryId: TurnBoundaryId };
        readonly sessionId: SessionId;
        readonly expected: { readonly historyRevision: number; readonly worktreeEpoch: number };
        readonly restoreFiles?: boolean | undefined;
      };
      readonly progress:
        | { readonly kind: "admitted" }
        | { readonly kind: "saving" }
        | { readonly recoveryId: RollbackRecoveryId; readonly kind: "saved" }
        | { readonly recoveryId: RollbackRecoveryId; readonly kind: "preparingNative" }
        | {
            readonly candidate: {
              readonly provider: "codex" | "claude";
              readonly providerSessionId: string;
              readonly ownerId: string;
              readonly key: string;
              readonly location: "holderHome" | "revisionHome";
              readonly verifiedDigest: string;
            };
            readonly recoveryId: RollbackRecoveryId;
            readonly kind: "nativeReady";
          }
        | {
            readonly candidate: {
              readonly provider: "codex" | "claude";
              readonly providerSessionId: string;
              readonly ownerId: string;
              readonly key: string;
              readonly location: "holderHome" | "revisionHome";
              readonly verifiedDigest: string;
            };
            readonly recoveryId: RollbackRecoveryId;
            readonly kind: "restoringFiles";
          }
        | {
            readonly evidenceDigest: string;
            readonly evidence: {
              readonly key: string;
              readonly sha256: string;
              readonly byteLength: number;
            };
            readonly filesChanged: boolean;
            readonly candidate: {
              readonly provider: "codex" | "claude";
              readonly providerSessionId: string;
              readonly ownerId: string;
              readonly key: string;
              readonly location: "holderHome" | "revisionHome";
              readonly verifiedDigest: string;
            };
            readonly recoveryId: RollbackRecoveryId;
            readonly kind: "readyToPublish";
          }
        | {
            readonly kind: "complete";
            readonly result: {
              readonly recoveryId: RollbackRecoveryId;
              readonly targetBoundaryId: TurnBoundaryId;
              readonly position: {
                readonly historyRevision: number;
                readonly worktreeEpoch: number;
              };
              readonly files: "restored" | "unchanged";
              readonly native: "replaced" | "already_at_boundary";
              readonly publishedAt: Date;
            };
          }
        | {
            readonly reason: {
              readonly code:
                | "boundary_unavailable"
                | "stale_revision"
                | "busy"
                | "queued_work"
                | "forbidden"
                | "login_required"
                | "unsupported_native_format"
                | "unsupported_file_state"
                | "file_conflict"
                | "save_incomplete"
                | "native_preparation_failed"
                | "authority_uncertain"
                | "actor_revoked"
                | "command_conflict"
                | "recovery_required";
              readonly message: string;
            };
            readonly kind: "failed";
            readonly recoveryId: RollbackRecoveryId | null;
            readonly originalStateEvidence?:
              | { readonly key: string; readonly sha256: string; readonly byteLength: number }
              | undefined;
          }
        | {
            readonly reason: {
              readonly code:
                | "boundary_unavailable"
                | "stale_revision"
                | "busy"
                | "queued_work"
                | "forbidden"
                | "login_required"
                | "unsupported_native_format"
                | "unsupported_file_state"
                | "file_conflict"
                | "save_incomplete"
                | "native_preparation_failed"
                | "authority_uncertain"
                | "actor_revoked"
                | "command_conflict"
                | "recovery_required";
              readonly message: string;
            };
            readonly kind: "recoveryRequired";
            readonly recoveryId: RollbackRecoveryId | null;
            readonly resume?:
              | { readonly kind: "admitted" }
              | { readonly kind: "saving" }
              | { readonly recoveryId: RollbackRecoveryId; readonly kind: "saved" }
              | { readonly recoveryId: RollbackRecoveryId; readonly kind: "preparingNative" }
              | {
                  readonly candidate: {
                    readonly provider: "codex" | "claude";
                    readonly providerSessionId: string;
                    readonly ownerId: string;
                    readonly key: string;
                    readonly location: "holderHome" | "revisionHome";
                    readonly verifiedDigest: string;
                  };
                  readonly recoveryId: RollbackRecoveryId;
                  readonly kind: "nativeReady";
                }
              | {
                  readonly candidate: {
                    readonly provider: "codex" | "claude";
                    readonly providerSessionId: string;
                    readonly ownerId: string;
                    readonly key: string;
                    readonly location: "holderHome" | "revisionHome";
                    readonly verifiedDigest: string;
                  };
                  readonly recoveryId: RollbackRecoveryId;
                  readonly kind: "restoringFiles";
                }
              | {
                  readonly evidenceDigest: string;
                  readonly evidence: {
                    readonly key: string;
                    readonly sha256: string;
                    readonly byteLength: number;
                  };
                  readonly filesChanged: boolean;
                  readonly candidate: {
                    readonly provider: "codex" | "claude";
                    readonly providerSessionId: string;
                    readonly ownerId: string;
                    readonly key: string;
                    readonly location: "holderHome" | "revisionHome";
                    readonly verifiedDigest: string;
                  };
                  readonly recoveryId: RollbackRecoveryId;
                  readonly kind: "readyToPublish";
                }
              | undefined;
            readonly observedEvidence?:
              | { readonly key: string; readonly sha256: string; readonly byteLength: number }
              | undefined;
          };
      readonly version: number;
      readonly nativeAttempts?:
        | readonly { readonly key: string; readonly actorId: string; readonly generation: number }[]
        | undefined;
      readonly recoveryAttempt?:
        | {
            readonly actorId: string;
            readonly action: "finish" | "restoreSaved";
            readonly requestedAt: Date;
          }
        | undefined;
    },
    RollbackRefusedError,
    never
  >;
  readonly checkpointNow: (
    sessionId: SessionId,
    trigger:
      | "restore"
      | "session-start"
      | "command-settle"
      | "turn-boundary"
      | "review-open"
      | "user-mark"
      | "proof-capture"
      | "restore-save",
  ) => Effect.Effect<Checkpoint, SessionNotFoundError | GitError | ProjectNotFoundError, never>;
  readonly landingCheckpoint: (
    sessionId: SessionId,
    trigger:
      | "restore"
      | "session-start"
      | "command-settle"
      | "turn-boundary"
      | "review-open"
      | "user-mark"
      | "proof-capture"
      | "restore-save",
  ) => Effect.Effect<
    {
      readonly checkpoint: Checkpoint;
      readonly captureId: string | null;
      readonly gitHead: Sha | null;
    },
    SessionNotFoundError | GitError | ProjectNotFoundError | CapturesBehindError,
    never
  >;
  readonly flushCaptures: (
    sessionId: SessionId,
    why: string,
  ) => Effect.Effect<CaptureFlushObservation, SessionNotFoundError, never>;
  readonly editWorktreeBranch: (
    sessionId: SessionId,
    actor: string,
    action: WorktreeBranchAction,
  ) => Effect.Effect<WorktreeBranchResult, WorktreeGitRefused>;
  readonly commitWorktreeAsOwner: (
    sessionId: SessionId,
    actor: string,
    input: WorktreeCommitRequest,
    generate: (context: WorktreeCommitContext) => Effect.Effect<string, WorktreeGitRefused>,
  ) => Effect.Effect<WorktreeCommitResult, WorktreeGitRefused>;
  readonly restoreCheckpointAsOwner: (
    sessionId: SessionId,
    checkpointId: CheckpointId,
    actor: string,
  ) => Effect.Effect<CheckpointRestore, WorktreeGitRefused>;
  readonly pullWorktreeAsOwner: (
    sessionId: SessionId,
    actor: string,
  ) => Effect.Effect<WorktreePullResult, WorktreeGitRefused>;
  readonly writeWorktreeFile: (
    sessionId: SessionId,
    relative: string,
    contents: string,
    sender: string,
  ) => Effect.Effect<
    void,
    | SessionNotFoundError
    | ProjectNotFoundError
    | SealantPlatformError
    | WorkspaceFileError
    | LaunchStepFailedError
    | LaunchRefusedError,
    never
  >;
}

/**
 * A session's change as it leaves: checkpoints for landing, worktree git, file writes and
 * rollbacks.
 */
export class Deliveries extends Context.Service<Deliveries, DeliveriesShape>()(
  "@mend/sessions/engine/Deliveries",
) {
  static readonly make: Effect.Effect<DeliveriesShape, never, DeliveriesRequirementsNoDeps> = build;
  static readonly layerNoDeps: Layer.Layer<Deliveries, never, DeliveriesRequirementsNoDeps> =
    Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<Deliveries, never, DeliveriesRequirements> =
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ExecutorIdentity.layer,
          LeaseHolderFlushes.layer,
          ExecutorEndWrites.layer,
          WorktreeLeases.layer,
          DrainRegistry.layer,
          WorkspaceLookups.layer,
          CaptureObservations.layer,
          EvidenceFences.layer,
          ExecutorLayouts.layer,
          Checkpoints.layer,
          WorkspaceProvisioning.layer,
          WorkspaceServices.layer,
          ProcessWatch.layer,
          SessionReconciles.layer,
          ServiceStarts.layer,
          SessionLaunches.layer,
          SessionProvisioning.layer,
          Conversations.layer,
        ),
      ),
    );
}
