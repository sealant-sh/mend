import type { OrganizationSettingsRepo } from "@mend/db";
import {
  type SessionsRepo,
  SessionProcessesRepo,
  ServiceForwardsRepo,
  SetupRunsRepo,
} from "@mend/db";
import { SealantWorkspaceId } from "@mend/domain";
import { holdsWorkspace, isWakeShell } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { forkSealantAwaited, forkSealantBackground } from "@mend/sealant";
import { DeploymentConfig } from "@mend/store";
import { catchUnlessInterrupted, inOwnTrace, logFailure } from "@mend/telemetry";
import { Effect, Duration, Cause, Deferred, Fiber, Exit, Context, Layer, Scope } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DrainWord } from "../capture.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { DrainRegistry } from "./drain-registry.ts";

/** What DeferredWork offers the rest of the engine. */
export interface DeferredWorkShape {
  readonly queueHeld: Set<SealantWorkspaceId>;
  readonly deferredEvidence: Map<SealantWorkspaceId, DrainWord>;
  readonly queueClosed: Set<SealantWorkspaceId>;
  readonly deferToFinal: (
    workspaceId: SealantWorkspaceId,
    work: (reading: DrainWord) => Effect.Effect<void>,
  ) => boolean;
  readonly runDeferred: (
    workspaceId: SealantWorkspaceId,
    reading: DrainWord,
    limit?: Duration.Duration | null,
    closeWhenEmpty?: boolean,
  ) => Effect.Effect<boolean>;
  readonly workOwed: (workspaceId: SealantWorkspaceId) => boolean;
  readonly owedBeforeRelease: (workspaceId: SealantWorkspaceId) => Effect.Effect<void>;
  readonly runDeferredDetached: (
    workspaceId: SealantWorkspaceId,
    reading: DrainWord,
    wait?: boolean,
  ) => Effect.Effect<void>;
  readonly endsAtFinal: (workspaceId: SealantWorkspaceId | null) => Effect.Effect<boolean>;
}

/**
 * Work an end puts off until its drain's final flush (ADR 0002 decision 50): the queue per
 * workspace, its one consumer, and the evidence kept for the harvest still owed.
 */
export class DeferredWork extends Context.Service<DeferredWork, DeferredWorkShape>()(
  "@mend/sessions/engine/capture/DeferredWork",
) {
  static readonly make: Effect.Effect<
    DeferredWorkShape,
    never,
    | SessionPrincipals
    | Scope.Scope
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | DrainRegistry
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const drainPolicy = yield* CaptureDrainPolicy;
    const processes = yield* SessionProcessesRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const { capture } = yield* SessionPrincipals;
    const { lastReadings, discards } = yield* DrainRegistry;

    /**
     * Workspaces whose put-off work a drain holds: from the drain's first look until a round
     * runs the queue to empty (saved, in use, gone). A kept round keeps it held, and the ends
     * that would otherwise run leftovers with a flush of their own leave it to the next round.
     */
    const queueHeld = new Set<SealantWorkspaceId>();

    /**
     * A piece of put-off work that ran past `deferredWorkLimit`: never interrupted (a harvest's
     * writes do not stop with its fiber, and a retry beside them could lose what it wrote), left
     * running with the executor kept, and waited for by the next round before anything else.
     */
    const deferredRunning = new Map<SealantWorkspaceId, Fiber.Fiber<void>>();

    /**
     * The one consumer of each workspace's queue (`runDeferred`) while it runs: a second asks
     * waits for it, bounded by its limit, so no round declares the queue finished while another
     * consumer still runs a piece of it.
     */
    const deferredConsumers = new Map<SealantWorkspaceId, Deferred.Deferred<void>>();

    /**
     * The last reading of each held executor that left a readable head (a FINAL that registered
     * it), kept across kept rounds for the harvest still owed: a later round that cannot read
     * the executor (gone, platform-kept) still knows the head is there to read.
     */
    const deferredEvidence = new Map<SealantWorkspaceId, DrainWord>();

    /**
     * Workspaces whose drain ran the queue to empty and is terminating the executor: an end
     * that arrives now puts nothing off (`endsAtFinal`) and flushes for itself, as before, so
     * nothing is admitted after the drain declared the queue finished. Cleared when the round
     * keeps the executor after all.
     */
    const queueClosed = new Set<SealantWorkspaceId>();

    /**
     * Work an end puts off until its drain's final flush, by workspace (ADR 0002 decision 50):
     * the stop's checkpoint and the harvest of each agent that ended. Before 2026-10-03 each
     * asked the executor for a flush of its own (`checkpoint · user-mark`, `process-end
     * harvest`, `settle harvest`), three snapshots and registers before the final one, 8.6 s
     * of a 25 s Stop on the box. The final flush holds everything those did, so when nothing
     * else holds the workspace they wait for it and read its head. Each is given the drain's
     * last reading of the executor: what it says of the head is what the flush of their own
     * would have said, so none is asked (a kept round sends one FINAL, decision 7). `refused`
     * when the drain asked and the executor did not answer: a flush of their own would not be
     * answered either, so the checkpoint is taken unflushed and the harvest waits for a later
     * sweep, as after a refused flush before. `none` when nothing drained (the workspace in use
     * after all): each runs as it ran before, flush and all. Whatever is left when the end's
     * tail is over runs then.
     */
    const deferredToFinal = new Map<
      SealantWorkspaceId,
      Array<(reading: DrainWord) => Effect.Effect<void>>
    >();

    const deferToFinal = (
      workspaceId: SealantWorkspaceId,
      work: (reading: DrainWord) => Effect.Effect<void>,
    ): boolean => {
      // Checked here, at the append, not before an async look: a drain that ran the queue to
      // empty and is terminating admits nothing more (`queueClosed`); the end that asked runs
      // its work itself, flush and all, as before (Astra review, 2026-10-03).
      if (queueClosed.has(workspaceId)) return false;
      const list = deferredToFinal.get(workspaceId);
      if (list === undefined) deferredToFinal.set(workspaceId, [work]);
      else list.push(work);
      return true;
    };

    /** Take what `workspaceId`'s end put off, at once: whoever takes it runs it, once. */
    const takeOneDeferred = (workspaceId: SealantWorkspaceId) => {
      const list = deferredToFinal.get(workspaceId);
      const next = list?.shift();
      if (list !== undefined && list.length === 0) deferredToFinal.delete(workspaceId);
      return next;
    };

    /**
     * Run what `workspaceId`'s end put off on the drain's word: first a piece a previous round
     * left running, then the queue to empty (work put off while a batch ran is taken too). Each
     * failure is said and none is fatal. True when all of it finished and the queue is empty,
     * and the hold on it is released; false when a piece ran past `limit`: it is left running
     * (`deferredRunning`), the rest put back, the hold kept, for the round that follows. With
     * `limit` null every piece is waited for (the executor is gone: there is no later round).
     */
    const runDeferred = (
      workspaceId: SealantWorkspaceId,
      reading: DrainWord,
      limit: Duration.Duration | null = drainPolicy.deferredWorkLimit,
      closeWhenEmpty = false,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const waitFor = (fiber: Fiber.Fiber<void>) =>
          limit === null
            ? Fiber.join(fiber).pipe(Effect.as(true))
            : Fiber.join(fiber).pipe(
                Effect.as(true),
                Effect.timeoutOrElse({
                  duration: limit,
                  orElse: () =>
                    Effect.logWarning(
                      "session engine: work deferred to the final flush did not finish in time · left running · executor kept",
                    ).pipe(
                      Effect.annotateLogs({ workspaceId, limit: Duration.format(limit) }),
                      Effect.as(false),
                    ),
                }),
              );
        while (true) {
          const busy = deferredConsumers.get(workspaceId);
          if (busy !== undefined) {
            const over =
              limit === null
                ? yield* Deferred.await(busy).pipe(Effect.as(true))
                : yield* Deferred.await(busy).pipe(
                    Effect.as(true),
                    Effect.timeoutOrElse({
                      duration: limit,
                      orElse: () => Effect.succeed(false),
                    }),
                  );
            if (!over) return false;
            continue;
          }
          // The slot is taken, re-checked, and its release installed in one uninterruptible
          // step: an interruption between them would leave it taken forever (Astra review,
          // 2026-10-03). The consumer itself runs interruptible again.
          const outcome = yield* Effect.uninterruptibleMask((restore) =>
            Effect.suspend(() => {
              if (deferredConsumers.has(workspaceId)) return Effect.succeed(null);
              const mine = Deferred.makeUnsafe<void>();
              deferredConsumers.set(workspaceId, mine);
              return restore(consume(workspaceId, reading, waitFor, closeWhenEmpty)).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    deferredConsumers.delete(workspaceId);
                    Deferred.doneUnsafe(mine, Exit.succeed(undefined));
                  }),
                ),
              );
            }),
          );
          if (outcome !== null) return outcome;
        }
      });

    /**
     * Run what was put off where no drain is owed to wait for it (a workspace found in use, an
     * end no drain holds): the consumer runs in the engine's scope, unbounded, so an
     * interruption of the caller (a request that gave up) leaves it running and nothing queued
     * without a consumer; the caller waits for it within the limit, then goes on.
     */
    /**
     * Before a lease is released under a workspace, whatever the path (a drain's end, a lapsed
     * holder read dead at a launch or by the reaper, a create cut short): what its Stop put off
     * runs to empty, every piece waited for, on the evidence the drain kept. No successor then
     * registers a head under a harvest still owed (Astra reviews, 2026-10-03). Nothing owed,
     * nothing running: at once.
     */
    const workOwed = (workspaceId: SealantWorkspaceId) =>
      deferredToFinal.has(workspaceId) ||
      deferredRunning.has(workspaceId) ||
      deferredConsumers.has(workspaceId);

    const owedBeforeRelease = (workspaceId: SealantWorkspaceId) =>
      Effect.suspend(() =>
        workOwed(workspaceId)
          ? runDeferred(
              workspaceId,
              deferredEvidence.get(workspaceId) ?? lastReadings.get(workspaceId) ?? "refused",
              null,
              true,
            ).pipe(Effect.asVoid)
          : Effect.void,
      );

    const runDeferredDetached = (
      workspaceId: SealantWorkspaceId,
      reading: DrainWord,
      wait = true,
    ) =>
      Effect.uninterruptible(
        // Awaited: the caller's own work, in its trace; left alone: a trace of its own.
        wait
          ? forkSealantAwaited(
              // Its join gives up at the drain's limit; a failure after that is logged here.
              runDeferred(workspaceId, reading, null).pipe(
                logFailure("session engine: deferred capture work failed", { workspaceId }),
              ),
              scope,
            )
          : forkSealantBackground(
              runDeferred(workspaceId, reading, null).pipe(
                inOwnTrace("mend.session.flush_deferred", {
                  attributes: { "sealant.workspace_id": workspaceId },
                }),
              ),
              scope,
            ),
      ).pipe(
        Effect.flatMap((fiber) =>
          wait
            ? Fiber.join(fiber).pipe(
                Effect.asVoid,
                Effect.timeoutOrElse({
                  duration: drainPolicy.deferredWorkLimit,
                  orElse: () => Effect.void,
                }),
              )
            : Effect.void,
        ),
      );

    /** `runDeferred`'s body, under its consumer slot. */
    const consume = (
      workspaceId: SealantWorkspaceId,
      reading: DrainWord,
      waitFor: (fiber: Fiber.Fiber<void>) => Effect.Effect<boolean>,
      closeWhenEmpty: boolean,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        while (true) {
          // A piece running (left by a round that ran out of time, or by a consumer interrupted
          // while waiting for it) is waited for first, and cleared only once it is over.
          const running = deferredRunning.get(workspaceId);
          if (running !== undefined) {
            if (!(yield* waitFor(running))) return false;
            deferredRunning.delete(workspaceId);
            continue;
          }
          // One piece at a time: taken, forked in the engine's scope and recorded as running in
          // one uninterruptible step, so an interruption (a request that gave up, a shutdown)
          // leaves it running and recorded and the rest still queued. A queue found empty is
          // closed to admission in that same step when the round goes on to terminate: nothing
          // is admitted between the look and the close (Astra reviews, 2026-10-03).
          const started = yield* Effect.uninterruptible(
            Effect.suspend(() => {
              const next = takeOneDeferred(workspaceId);
              if (next === undefined) {
                if (closeWhenEmpty) queueClosed.add(workspaceId);
                queueHeld.delete(workspaceId);
                deferredEvidence.delete(workspaceId);
                return Effect.succeed(false);
              }
              return forkSealantBackground(
                next(reading).pipe(
                  catchUnlessInterrupted((cause) =>
                    Effect.logWarning(
                      "session engine: work deferred to the final flush failed",
                    ).pipe(
                      Effect.annotateLogs({
                        workspaceId,
                        reading: typeof reading === "string" ? reading : "read",
                        cause: Cause.pretty(cause),
                      }),
                    ),
                  ),
                ),
                scope,
              ).pipe(
                Effect.map((fiber) => {
                  deferredRunning.set(workspaceId, fiber);
                  return true;
                }),
              );
            }),
          );
          if (!started) return true;
        }
      });

    /**
     * Whether an end may put its work off to the drain's final flush: capture mode, and
     * nothing but what is ending holds the workspace (so the sweep that follows drains it).
     */
    const endsAtFinal = Effect.fnUntraced(function* (workspaceId: SealantWorkspaceId | null) {
      if (capture === null || workspaceId === null) return false;
      if (discards.has(workspaceId)) return false;
      if (queueClosed.has(workspaceId)) return false;
      const processLeases = (yield* processes.listLiveForWorkspace(workspaceId)).filter(
        (process) => holdsWorkspace(process.kind) && !isWakeShell(process),
      );
      const forwardLeases = (yield* serviceForwards.listOpen()).filter(
        (forward) => forward.sealantWorkspaceId === workspaceId,
      );
      return processLeases.length + forwardLeases.length === 0;
    });

    return DeferredWork.of({
      queueHeld,
      deferredEvidence,
      queueClosed,
      deferToFinal,
      runDeferred,
      workOwed,
      owedBeforeRelease,
      runDeferredDetached,
      endsAtFinal,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    DeferredWork,
    never,
    | SessionPrincipals
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | DrainRegistry
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    DeferredWork,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(Layer.mergeAll(SessionPrincipals.layer, DrainRegistry.layer)),
    ),
  );
}
