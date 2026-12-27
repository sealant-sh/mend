import {
  SessionsRepo,
  ProjectRepositories,
  ProjectsRepo,
  SessionHistoryRepo,
  SessionRollbacksRepo,
  SessionRollbackWorkersRepo,
  OrganizationMembersRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type UserGitAuthorRepo,
  type HarnessLayoutsRepo,
  type HotWorkspacesRepo,
  type AgentMemoryRepo,
  type SessionProcessesRepo,
  type ServicesRepo,
  type CheckpointsRepo,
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
  type OrganizationsRepo,
  type PreviewControlsRepo,
  type LinuxIdentitiesRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionExecutorsRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import {
  type SessionId,
  type OrganizationId,
  type ProjectId,
  type WorktreeId,
  type AgentTurnId,
  type CheckpointId,
} from "@mend/domain";
import {
  type RollbackRefusedError,
  type RollbackRequest,
  type HistoryOperationId,
  captureSaved,
  type TurnBoundaryId,
  type RollbackRecoveryId,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantWorkspaces,
} from "@mend/sealant";
import {
  type DeploymentConfig,
  type SecretCipher,
  type SourcePolicy,
  type MendKeys,
  type AgentBridge,
  type DotfilesStore,
} from "@mend/store";
import { Effect, Context, Layer } from "effect";

import { type AccessPolicyStore, type AccessPolicies } from "../../access-policy.ts";
import { CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import { isConversationHarness } from "../../conversation-home.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { recoverSessionRollback } from "../../session-rollback.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { CaptureObservations } from "../capture/capture-observations.ts";
import { EvidenceFences } from "../capture/evidence-fences.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import { rollbackRefused } from "../executors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { RollbackRuns } from "./rollback-runs.ts";

/** A person's rollback of a session to an earlier turn, and its recovery after a failure. */
export interface SessionRollbacksShape {
  /** A request owns one continuation. Replayed requests read the durable original receipt. */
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
    },
    RollbackRefusedError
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
    },
    RollbackRefusedError
  >;
}

/** A person's rollback of a session to an earlier turn, and its recovery after a failure. */
export class SessionRollbacks extends Context.Service<SessionRollbacks, SessionRollbacksShape>()(
  "@mend/sessions/engine/deliveries/SessionRollbacks",
) {
  static readonly make: Effect.Effect<
    SessionRollbacksShape,
    never,
    | SealantPlatformServices
    | CaptureDrainPolicy
    | PersonLayoutPlatform
    | SessionPrincipals
    | WorkspaceLookups
    | CaptureObservations
    | EvidenceFences
    | ExecutorLayouts
    | RollbackRuns
    | OrganizationMembersRepo
    | SessionHistoryRepo
    | SessionRollbackWorkersRepo
    | SessionRollbacksRepo
    | SessionsRepo
    | ProjectsRepo
  > = Effect.gen(function* () {
    const sealantWorkspaces = yield* SealantWorkspaces;
    const drainPolicy = yield* CaptureDrainPolicy;
    const sessions = yield* SessionsRepo;
    const projects = yield* ProjectsRepo;
    const sessionRollbacks = yield* SessionRollbacksRepo;
    const sessionRollbackWorkers = yield* SessionRollbackWorkersRepo;
    const history = yield* SessionHistoryRepo;
    const organizations = yield* OrganizationMembersRepo;
    const personPlatform = yield* PersonLayoutPlatform;
    const { capture, owned } = yield* SessionPrincipals;
    const { lookupWorkspace } = yield* WorkspaceLookups;
    const { observeCaptureFlush } = yield* CaptureObservations;
    const { stopOptionsFor } = yield* EvidenceFences;
    const { requireSharedLoginHolder } = yield* ExecutorLayouts;
    const { runRollback, liveRollbacks } = yield* RollbackRuns;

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
          const operation = yield* sessionRollbacks.admitRollback({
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
          const claimed = yield* sessionRollbackWorkers.claimRollback({
            operationId: operation.id,
            token,
            expectedVersion: operation.version,
            previousWorkerExited: false,
          });
          if (claimed === null)
            return (yield* sessionRollbacks.rollback(operation.id)) ?? operation;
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
        { rollbacks: sessionRollbacks, workers: sessionRollbackWorkers },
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
              const stopped = yield* sealantWorkspaces.stopWorkspace(lookup.workspace.id, options);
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
        (claimed, token) =>
          owned(claimed.intent.sessionId)(runRollback(claimed, token, input.actor)),
      );

    return SessionRollbacks.of({ rollbackSession, recoverRollback });
  });
  static readonly layerNoDeps: Layer.Layer<
    SessionRollbacks,
    never,
    | SealantPlatformServices
    | CaptureDrainPolicy
    | PersonLayoutPlatform
    | SessionPrincipals
    | WorkspaceLookups
    | CaptureObservations
    | EvidenceFences
    | ExecutorLayouts
    | RollbackRuns
    | OrganizationMembersRepo
    | SessionHistoryRepo
    | SessionRollbackWorkersRepo
    | SessionRollbacksRepo
    | SessionsRepo
    | ProjectsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SessionRollbacks,
    never,
    | SealantPlatformServices
    | CaptureDrainPolicy
    | PersonLayoutPlatform
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | HarnessLayoutConfig
    | HotWorkspacesRepo
    | SessionRepository
    | ProtocolHost
    | ProtocolTurns
    | ServicesRepo
    | CheckpointsRepo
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
    | ResourceRuntime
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
    | ExecutorRetirementsRepo
    | SharedConversationsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbackWorkersRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionExecutorEvidenceRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationItemsRepo
    | ConversationProtocolStateRepo
    | ConversationRequestsRepo
    | ConversationSteersRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ComputePlacement
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ExecutorLayouts.layer,
          WorkspaceLookups.layer,
          CaptureObservations.layer,
          EvidenceFences.layer,
          RollbackRuns.layer,
        ),
      ),
    ),
  );
}
