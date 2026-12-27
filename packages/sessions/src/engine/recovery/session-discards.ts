import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SetupRunsRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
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
  SessionGitOpsRepo,
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  LinuxIdentitiesRepo,
  SharedConversationsRepo,
  ExecutorRetirementsRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionExecutorsRepo,
  SessionCaptureDrainsRepo,
  SessionCaptureObservationsRepo,
  SessionExecutorEvidenceRepo,
  SessionLaunchRecordsRepo,
  SessionListsRepo,
  SessionRecoveryReadsRepo,
  ProjectRepositories,
} from "@mend/db";
import {
  SessionsRepo,
  SessionLifecycleRepo,
  SessionProcessesRepo,
  type ProjectsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationTurnsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type HarnessLayoutsRepo,
  SessionRunsRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  WorktreesRepo,
  ScreensRepo,
  type EventPublisher,
} from "@mend/db";
import type { SessionNotFoundError } from "@mend/db";
import { SessionId } from "@mend/domain";
import { type Session, type CaptureDiscardFacts, sessionRootOf } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import { forkSealantBackground } from "@mend/sealant";
import type { SealantPlatformError } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { Effect, Deferred, Clock, Context, Layer, Scope } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import { ForwardAdapter } from "../../forward.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { DeferredWork } from "../capture/deferred-work.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { ExecutorEndWrites } from "../capture/executor-end-writes.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import { WorktreeLeases } from "../capture/worktree-leases.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { WorkspaceTermination } from "../drains/workspace-termination.ts";
import { NothingUnsavedError } from "../errors.ts";
import { StopRuns } from "../launches/stop-runs.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { StopNotObservedError } from "../refusals.ts";
import { type CaptureDiscardResult } from "../service.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { DISCARD_OVERTAKEN_SUMMARY } from "../session-words.ts";

/** What SessionDiscards offers the rest of the engine. */
export interface SessionDiscardsShape {
  readonly discardUnsavedAndStop: (
    sessionId: SessionId,
    discardedBy?: string | null,
  ) => Effect.Effect<
    { session: Session; facts: CaptureDiscardFacts; discardedAt: Date },
    SessionNotFoundError | SealantPlatformError | StopNotObservedError | NothingUnsavedError
  >;
  readonly removeWhenStopped: (
    sessionId: SessionId,
  ) => Effect.Effect<"pending" | "removed", SessionNotFoundError>;
}

/**
 * "Discard unsaved and stop", and a session's removal once its sweep is done.
 */
export class SessionDiscards extends Context.Service<SessionDiscards, SessionDiscardsShape>()(
  "@mend/sessions/engine/recovery/SessionDiscards",
) {
  static readonly make: Effect.Effect<
    SessionDiscardsShape,
    never,
    | SessionPrincipals
    | Scope.Scope
    | SessionScopeRegistry
    | ExecutorIdentity
    | DrainRegistry
    | DeferredWork
    | ExecutorEndWrites
    | WorktreeLeases
    | SessionGates
    | WorkspaceLookups
    | WorkspaceTermination
    | SessionReconciles
    | StopRuns
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    // Each session's live state, locks and background fibers in this process.
    const sessionScopes = yield* SessionScopeRegistry;
    const sessions = yield* SessionsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const processes = yield* SessionProcessesRepo;
    const { capture } = yield* SessionPrincipals;
    const { stop } = yield* StopRuns;
    const { executorAnswersOf } = yield* ExecutorIdentity;
    const { discards, discardSealed, drains, savedWhileDiscarding, lastReadings } =
      yield* DrainRegistry;
    const { stopTailsSettled, stopTailRunning } = yield* SessionGates;
    const { runDeferred, deferredEvidence } = yield* DeferredWork;
    const { lookupWorkspace } = yield* WorkspaceLookups;
    const { terminateWorkspace, tidyAfterGone, endDrain } = yield* WorkspaceTermination;
    const { removeIfRequested } = yield* ExecutorEndWrites;
    const { launchUnresolved } = yield* WorktreeLeases;
    const { stopWorkspaceIfUnleased } = yield* SessionReconciles;

    const discardUnsavedAndStop = Effect.fnUntraced(function* (
      sessionId: SessionId,
      discardedBy?: string | null,
    ) {
      const requestedAt = new Date(clock.currentTimeMillisUnsafe());
      const session = yield* sessions.byId(sessionId);
      const workspaceId = session.sealantWorkspaceId;
      if (session.captureDrain === null || workspaceId === null) {
        return yield* new NothingUnsavedError({ sessionId });
      }
      // What Mend knows now, before anything ends: the audit's substance.
      const head =
        capture === null
          ? null
          : ((yield* capture.chains.headOf(sessionRootOf(session)))?.head ?? null);
      // The executor's completed final flush, whichever session observed it.
      const { saved } = yield* executorAnswersOf(session, workspaceId);
      const facts: CaptureDiscardFacts = {
        requestedAt,
        workspaceId,
        lastSaved: head === null ? null : { n: head.n, at: head.createdAt },
        finalCompleted:
          saved === null || saved.workspaceId !== workspaceId ? null : { n: saved.n, at: saved.at },
        failingSince: session.captureFailingSince,
        failingError: session.captureFailingError ?? session.captureIncompleteDetail,
        queue:
          session.capturePending === null || session.captureObservedAt === null
            ? null
            : {
                pending: session.capturePending,
                pendingBytes: session.capturePendingBytes,
                observedAt: session.captureObservedAt,
              },
      };
      let discardedAt: Date | null = requestedAt;
      discards.add(workspaceId);
      let sealed = false;
      // What is logged follows what happened (cross-repo decision 28, review 2026-09-28 (9)
      // #10): the request now; `discarded` only once the platform confirmed the end.
      const annotations = {
        sessionId,
        workspaceId,
        pending: session.capturePending,
        pendingBytes: session.capturePendingBytes,
      };
      yield* Effect.gen(function* () {
        yield* Effect.logWarning(
          "session engine: discard of unsaved captures requested by the owner · stopping",
        ).pipe(Effect.annotateLogs(annotations));
        yield* stop(sessionId, null);
        // From here a Stop is answered and starts nothing: the Stops in flight are waited for
        // below, and none may join them.
        discardSealed.set(sessionId, (discardSealed.get(sessionId) ?? 0) + 1);
        sealed = true;
        // The tail that stop forked harvests inline under a discard: waited for, so it never
        // reads under a successor once the lease below goes (Astra review, 2026-10-03).
        // Every tail, those a Stop meanwhile started included, until none is left.
        yield* stopTailsSettled(sessionId);
        const running = drains.get(workspaceId);
        if (running !== undefined) yield* Deferred.await(running);
        // A drain round already under way (the Stop's own included) finishes its flush first;
        // one that read the executor saved and stopped it left nothing unsaved to discard.
        const savedFirst = savedWhileDiscarding.has(workspaceId);
        // What the stop put off runs before the lease goes, on the evidence the drain kept,
        // every piece waited for: a harvest still reading when a successor registers would
        // read the successor's head (Astra review, 2026-10-03).
        yield* runDeferred(
          workspaceId,
          deferredEvidence.get(workspaceId) ?? lastReadings.get(workspaceId) ?? "refused",
          null,
          true,
        );
        const lookup = yield* lookupWorkspace(workspaceId);
        if (lookup.kind === "unknown") {
          // Nothing is known gone and nothing was stopped: the lease stays with the executor.
          return yield* new StopNotObservedError({
            reason: "workspace-unanswered",
            message: `the platform did not answer for the workspace · nothing stopped · ${lookup.error}`,
          });
        }
        // The discard asks the platform for a stop that does not drain (an audited force stop
        // on its side): a plain stop would drain, and a queue that does not move keeps the
        // workspace forever.
        // A kept executor (ended on its runtime, retained by the platform) is discarded by the
        // platform too: only its word ends it, never Mend's reading of a status.
        const ended =
          lookup.kind === "found" || lookup.kind === "kept"
            ? (yield* terminateWorkspace(sessionId, lookup.workspace, { discardUnsaved: true }))
                .ended
            : yield* tidyAfterGone(sessionId, workspaceId).pipe(Effect.as(true));
        if (!ended) {
          // The platform kept it (or has not ended it yet): nothing is discarded, and the
          // session still reads what it holds.
          yield* Effect.logWarning(
            "session engine: discard asked · the platform has not ended the workspace · nothing discarded yet",
          ).pipe(Effect.annotateLogs(annotations));
          return yield* new StopNotObservedError({
            reason: "workspace-not-ended",
            message:
              "discard asked · the platform has not ended the workspace · nothing discarded yet · the lease stays with it",
          });
        }
        if (savedFirst) {
          discardedAt = null;
          yield* Effect.logInfo(
            "session engine: discard asked · the drain saved everything and ended the workspace first · nothing discarded",
          ).pipe(Effect.annotateLogs(annotations));
          yield* endDrain(sessionId);
          // The line says what became of the discard: `stopped · the save finished before the
          // discard, so nothing was discarded`. Words of the session's own stand.
          const settledFirst = yield* sessions
            .byId(sessionId)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
          if (
            settledFirst !== null &&
            settledFirst.settledAt !== null &&
            settledFirst.status === "stopped" &&
            settledFirst.summary === null
          ) {
            yield* sessionLifecycle.setSummary(sessionId, DISCARD_OVERTAKEN_SUMMARY);
          }
          yield* removeIfRequested(sessionId);
          return;
        }
        discardedAt = new Date(clock.currentTimeMillisUnsafe());
        yield* Effect.logWarning(
          "session engine: unsaved captures discarded by the owner · the platform ended the workspace",
        ).pipe(Effect.annotateLogs(annotations));
        // The line says when the owner asked; the audit keeps both times.
        yield* endDrain(sessionId, {
          at: requestedAt,
          by:
            discardedBy === undefined || discardedBy === null || discardedBy.trim() === ""
              ? "the owner"
              : discardedBy.trim(),
        });
        yield* removeIfRequested(sessionId);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            discards.delete(workspaceId);
            savedWhileDiscarding.delete(workspaceId);
            if (sealed) {
              const left = (discardSealed.get(sessionId) ?? 1) - 1;
              if (left <= 0) discardSealed.delete(sessionId);
              else discardSealed.set(sessionId, left);
            }
          }),
        ),
      );
      const after = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(session)));
      return { session: after, facts, discardedAt } satisfies CaptureDiscardResult;
    });

    /**
     * Removal after the sweep (never before: a session row removed under its own sweep leaves
     * the workspace unaddressable). No workspace, or one the platform already ended → the row
     * goes now. Otherwise the request is recorded and the sweep removes the row once the
     * workspace has gone — after its drain, in capture mode.
     */
    const removeWhenStopped = Effect.fn("SessionEngine.removeWhenStopped")(function* (
      sessionId: SessionId,
    ) {
      const session = yield* sessions.byId(sessionId);
      const workspaceId = session.sealantWorkspaceId;
      const inFlight =
        stopTailRunning(sessionId) || (workspaceId !== null && drains.has(workspaceId));
      if (!inFlight && session.captureDrain === null) {
        // Co-located: a workspace another session's live process runs in (a joined executor)
        // is theirs — it stays addressable through them, and this row may go. Capture mode:
        // this row IS the executor's identity — every capture call it makes (upload, register,
        // plan, heartbeat) resolves it — so it stays until the workspace has gone, whoever
        // still works in it; the sweep removes it then.
        const othersLive =
          capture === null &&
          workspaceId !== null &&
          (yield* processes.listLiveForWorkspace(workspaceId)).some(
            (process) => process.sessionId !== sessionId,
          );
        // No workspace on the row is gone only when no lease names the session either: a
        // launch cut short around its create may have left an executor (`launchUnresolved`).
        const gone =
          !(yield* launchUnresolved(session)) &&
          (workspaceId === null ||
            othersLive ||
            (yield* lookupWorkspace(workspaceId)).kind === "gone");
        if (gone) {
          yield* sessions.remove(sessionId);
          yield* sessionScopes.evict(sessionId);
          return "removed" as const;
        }
      }
      yield* sessions.requestRemoval(sessionId, new Date(clock.currentTimeMillisUnsafe()));
      if (!inFlight) {
        yield* forkSealantBackground(stopWorkspaceIfUnleased(sessionId), scope);
      }
      return "pending" as const;
    });

    return SessionDiscards.of({ discardUnsavedAndStop, removeWhenStopped });
  });
  static readonly layerNoDeps: Layer.Layer<
    SessionDiscards,
    never,
    | SessionPrincipals
    | SessionScopeRegistry
    | ExecutorIdentity
    | DrainRegistry
    | DeferredWork
    | ExecutorEndWrites
    | WorktreeLeases
    | SessionGates
    | WorkspaceLookups
    | WorkspaceTermination
    | SessionReconciles
    | StopRuns
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SessionDiscards,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | ResourceRuntime
    | HotWorkspacesRepo
    | SessionRepository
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
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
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
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationRequestsRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
    | ProjectsRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ExecutorIdentity.layer,
          DrainRegistry.layer,
          DeferredWork.layer,
          ExecutorEndWrites.layer,
          WorktreeLeases.layer,
          SessionGates.layer,
          WorkspaceLookups.layer,
          WorkspaceTermination.layer,
          SessionReconciles.layer,
          StopRuns.layer,
        ),
      ),
    ),
  );
}
