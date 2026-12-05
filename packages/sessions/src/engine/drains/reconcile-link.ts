import type { SessionNotFoundError } from "@mend/db";
import type { SessionId } from "@mend/domain";
import type { SessionLiveness } from "@mend/domain/workbench";
import { Context, Deferred, Effect, Layer } from "effect";

/** A session's reconciliation, as the services below `SessionReconciles` reach it. */
export type ReconcileSession = (
  sessionId: SessionId,
  options: { readonly sweep: boolean },
) => Effect.Effect<SessionLiveness, SessionNotFoundError>;

/** What SessionReconcileLink offers the rest of the engine. */
export interface SessionReconcileLinkShape {
  /** `SessionReconciles.reconcileSession`, once it is bound; until then the call waits for it. */
  readonly reconcileSession: ReconcileSession;
  /** Called once, by `SessionReconciles` as it is built. */
  readonly bind: (reconcile: ReconcileSession) => Effect.Effect<void>;
}

/**
 * The session's reconciliation is recursive: an agent's or a process's end reconciles its session,
 * which may drain and stop the workspace, which ends its processes. Layers cannot be cyclic, so the
 * services that end processes and drains (`AgentEnds`, `ProcessWatch`, `WorkspaceTermination`)
 * reach `reconcileSession` through this link, and `SessionReconciles`, which yields them, binds it
 * when it is built. Every graph that builds one of those services builds `SessionReconciles` too
 * (the engine's does), so a call never waits past the graph's own build.
 */
export class SessionReconcileLink extends Context.Service<
  SessionReconcileLink,
  SessionReconcileLinkShape
>()("@mend/sessions/engine/drains/SessionReconcileLink") {
  static readonly make: Effect.Effect<SessionReconcileLinkShape> = Effect.gen(function* () {
    const bound = yield* Deferred.make<ReconcileSession>();
    return SessionReconcileLink.of({
      reconcileSession: (sessionId, options) =>
        Deferred.await(bound).pipe(Effect.flatMap((reconcile) => reconcile(sessionId, options))),
      bind: (reconcile) => Deferred.succeed(bound, reconcile).pipe(Effect.asVoid),
    });
  });
  static readonly layer: Layer.Layer<SessionReconcileLink> = Layer.effect(this, this.make);
}
