import { SessionsRepo, ProjectsRepo, SessionHistoryRepo, OrganizationsRepo } from "@mend/db";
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
import { SealantClient, PersonLayoutPlatform } from "@mend/sealant";
import { Effect, Context, Layer } from "effect";

import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import { isConversationHarness } from "../../conversation-home.ts";
import { recoverSessionRollback } from "../../session-rollback.ts";
import { CaptureObservations } from "../capture/capture-observations.ts";
import { EvidenceFences } from "../capture/evidence-fences.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import { rollbackRefused } from "../executors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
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
    RollbackRefusedError,
    never
  >;
}

/** A person's rollback of a session to an earlier turn, and its recovery after a failure. */
export class SessionRollbacks extends Context.Service<SessionRollbacks, SessionRollbacksShape>()(
  "@mend/sessions/engine/deliveries/SessionRollbacks",
) {
  static readonly make: Effect.Effect<
    SessionRollbacksShape,
    never,
    | SealantClient
    | CaptureDrainPolicy
    | SessionsRepo
    | ProjectsRepo
    | SessionHistoryRepo
    | OrganizationsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | WorkspaceLookups
    | CaptureObservations
    | EvidenceFences
    | ExecutorLayouts
    | RollbackRuns
  > = Effect.gen(function* () {
    const sealant = yield* SealantClient;

    const drainPolicy = yield* CaptureDrainPolicy;

    const sessions = yield* SessionsRepo;

    const projects = yield* ProjectsRepo;

    const history = yield* SessionHistoryRepo;

    const organizations = yield* OrganizationsRepo;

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
        (claimed, token) =>
          owned(claimed.intent.sessionId)(runRollback(claimed, token, input.actor)),
      );

    return SessionRollbacks.of({ rollbackSession, recoverRollback });
  });
  static readonly layerNoDeps: Layer.Layer<
    SessionRollbacks,
    never,
    | SealantClient
    | CaptureDrainPolicy
    | SessionsRepo
    | ProjectsRepo
    | SessionHistoryRepo
    | OrganizationsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | WorkspaceLookups
    | CaptureObservations
    | EvidenceFences
    | ExecutorLayouts
    | RollbackRuns
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<SessionRollbacks, never, any> = memoizedLayer(() =>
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
