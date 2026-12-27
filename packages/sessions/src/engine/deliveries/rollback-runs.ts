import * as path from "node:path";

import {
  SessionsRepo,
  ProjectRepositories,
  ProjectsRepo,
  SessionProcessesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  SessionRollbacksRepo,
  SessionRollbackWorkersRepo,
  SharedConversationsRepo,
  ServicesRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type OrganizationsRepo,
  type UserGitAuthorRepo,
  type EventPublisher,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type DopplerRepo,
  type ServiceForwardsRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type ProjectServiceRecipesRepo,
  type HotWorkspacesRepo,
  type AgentMemoryRepo,
  type SetupRunsRepo,
  type WorktreesRepo,
  type McpServersRepo,
  type SessionRunsRepo,
  type SessionPagesRepo,
  type WorktreeChangesRepo,
  type RemovalFencesRepo,
  type InstanceRolesRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type SecretFilesRepo,
  type ScreensRepo,
  type ImportedConversationsRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type SessionRepositoriesRepo,
  type FoldersRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type MessageSettingsRepo,
  type SessionGitOpsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type HarnessLayoutsRepo,
  type LinuxIdentitiesRepo,
  type ExecutorRetirementsRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionExecutorsRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import {
  type SessionId,
  SealantWorkspaceId,
  type ServiceId,
  Sha,
  type OrganizationId,
  type ProjectId,
  type WorktreeId,
  type AgentTurnId,
  type CheckpointId,
} from "@mend/domain";
import {
  type RollbackOperation,
  type SessionProcess,
  type HistoryNativeBinding,
  type RollbackRefusedError,
  type HistoryOperationId,
  type TurnBoundaryId,
  type RollbackRecoveryId,
  sessionRootOf,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import {
  makeFsBlobStore,
  type DeploymentConfig,
  type SecretCipher,
  type SourcePolicy,
  type MendKeys,
  type AgentBridge,
  type DotfilesStore,
} from "@mend/store";
import { Effect, Context, Layer } from "effect";

import { type AccessPolicyStore, type AccessPolicies } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import {
  isConversationHarness,
  conversationDirOf,
  conversationQuiescenceScript,
  parseConversationReport,
} from "../../conversation-home.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { savedDirOf } from "../../harness-layout.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { historyBindingPaths } from "../../history-binding.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import {
  type RollbackFileAuthority,
  hydrateRollbackTarget,
  hydrateRollbackRecovery,
} from "../../rollback-files.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { continueSessionRollback, type RollbackRuntime } from "../../session-rollback.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { ExecutorEndWrites } from "../capture/executor-end-writes.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { WorktreeLeases } from "../capture/worktree-leases.ts";
import { WorkspaceWakes } from "../conversations/workspace-wakes.ts";
import { SYSTEM_START } from "../deliveries.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { rollbackRefused } from "../executors.ts";
import { Checkpoints } from "../executors/checkpoints.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { NativeHistories } from "../provisioning/native-histories.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { WORKSPACE_STOP } from "../service-starts.ts";
import { ServiceStops } from "../service-starts/service-stops.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { ChangeCheckpoints } from "./change-checkpoints.ts";
import { RollbackNatives } from "./rollback-natives.ts";

/** One rollback's continuation, from its claim to the published history, and the rollbacks running in this process. */
export interface RollbackRunsShape {
  readonly runRollback: (
    claimed: RollbackOperation,
    token: string,
    actor: string,
  ) => Effect.Effect<{
    readonly createdAt: Date;
    readonly updatedAt: Date;
    readonly id: HistoryOperationId;
    readonly organizationId: OrganizationId;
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
    readonly commandId: string;
    readonly intentDigest: string;
    readonly request: {
      readonly sessionId: SessionId;
      readonly at: { readonly checkpointId: CheckpointId; readonly boundaryId: TurnBoundaryId };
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
  }>;
  readonly liveRollbacks: Set<string>;
}

/** One rollback's continuation, from its claim to the published history, and the rollbacks running in this process. */
export class RollbackRuns extends Context.Service<RollbackRuns, RollbackRunsShape>()(
  "@mend/sessions/engine/deliveries/RollbackRuns",
) {
  static readonly make: Effect.Effect<
    RollbackRunsShape,
    never,
    | SealantPlatformServices
    | ProtocolHost
    | ServicesRepo
    | CheckpointsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | ExecutorIdentity
    | ExecutorEndWrites
    | WorktreeLeases
    | DrainRegistry
    | ExecutorLayouts
    | Checkpoints
    | WorkspaceFiles
    | NativeHistories
    | ProcessExits
    | ProcessWatch
    | ServiceStops
    | WorkspaceWakes
    | ChangeCheckpoints
    | RollbackNatives
    | SharedConversationsRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | SessionRollbackWorkersRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const sealantProcesses = yield* SealantProcesses;
    const protocolHost = yield* ProtocolHost;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const projectRepositories = yield* ProjectRepositories;
    const checkpoints = yield* CheckpointsRepo;
    const sessionRollbacks = yield* SessionRollbacksRepo;
    const sessionRollbackWorkers = yield* SessionRollbackWorkersRepo;
    const history = yield* SessionHistoryRepo;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* SharedConversationsRepo;
    const personPlatform = yield* PersonLayoutPlatform;
    const { capture } = yield* SessionPrincipals;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { revokeExecutorTokens } = yield* ExecutorEndWrites;
    const { releaseLeaseOfWorkspace } = yield* WorktreeLeases;
    const { adjustHold } = yield* DrainRegistry;

    const { requireSharedLoginHolder, executorLayoutOf, conversationSteps } =
      yield* ExecutorLayouts;

    const { withCheckpointWriter } = yield* Checkpoints;

    const { workspaceForSupportingProcess, writeWorkspaceFiles } = yield* WorkspaceFiles;
    const { unusedHistoryReplacement, boundNativePaths } = yield* NativeHistories;

    const { closeProcessPty } = yield* ProcessExits;
    const { reapWorkspaceProcesses } = yield* ProcessWatch;
    const { stopService, restartService } = yield* ServiceStops;
    const { wakeWorkspace } = yield* WorkspaceWakes;
    const { flushCaptures } = yield* ChangeCheckpoints;
    const { prepareRollbackNative } = yield* RollbackNatives;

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
              return yield* continueSessionRollback(
                claimed,
                token,
                { history, rollbacks: sessionRollbacks, workers: sessionRollbackWorkers },
                (checkWorker) =>
                  Effect.gen(function* () {
                    const session = yield* sessions.byId(operation.intent.sessionId);
                    // A boundary holds one repository's files, from before the worktree had several.
                    if (session.rootWorktreeId !== null)
                      return yield* rollbackRefused(
                        "unsupported_file_state",
                        "This worktree has several repositories now, and going back would restore only one. Nothing was changed.",
                      );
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
                              yield* requireSharedLoginHolder(
                                yield* sessions.byId(session.id),
                                actor,
                              );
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
                    if (
                      claimed.recoveryAttempt?.action !== "restoreSaved" &&
                      login._tag !== "active"
                    )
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
                    const repository = yield* projectRepositories.firstOf(session.projectId);
                    const binding = yield* (
                      history.nativeBinding?.(session.id) ?? Effect.succeed(null)
                    );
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
                    const targetBoundary = yield* history.boundary(
                      operation.intent.targetBoundaryId,
                    );
                    const observations = yield* history.observations(session.id);
                    const sourcePaths = new Set<string>();
                    for (const observation of observations)
                      if (
                        observation.kind === "ready" &&
                        observation.boundary.nativeSeedId !== null
                      ) {
                        const seed = yield* history.seed(observation.boundary.nativeSeedId);
                        for (const file of seed?.manifest.files ?? [])
                          sourcePaths.add(file.relativePath);
                      }
                    const blobs =
                      capture?.blobs ??
                      makeFsBlobStore(path.join(repository.storePath, "history-blobs"));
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
                      execute: (argv) =>
                        check().pipe(Effect.andThen(sealantProcesses.exec(workspace.id, argv))),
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
                        const observed = yield* sealantProcesses.exec(workspace.id, [
                          "sh",
                          "-c",
                          conversationQuiescenceScript({
                            sessionId: session.id,
                            processIds: rows.map((row) => row.id),
                          }),
                        ]);
                        if (
                          observed.exitCode !== 0 ||
                          !parseConversationReport(observed.stdout).empty
                        )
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
                        : ((yield* capture.chains.headOf(sessionRootOf(session)))?.head?.id ??
                            null);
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
                        const saved = yield* sessionRollbacks.recovery(operation.id);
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
                            if (
                              chain.some((checkpoint) => checkpoint.ref === recovery.checkpoint.ref)
                            )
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
                        prepareRollbackNative(
                          {
                            claimed,
                            actor,
                            check,
                            harness,
                            workspace,
                            workspaceId,
                            launchId,
                            session,
                            liveSession,
                            binding,
                            stopWriters,
                            setCandidate: (process) => {
                              candidateProcess = process;
                            },
                          },
                          current,
                          boundary,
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

    return RollbackRuns.of({ runRollback, liveRollbacks });
  });
  static readonly layerNoDeps: Layer.Layer<
    RollbackRuns,
    never,
    | SealantPlatformServices
    | ProtocolHost
    | ServicesRepo
    | CheckpointsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | ExecutorIdentity
    | ExecutorEndWrites
    | WorktreeLeases
    | DrainRegistry
    | ExecutorLayouts
    | Checkpoints
    | WorkspaceFiles
    | NativeHistories
    | ProcessExits
    | ProcessWatch
    | ServiceStops
    | WorkspaceWakes
    | ChangeCheckpoints
    | RollbackNatives
    | SharedConversationsRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | SessionRollbackWorkersRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    RollbackRuns,
    never,
    | SealantPlatformServices
    | ProtocolHost
    | ProtocolTurns
    | ServicesRepo
    | CheckpointsRepo
    | PersonLayoutPlatform
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | HarnessLayoutConfig
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | DopplerRepo
    | ServiceForwardsRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | SecretCipher
    | ProjectServiceRecipesRepo
    | SessionRepository
    | ResourceRuntime
    | CaptureDrainPolicy
    | HotWorkspacesRepo
    | SetupRunsRepo
    | WorktreesRepo
    | McpServersRepo
    | SessionRunsRepo
    | SessionPagesRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | RemovalFencesRepo
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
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
    | WorkspaceGitHooks
    | MessageSettingsRepo
    | SessionSocketHost
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | SessionRollbackWorkersRepo
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationItemsRepo
    | ConversationProtocolStateRepo
    | ConversationRequestsRepo
    | ConversationSteersRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ProjectRepositories
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ComputePlacement
    | ProjectsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ExecutorLayouts.layer,
          ProcessWatch.layer,
          ExecutorEndWrites.layer,
          WorktreeLeases.layer,
          WorkspaceWakes.layer,
          WorkspaceFiles.layer,
          NativeHistories.layer,
          DrainRegistry.layer,
          ExecutorIdentity.layer,
          SessionPrincipals.layer,
          ProcessExits.layer,
          ServiceStops.layer,
          Checkpoints.layer,
          ChangeCheckpoints.layer,
          RollbackNatives.layer,
        ),
      ),
    ),
  );
}
