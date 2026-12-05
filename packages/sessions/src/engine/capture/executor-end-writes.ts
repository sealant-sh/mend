import type { OrganizationSettingsRepo } from "@mend/db";
import {
  SessionsRepo,
  SessionExecutorsRepo,
  SessionLifecycleRepo,
  SessionCaptureObservationsRepo,
  SessionChannelTokensRepo,
} from "@mend/db";
import type { SessionNotFoundError } from "@mend/db";
import { SessionId, SealantWorkspaceId } from "@mend/domain";
import { CAPTURE_EXECUTOR_RETAINED } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { type WorkspaceRef, type SealantPlatformServices, SealantWorkspaces } from "@mend/sealant";
import { DeploymentConfig } from "@mend/store";
import { Effect, Clock, Context, Layer } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What ExecutorEndWrites offers the rest of the engine. */
export interface ExecutorEndWritesShape {
  readonly removeIfRequested: (sessionId: SessionId) => Effect.Effect<void>;
  readonly revokeExecutorTokens: (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<void>;
  readonly noteExecutorResource: (
    sessionId: SessionId,
    workspace: WorkspaceRef,
  ) => Effect.Effect<void>;
  readonly sayEndedOutsideMend: (sessionId: SessionId, words: string) => Effect.Effect<void>;
  readonly recordKept: (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
    detail: string | null,
    retained?: boolean,
  ) => Effect.Effect<void, SessionNotFoundError>;
}

/**
 * What Mend writes on a session when its executor ends or is kept: its tokens revoked, its runtime
 * identity, an end outside Mend, a kept drain, and a removal asked meanwhile.
 */
export class ExecutorEndWrites extends Context.Service<ExecutorEndWrites, ExecutorEndWritesShape>()(
  "@mend/sessions/engine/capture/ExecutorEndWrites",
) {
  static readonly make: Effect.Effect<
    ExecutorEndWritesShape,
    never,
    | SessionPrincipals
    | SessionScopeRegistry
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    // Each session's live state, locks and background fibers in this process.
    const sessionScopes = yield* SessionScopeRegistry;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const channelTokens = yield* SessionChannelTokensRepo;
    const sessions = yield* SessionsRepo;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const sessionCaptureObservations = yield* SessionCaptureObservationsRepo;
    const { capture } = yield* SessionPrincipals;

    /** A removal asked while the workspace was up happens once it has gone. */
    const removeIfRequested = Effect.fnUntraced(function* (sessionId: SessionId) {
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session === null || session.removalRequestedAt === null) return;
      yield* sessions.remove(sessionId);
      yield* sessionScopes.evict(sessionId);
      yield* Effect.logInfo("session engine: session removed after its workspace went").pipe(
        Effect.annotateLogs({ sessionId }),
      );
    });

    /**
     * The channel tokens of the executor in `workspaceId`, once its end was observed: its
     * launch's (cross-repo decision 5), never another launch's — an executor that may still
     * need its own token keeps it. A workspace the row names no launch for was launched before
     * launch identities, as its session.
     */
    const revokeExecutorTokens = (sessionId: SessionId, workspaceId: SealantWorkspaceId) =>
      Effect.gen(function* () {
        const launch = yield* sessionExecutors.executorLaunchOf(sessionId);
        yield* channelTokens.revokeLaunch(
          launch !== null && launch.workspaceId === workspaceId ? launch.launchId : sessionId,
        );
      }).pipe(
        Effect.ignore({
          log: "Warn",
          message: "session engine: the executor's launch tokens were not revoked",
        }),
      );

    /**
     * Capture mode: the executor's runtime identity (`details().runtime.resourceId`), recorded
     * on the session beside its workspace once the platform reports it — what a stop's
     * completion attestation names (`stopOptionsFor`). Nothing when the SDK cannot say.
     */
    const noteExecutorResource = Effect.fnUntraced(function* (
      sessionId: SessionId,
      workspace: WorkspaceRef,
    ) {
      if (capture === null) return;
      const workspaceId = SealantWorkspaceId.make(workspace.id);
      const recorded = yield* sessionExecutors.executorResourceOf(sessionId);
      if (recorded !== null && recorded.workspaceId === workspaceId) return;
      // Only the runtime of the launch recorded with this workspace: a runtime another launch
      // made is another physical executor (sealant's `runtime.launchId`).
      const launch = yield* sessionExecutors.executorLaunchOf(sessionId);
      const resourceId = yield* sealantWorkspaces
        .runtimeResourceId(
          workspace.id,
          launch !== null && launch.workspaceId === workspaceId ? launch.launchId : undefined,
        )
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (resourceId !== null) {
        yield* sessionExecutors.recordExecutorResource(sessionId, workspaceId, resourceId);
      }
    });

    /**
     * A session Mend stopped only because its executor ran a final flush of its own reads what
     * that end was once it is saved — `stopped outside Mend · saved at … · capture n`, as a
     * session whose end Mend observed from outside does — not the bare `stopped` of the owner's
     * Stop (e2e run 9: one of ten deadline-preserved sessions read `stopped`, summary null).
     * Only over a settled `stopped` session with nothing else to say.
     */
    const sayEndedOutsideMend = Effect.fnUntraced(function* (sessionId: SessionId, words: string) {
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (
        session === null ||
        session.settledAt === null ||
        session.status !== "stopped" ||
        session.summary !== null
      ) {
        return;
      }
      yield* sessionLifecycle.setSummary(sessionId, words);
    });

    /**
     * One drain, start to end: a FINAL flush (the executor stops admitting processes, ends the
     * running ones, then snapshots both classes and ships), read what is left, record it, repeat
     * — no deadline while anything moves. Saved (`complete`, nothing pending) → terminate. No
     * movement for the stall window, or nothing can move (fenced, refused, an executor that
     * cannot report `complete`) → `not saved · workspace kept`, recorded once for the owner and
     * every surface, and the intent stays for the next sweep. The final flush ends whatever runs
     * in the executor, so a drain that is not `force`d yields to anything in use BEFORE its first
     * flush, never after; a relaunch or a replacement is replacing this workspace on purpose.
     */
    /**
     * A drain round that keeps its executor, as the session reads it: not saved, why, and
     * (`retained`, the default) that the platform keeps it for recovery.
     */
    const recordKept = Effect.fn("SessionEngine.recordKept")(function* (
      sessionId: SessionId,
      workspaceId: SealantWorkspaceId,
      detail: string | null,
      retained = true,
    ) {
      const current = yield* sessions.byId(sessionId);
      // The first word follows the executor (e2e8 (i), HSB): one the platform keeps for recovery
      // runs nothing of the session's, so a session whose current executor it is reads
      // `stopping · retained`, never `running` beside it.
      if (
        retained &&
        current.settledAt === null &&
        current.sealantWorkspaceId === workspaceId &&
        (current.status === "running" ||
          current.status === "waiting" ||
          current.status === "idle" ||
          current.status === "starting")
      ) {
        yield* sessionLifecycle.setStatus(sessionId, "stopping", [current.status]);
      }
      yield* sessionCaptureObservations.recordCaptureObservation(sessionId, {
        pending: current.capturePending ?? 0,
        pendingBytes: current.capturePendingBytes,
        refused: current.captureRefused,
        registeredAt: current.captureRegisteredAt,
        observedAt: new Date(clock.currentTimeMillisUnsafe()),
        incompleteReason: retained ? CAPTURE_EXECUTOR_RETAINED : "in-progress",
        incompleteDetail: detail,
      });
      yield* sessionCaptureObservations.markCaptureNotSaved(
        sessionId,
        new Date(clock.currentTimeMillisUnsafe()),
      );
    });

    return ExecutorEndWrites.of({
      removeIfRequested,
      revokeExecutorTokens,
      noteExecutorResource,
      sayEndedOutsideMend,
      recordKept,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ExecutorEndWrites,
    never,
    | SessionPrincipals
    | SessionScopeRegistry
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ExecutorEndWrites,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionsRepo
  > = memoizedLayer(() => this.layerNoDeps.pipe(Layer.provide(SessionPrincipals.layer)));
}
