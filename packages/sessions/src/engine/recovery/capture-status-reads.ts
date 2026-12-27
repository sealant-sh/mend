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
  SessionLifecycleRepo,
  SessionExecutorsRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionLaunchRecordsRepo,
  SessionCaptureObservationsRepo,
  SessionRecoveryReadsRepo,
  ProjectRepositories,
} from "@mend/db";
import {
  WorktreesRepo,
  SessionsRepo,
  SessionListsRepo,
  type SessionProcessesRepo,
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
  ScreensRepo,
  type EventPublisher,
} from "@mend/db";
import type { SessionNotFoundError } from "@mend/db";
import { SessionId, SealantWorkspaceId, type WorktreeId } from "@mend/domain";
import type { CaptureReading } from "@mend/domain/workbench";
import { sessionRootOf } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { SealantWorkspaces } from "@mend/sealant";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import { asSealantUser, forkSealantBackground } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { catchUnlessInterrupted, inOwnTrace } from "@mend/telemetry";
import { Effect, Option, Duration, Clock, Context, Layer, Scope } from "effect";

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
import { CHECKPOINT_FLUSH_TIMEOUT } from "../capture.ts";
import { CaptureObservations } from "../capture/capture-observations.ts";
import { DeferredWork } from "../capture/deferred-work.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import { WorktreeLeases } from "../capture/worktree-leases.ts";
import { StopRuns } from "../launches/stop-runs.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type CaptureHold } from "../service.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What CaptureStatusReads offers the rest of the engine. */
export interface CaptureStatusReadsShape {
  readonly readCaptureStatusOf: (
    sessionId: SessionId,
    minIntervalMs: number,
  ) => Effect.Effect<void>;
  readonly refreshCaptureStatus: (sessionId: SessionId) => Effect.Effect<void>;
  readonly readCaptures: (
    sessionId: SessionId,
  ) => Effect.Effect<CaptureReading | null, SessionNotFoundError>;
  readonly captureHolds: (worktreeId: WorktreeId) => Effect.Effect<CaptureHold[]>;
}

/**
 * Reads of a running session's executor: its capture status at most once per interval, a flush
 * asked for a view, and what holds its captures.
 */
export class CaptureStatusReads extends Context.Service<
  CaptureStatusReads,
  CaptureStatusReadsShape
>()("@mend/sessions/engine/recovery/CaptureStatusReads") {
  static readonly make: Effect.Effect<
    CaptureStatusReadsShape,
    never,
    | WorktreesRepo
    | SessionPrincipals
    | Scope.Scope
    | SessionScopeRegistry
    | SealantPlatformServices
    | CaptureDrainPolicy
    | ExecutorIdentity
    | CaptureObservations
    | DrainRegistry
    | DeferredWork
    | WorktreeLeases
    | WorkspaceLookups
    | StopRuns
    | SessionListsRepo
    | SessionsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    // Each session's live state, locks and background fibers in this process.
    const sessionScopes = yield* SessionScopeRegistry;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const drainPolicy = yield* CaptureDrainPolicy;
    const sessions = yield* SessionsRepo;
    const worktrees = yield* WorktreesRepo;
    const sessionLists = yield* SessionListsRepo;
    const { capture } = yield* SessionPrincipals;
    const { stop } = yield* StopRuns;
    const { drains } = yield* DrainRegistry;
    const { observeCaptureStatus, endedOutsideMend, observeCaptureFlush } =
      yield* CaptureObservations;
    const { workspaceFinalFlushed } = yield* ExecutorIdentity;
    const { lookupWorkspace } = yield* WorkspaceLookups;
    const { judgeLapsedLease } = yield* WorktreeLeases;
    const { owedBeforeRelease } = yield* DeferredWork;

    /**
     * A status read of a running session's own executor, at most once per `minIntervalMs`:
     * the executor holds the worktree's live lease and nothing is draining it.
     */
    const readCaptureStatusOf = Effect.fnUntraced(function* (
      sessionId: SessionId,
      minIntervalMs: number,
    ) {
      if (capture === null) return;
      const last = sessionScopes.peek(sessionId).statusReadAt;
      const nowMs = clock.currentTimeMillisUnsafe();
      if (last !== null && nowMs - last < minIntervalMs) return;
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session === null || session.sealantWorkspaceId === null) return;
      if (session.captureDrain !== null || drains.has(session.sealantWorkspaceId)) return;
      const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
      if (lease === null || !lease.live || lease.executorId !== session.id) return;
      yield* sessionScopes.update(sessionId, (state) => ({ ...state, statusReadAt: nowMs }));
      const workspaceId = session.sealantWorkspaceId;
      const known = yield* sealantWorkspaces
        .workspaceStatus(workspaceId)
        .pipe(Effect.option, asSealantUser(session.ownerUserId));
      if (Option.isNone(known)) return;
      const reading = yield* observeCaptureStatus(session, { id: workspaceId });
      // The executor runs a final flush Mend did not ask for (a `docker stop`, the platform
      // saving ahead of its cap): it is ending, and that flush has already ended every process
      // in it. The session stops as a stop would — its agent recorded ended, a stop drain
      // following the executor to its end — and reads `stopping · saving` from now on (e2e
      // run 5: it read `running` for the whole flush).
      if (
        reading !== null &&
        reading.complete === false &&
        reading.incompleteReason === "in-progress"
      ) {
        // Asked before Mend began to drain this executor and answered while Mend's own final
        // flush ran (a client's view asked as the person pressed Stop): that flush is the one
        // in progress, and the end is the person's Stop, not one made outside Mend (box,
        // 2026-10-05).
        const now = yield* sessions
          .byId(sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (
          drains.has(workspaceId) ||
          (now !== null && now.captureDrain !== null) ||
          (yield* workspaceFinalFlushed(session.worktreeId, workspaceId))
        ) {
          yield* Effect.logDebug(
            "session engine: capture mode · a status read answered during Mend's own final flush",
          ).pipe(Effect.annotateLogs({ sessionId, workspaceId }));
          return;
        }
        yield* Effect.logInfo(
          "session engine: capture mode · the executor is running a final flush Mend did not ask for · stopping",
        ).pipe(Effect.annotateLogs({ sessionId, workspaceId: session.sealantWorkspaceId }));
        // Not the owner's stop: once saved it reads as the executor's own end does
        // (`stopped outside Mend · saved at …`), never a bare `stopped` (e2e run 9, D9).
        endedOutsideMend.add(session.sealantWorkspaceId);
        yield* forkSealantBackground(
          stop(sessionId).pipe(
            asSealantUser(session.ownerUserId),
            catchUnlessInterrupted((cause) =>
              Effect.logWarning(
                "session engine: stop after the executor's final flush failed",
              ).pipe(Effect.annotateLogs({ sessionId, cause: String(cause) })),
            ),
          ),
          scope,
        );
      }
    });

    /** Asked by a client's view: the read runs in the engine's scope, and the caller goes on. */
    const refreshCaptureStatus = (sessionId: SessionId): Effect.Effect<void> =>
      forkSealantBackground(
        readCaptureStatusOf(sessionId, Duration.toMillis(drainPolicy.statusMinInterval)).pipe(
          // One trace for the read and the fence it opens first (SLNT-1404).
          inOwnTrace("mend.session.read_capture_status", {
            attributes: { "mend.session_id": sessionId },
          }),
          catchUnlessInterrupted((cause) =>
            Effect.logWarning("session engine: capture status read failed").pipe(
              Effect.annotateLogs({ sessionId, cause: String(cause) }),
            ),
          ),
        ),
        scope,
      ).pipe(Effect.asVoid);

    /**
     * What the session's own executor holds right now: a flush, recorded on the session. Null
     * outside capture mode, when the session does not hold its worktree, or when nobody
     * answered. The idle stop reads it before stopping (a `capture` hold).
     */
    const readCaptures = Effect.fnUntraced(function* (sessionId: SessionId) {
      if (capture === null) return null;
      const session = yield* sessions.byId(sessionId);
      if (session.sealantWorkspaceId === null) return null;
      const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
      if (lease === null || !lease.live || lease.executorId !== session.id) return null;
      const lookup = yield* lookupWorkspace(session.sealantWorkspaceId);
      if (lookup.kind !== "found") return null;
      return yield* observeCaptureFlush(
        session,
        lookup.workspace,
        "capture reading",
        CHECKPOINT_FLUSH_TIMEOUT,
        (yield* workspaceFinalFlushed(session.worktreeId, session.sealantWorkspaceId))
          ? "final"
          : "suspend",
      );
    });

    const captureHolds = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
      if (capture === null) return [];
      const members = yield* sessionLists.listForWorktree(worktreeId);
      const holds: Array<CaptureHold> = [];
      const looked = new Set<SealantWorkspaceId>();
      for (const member of members) {
        if (member.captureDrain !== null) {
          holds.push({
            sessionId: member.id,
            kind: member.captureNotSavedAt === null ? "saving" : "not-saved",
          });
          if (member.sealantWorkspaceId !== null) looked.add(member.sealantWorkspaceId);
        }
      }
      for (const member of members) {
        const workspaceId = member.sealantWorkspaceId;
        if (workspaceId === null || looked.has(workspaceId)) continue;
        looked.add(workspaceId);
        const lookup = yield* lookupWorkspace(workspaceId).pipe(asSealantUser(member.ownerUserId));
        // Found or not answered for: nobody observed it end, so it may hold what it did not ship.
        if (lookup.kind !== "gone") holds.push({ sessionId: member.id, kind: "executor" });
      }
      // One executor holds every checkout of a worktree, and its root's lease speaks for it.
      const held =
        (yield* worktrees
          .checkoutsOf(worktreeId)
          .pipe(Effect.catchTag("WorktreeNotFoundError", () => Effect.succeed({ rootId: null }))))
          .rootId ?? worktreeId;
      const lease = yield* capture.chains.leaseOf(held);
      // Mend's own short claim is saving while it is live.
      if (lease?.live === true && lease.executorId?.startsWith("mend:") === true) {
        holds.push({ sessionId: null, kind: "lease" });
      }
      if (
        lease !== null &&
        lease.executorId !== null &&
        !lease.executorId.startsWith("mend:") &&
        !holds.some((hold) => hold.sessionId === lease.executorId)
      ) {
        const holder = members.find((member) => member.id === lease.executorId) ?? null;
        // The lease's own executor (`leaseExecutorWorkspace`): none addressable, or a holder
        // with no workspace on its row (a launch cut short around its create,
        // `launchUnresolved`), may exist and hold work — a hold, never an end. A live lease is
        // never an end, even when its session's row is gone: something still renews it.
        const judged = lease.live ? null : yield* judgeLapsedLease(holder, lease, null);
        const workspaceId = judged?.workspaceId ?? null;
        if (judged?.state === "dead") {
          if (workspaceId !== null) yield* owedBeforeRelease(workspaceId);
          yield* capture.chains.release(held, lease.epoch);
        } else {
          holds.push({ sessionId: holder?.id ?? null, kind: "lease" });
        }
      }
      return holds;
    });

    return CaptureStatusReads.of({
      readCaptureStatusOf,
      refreshCaptureStatus,
      readCaptures,
      captureHolds,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    CaptureStatusReads,
    never,
    | WorktreesRepo
    | SessionPrincipals
    | SessionScopeRegistry
    | SealantPlatformServices
    | CaptureDrainPolicy
    | ExecutorIdentity
    | CaptureObservations
    | DrainRegistry
    | DeferredWork
    | WorktreeLeases
    | WorkspaceLookups
    | StopRuns
    | SessionListsRepo
    | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    CaptureStatusReads,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | CaptureDrainPolicy
    | HotWorkspacesRepo
    | SessionRepository
    | ServiceForwardsRepo
    | SetupRunsRepo
    | ResourceRuntime
    | EventPublisher
    | WorkspaceCaller
    | WorkspaceHostUserNamespaces
    | ProtocolHost
    | UserDotfilesRepo
    | WorkspaceGitHooks
    | SecretFilesRepo
    | SessionRunsRepo
    | ServicesRepo
    | SessionSocketHost
    | WorktreesRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | SessionRepositoriesRepo
    | AccessPolicies
    | SecretCipher
    | SessionGitOpsRepo
    | MendKeys
    | AgentBridge
    | PersonLayoutPlatform
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | McpServersRepo
    | DopplerRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | SourcePolicy
    | InstanceRolesRepo
    | HarnessLayoutConfig
    | ResourceStatusReads
    | BoatKeysRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | ScreensRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | FoldersRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | ProjectServiceRecipesRepo
    | PreviewUrls
    | ForwardAdapter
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
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureObservationsRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationRequestsRepo
    | ConversationTerminalTurnsRepo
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
          SessionPrincipals.layer,
          ExecutorIdentity.layer,
          CaptureObservations.layer,
          DrainRegistry.layer,
          DeferredWork.layer,
          WorktreeLeases.layer,
          WorkspaceLookups.layer,
          StopRuns.layer,
        ),
      ),
    ),
  );
}
