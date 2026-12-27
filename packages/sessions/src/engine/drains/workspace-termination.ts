import type {
  OrganizationSettingsRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  WorktreesRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServicesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  ProjectRepositories,
  ProjectsRepo,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  InstanceRolesRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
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
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  LinuxIdentitiesRepo,
  SharedConversationsRepo,
  ExecutorRetirementsRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionExecutorsRepo,
  SessionLaunchRecordsRepo,
  SessionCaptureObservationsRepo,
  SessionExecutorEvidenceRepo,
  SessionListsRepo,
  SessionRecoveryReadsRepo,
} from "@mend/db";
import {
  type SessionNotFoundError,
  SessionRunsRepo,
  SessionsRepo,
  SessionCaptureDrainsRepo,
  SessionLifecycleRepo,
  SessionProcessesRepo,
  ScreensRepo,
  ServiceForwardsRepo,
  SetupRunsRepo,
  SessionChannelTokensRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationTurnsRepo,
  type ConversationTerminalTurnsRepo,
  type HarnessLayoutsRepo,
  type EventPublisher,
} from "@mend/db";
import { type SessionId, SealantWorkspaceId } from "@mend/domain";
import { type Session, type CaptureDrainReason } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { SealantWorkspaces } from "@mend/sealant";
import type { PersonLayoutPlatform, WorkspaceRef, SealantPlatformServices } from "@mend/sealant";
import { SealantPlatformError } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { Effect, Context, Layer } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { CaptureObservations } from "../capture/capture-observations.ts";
import { DeferredWork } from "../capture/deferred-work.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { EvidenceFences } from "../capture/evidence-fences.ts";
import { ExecutorEndWrites } from "../capture/executor-end-writes.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import { WorktreeLeases } from "../capture/worktree-leases.ts";
import { CLAIMED_STANDBY_WORDS, CLAIMED_STANDBY_ENDED } from "../drains.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { ProcessWatch } from "./process-watch.ts";
import { SessionReconcileLink } from "./reconcile-link.ts";

/** What WorkspaceTermination offers the rest of the engine. */
export interface WorkspaceTerminationShape {
  readonly terminateWorkspace: (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    options?: { readonly discardUnsaved: boolean },
  ) => Effect.Effect<
    | {
        readonly ended: false;
        readonly retained: { readonly reason: string | null; readonly recoverable: boolean | null };
        readonly saved: null;
      }
    | {
        readonly ended: boolean;
        readonly retained: null;
        readonly saved: { at: Date; n: number } | null;
      },
    SessionNotFoundError | SealantPlatformError
  >;
  readonly settleIfStopping: (sessionId: SessionId) => Effect.Effect<void>;
  readonly endDrain: (
    sessionId: SessionId,
    discarded?: { readonly at: Date; readonly by: string },
  ) => Effect.Effect<void>;
  readonly tidyAfterGone: (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<void, SessionNotFoundError>;
  readonly discardStandbyNeverClaimed: (
    session: Session,
    workspace: WorkspaceRef,
    reason: "stop" | "relaunch" | "replacement",
  ) => Effect.Effect<"terminated" | "kept" | null, SessionNotFoundError | SealantPlatformError>;
}

/**
 * Ending an executor once its drain decided: the stop Mend sends, the tidy after it is gone, the
 * end of a drain, and a claimed standby that never ran.
 */
export class WorkspaceTermination extends Context.Service<
  WorkspaceTermination,
  WorkspaceTerminationShape
>()("@mend/sessions/engine/drains/WorkspaceTermination") {
  static readonly make: Effect.Effect<
    WorkspaceTerminationShape,
    never,
    | SealantPlatformServices
    | EvidenceFences
    | ExecutorIdentity
    | CaptureObservations
    | DrainRegistry
    | DeferredWork
    | ExecutorEndWrites
    | WorktreeLeases
    | WorkspaceLookups
    | SessionReconcileLink
    | ExecutorWiring
    | ProcessWatch
    | SessionSocketHost
    | SessionCaptureDrainsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sessions = yield* SessionsRepo;
    const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const processes = yield* SessionProcessesRepo;
    const socketHost = yield* SessionSocketHost;
    const { terminating, workspaceInUse } = yield* DrainRegistry;
    const { withEvidenceLock, stopOptionsFor, executorSealOf } = yield* EvidenceFences;
    const { bindExecutorScope, unbindExecutorScope } = yield* ExecutorWiring;
    const { awaitTerminated } = yield* WorkspaceLookups;
    const { reapWorkspaceProcesses } = yield* ProcessWatch;
    const { revokeExecutorTokens, recordKept, removeIfRequested } = yield* ExecutorEndWrites;
    const { releaseLeaseOfWorkspace } = yield* WorktreeLeases;
    const { reconcileSession } = yield* SessionReconcileLink;
    const { standbyPlaceholderOf } = yield* ExecutorIdentity;
    const { readClaimedStandby } = yield* CaptureObservations;
    const { runDeferred } = yield* DeferredWork;

    /**
     * The terminate half: stop the workspace, watch for the platform to report it gone, reap
     * what ran in it, and only then release the lease — an executor still running under a
     * released lease would be fenced out mid-ship (sealantd registrar: 409 → WrongParent). Only
     * the platform's `stopped` (from the stop itself, or a terminal status or a 404 after it) is
     * a termination; `draining`, `kept` and `requested` are watched like any other answer. If
     * the termination is not observed in time the lease is left to lapse on its own, once the
     * executor's heartbeats stop, and the caller keeps the session's identity. True once
     * observed.
     */
    const terminateWorkspace = Effect.fn("SessionEngine.terminateWorkspace")(function* (
      sessionId: SessionId,
      workspace: WorkspaceRef,
      options?: { readonly discardUnsaved: boolean },
    ) {
      const workspaceId = SealantWorkspaceId.make(workspace.id);
      // Decided and sent under the executor's permit (cross-repo decision 18): no answer of it
      // is recorded between reading the evidence and the attestation reaching the platform.
      // Marked for as long as the permit is held across the platform's answer: a checkpoint
      // asks nothing of an executor being stopped (`flushLeaseHolder`).
      const { sent, answer } = yield* Effect.acquireUseRelease(
        Effect.sync(() => terminating.set(workspaceId, (terminating.get(workspaceId) ?? 0) + 1)),
        () =>
          withEvidenceLock(
            workspaceId,
            Effect.gen(function* () {
              const decided = yield* stopOptionsFor(sessionId, workspace, options);
              return {
                sent: decided,
                answer: yield* sealantWorkspaces.stopWorkspace(workspace.id, decided),
              };
            }),
          ),
        () =>
          Effect.sync(() => {
            const left = (terminating.get(workspaceId) ?? 1) - 1;
            if (left > 0) terminating.set(workspaceId, left);
            else terminating.delete(workspaceId);
          }),
      );
      const stopState = answer.state;
      if (answer.completion !== null) {
        yield* Effect.logInfo(
          `session engine: capture mode · completion sent · ${answer.completion.outcome}`,
        ).pipe(
          Effect.annotateLogs({
            sessionId,
            workspaceId,
            detail: answer.completion.detail,
            completion: sent?.completion === undefined ? null : JSON.stringify(sent.completion),
          }),
        );
      }
      // sealant keeps the executor for recovery: its disk holds work sealant cannot confirm saved.
      // Nothing ended; the drain reads `not saved · executor kept for recovery`.
      if (answer.retained !== null) {
        // A recovery boot flushes over capture.sock and dials nothing else: its session.sock
        // goes, and any tunnel through it closes.
        yield* bindExecutorScope(workspace, "recover");
        yield* Effect.logWarning(
          "session engine: capture mode · the platform keeps the executor for recovery",
        ).pipe(
          Effect.annotateLogs({
            sessionId,
            workspaceId,
            reason: answer.retained.reason,
            recoverable: answer.retained.recoverable,
          }),
        );
        return { ended: false, retained: answer.retained, saved: null } as const;
      }
      // The seal sealant accepted for this very stop: the executor was saved, as sealed.
      const attested = sent?.completion;
      const saved =
        answer.completion?.outcome === "accepted" &&
        attested !== undefined &&
        attested.sealedAt !== undefined
          ? { at: new Date(attested.sealedAt), n: attested.captureN }
          : null;
      const confirmed = stopState === "stopped" || (yield* awaitTerminated(workspaceId));
      yield* reapWorkspaceProcesses(workspaceId);
      const session = yield* sessions.byId(sessionId);
      // Ended with nothing attested on the stop (a launch whose worker died before `ready`:
      // the stop found no seal, and the platform's recovery boot sealed while it ended the
      // executor): the executor's own seal, standing, is the same fact. Read while the lease
      // still names the executor, so a session reads `… · saved at … · capture n` instead of
      // its launch's words alone (e2e run 9, RD).
      const sealedMeanwhile =
        saved === null && confirmed && options?.discardUnsaved !== true
          ? yield* executorSealOf(session, workspaceId)
          : null;
      if (confirmed) {
        // Only an end the platform confirmed takes the executor's channel and its token: one
        // it has not observed end may still ship, or be booted again to (e2e run 5).
        yield* socketHost.stop(sessionId);
        yield* unbindExecutorScope(workspace);
        yield* revokeExecutorTokens(sessionId, workspaceId);
        yield* releaseLeaseOfWorkspace(session, workspaceId);
      } else {
        yield* Effect.logWarning(
          `session engine: workspace stop asked · ${stopState} · termination not observed yet · the lease lapses on its own`,
        ).pipe(Effect.annotateLogs({ sessionId, workspaceId, stopState }));
      }
      return {
        ended: confirmed,
        retained: null,
        saved:
          saved ??
          (sealedMeanwhile === null
            ? null
            : { at: sealedMeanwhile.sealedAt, n: sealedMeanwhile.n }),
      } as const;
    });

    /**
     * A `stopping` session whose drain has ended settles now (`SessionLifecycleRepo.settle`): its
     * workspace's termination was observed, or something reopened it (the fold reads `idle`).
     */
    const settleIfStopping = Effect.fnUntraced(function* (sessionId: SessionId) {
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session === null || session.status !== "stopping" || session.captureDrain !== null) {
        return;
      }
      yield* reconcileSession(sessionId, { sweep: false }).pipe(
        Effect.catchTag("SessionNotFoundError", () => Effect.void),
      );
    });

    /**
     * The drain is over (saved and terminated, gone, in use, or discarded): settle what it held.
     * A discard stays on the session: `stopped · unsaved work discarded by … at …`.
     */
    const endDrain = Effect.fnUntraced(function* (
      sessionId: SessionId,
      discarded?: { readonly at: Date; readonly by: string },
    ) {
      yield* sessionCaptureDrains.endCaptureDrain(sessionId, discarded);
      yield* settleIfStopping(sessionId);
    });

    /** The platform ended it already: nothing to save or stop; tidy up behind it. */
    const tidyAfterGone = Effect.fnUntraced(function* (
      sessionId: SessionId,
      workspaceId: SealantWorkspaceId,
    ) {
      yield* reapWorkspaceProcesses(workspaceId);
      yield* socketHost.stop(sessionId);
      yield* revokeExecutorTokens(sessionId, workspaceId);
      const session = yield* sessions.byId(sessionId);
      yield* releaseLeaseOfWorkspace(session, workspaceId);
      if (session.captureDrain !== null) yield* sessionCaptureDrains.endCaptureDrain(sessionId);
      yield* settleIfStopping(sessionId);
    });

    /**
     * A drain's look at a claimed standby whose re-plan never took (SLNT-1053), before it asks
     * a final flush that cannot save: such a standby captures only under its placeholder, whose
     * every upload Mend's capture route refuses (`standbyApiFor`), and on the box its final
     * flush never answered and the drain kept it for good. It holds nothing of any session when
     * all of these hold, each read with the drain's intent already durable, so a join that looks
     * after it stays out (`leaseHolderWorkspace`) and one that looked before is seen here:
     * - the executor is a claimed standby (`standbyPlaceholderOf`);
     * - Mend never started a process in it, live or ended, and nothing holds it now
     *   (`workspaceInUse`): a launch starts nothing in a standby before its re-plan answers
     *   (e2e9 F-B), so only a join could have;
     * - its own status names its placeholder (`readClaimedStandby`): the re-plan never took.
     * Then it is discarded, as an unclaimed standby is, and the drain reads `terminated` once
     * the end is observed. Null: not such a standby, or one Mend could not read, and the drain
     * goes on as before.
     */
    const discardStandbyNeverClaimed = Effect.fnUntraced(function* (
      session: Session,
      workspace: WorkspaceRef,
      reason: CaptureDrainReason,
    ) {
      const workspaceId = SealantWorkspaceId.make(workspace.id);
      const placeholder = yield* standbyPlaceholderOf(session, workspaceId);
      if (placeholder === null) return null;
      if (yield* processes.existsForWorkspace(workspaceId)) return null;
      if ((yield* workspaceInUse(workspaceId)) > 0) return null;
      const identity = yield* readClaimedStandby(session, workspace, placeholder, null);
      if (identity !== "standby") return null;
      const annotations = { sessionId: session.id, workspaceId, reason };
      yield* Effect.logInfo(
        "session engine: capture drain · the claimed standby never took this session's worktree and nothing ran in it · discarding it",
      ).pipe(Effect.annotateLogs({ ...annotations, epoch: placeholder.epoch }));
      // What a Stop put off has no capture of this executor's to read: none was registered.
      yield* runDeferred(workspaceId, "refused", null, true);
      const terminated = yield* terminateWorkspace(session.id, workspace, {
        discardUnsaved: true,
      });
      if (!terminated.ended) {
        yield* recordKept(
          session.id,
          workspaceId,
          terminated.retained?.reason ??
            "the claimed standby's discard is asked · its end is not observed yet",
          terminated.retained !== null,
        );
        return "kept" as const;
      }
      yield* Effect.logInfo(
        "session engine: capture drain · the claimed standby ended · nothing of the session was on it",
      ).pipe(Effect.annotateLogs(annotations));
      yield* endDrain(session.id);
      // A launch that gave up on it before this rule settled with words of a standby that
      // may hold work: they now say what it was.
      const settled = yield* sessions
        .byId(session.id)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (
        settled !== null &&
        settled.settledAt !== null &&
        settled.status === "failed" &&
        settled.summary !== null &&
        CLAIMED_STANDBY_WORDS.some((words) => settled.summary?.includes(words) === true)
      ) {
        yield* sessionLifecycle.restate(session.id, "failed", CLAIMED_STANDBY_ENDED);
      }
      yield* removeIfRequested(session.id);
      return "terminated" as const;
    });

    return WorkspaceTermination.of({
      terminateWorkspace,
      settleIfStopping,
      endDrain,
      tidyAfterGone,
      discardStandbyNeverClaimed,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    WorkspaceTermination,
    never,
    | SealantPlatformServices
    | EvidenceFences
    | ExecutorIdentity
    | CaptureObservations
    | DrainRegistry
    | DeferredWork
    | ExecutorEndWrites
    | WorktreeLeases
    | WorkspaceLookups
    | SessionReconcileLink
    | ExecutorWiring
    | ProcessWatch
    | SessionSocketHost
    | SessionCaptureDrainsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    WorkspaceTermination,
    never,
    | SealantPlatformServices
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | HotWorkspacesRepo
    | SessionRepository
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | SessionChannelTokensRepo
    | ResourceRuntime
    | McpServersRepo
    | DopplerRepo
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | ServicesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | CheckpointsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | UserAgentLoginsRepo
    | WorktreesRepo
    | UserGitAuthorRepo
    | SessionRunsRepo
    | SessionPagesRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | RemovalFencesRepo
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | HarnessLayoutConfig
    | PersonLayoutPlatform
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
    | ProtocolHost
    | WorkspaceGitHooks
    | SessionSocketHost
    | OrganizationMembersRepo
    | PreviewControlsRepo
    | PreviewsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | SessionListsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
    | ConversationAdmissionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | ProjectsRepo
    | SessionRecoveryReadsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          EvidenceFences.layer,
          ExecutorIdentity.layer,
          CaptureObservations.layer,
          DrainRegistry.layer,
          DeferredWork.layer,
          ExecutorEndWrites.layer,
          WorktreeLeases.layer,
          WorkspaceLookups.layer,
          SessionReconcileLink.layer,
          ExecutorWiring.layer,
          ProcessWatch.layer,
        ),
      ),
    ),
  );
}
