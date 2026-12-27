import type {
  OrganizationSettingsRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionLifecycleRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionExecutorsRepo,
  SessionListsRepo,
  SessionLaunchRecordsRepo,
  WorktreesRepo,
  ProjectRepositories,
} from "@mend/db";
import {
  SessionsRepo,
  HotWorkspacesRepo,
  type SessionProcessesRepo,
  ServiceForwardsRepo,
  SetupRunsRepo,
} from "@mend/db";
import { SessionId, type WorktreeId, SealantWorkspaceId } from "@mend/domain";
import {
  captureSaved,
  checkpointSourceWords,
  captureCaughtUp,
  CheckpointSource,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { asSealantUser, type SealantPlatformServices, SealantWorkspaces } from "@mend/sealant";
import { DeploymentConfig } from "@mend/store";
import { Effect, Option, Duration, Clock, Context, Layer } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import { SessionRepository } from "../../session-repository.ts";
import {
  type DrainWord,
  type SourcedObservation,
  observedOf,
  CHECKPOINT_FLUSH_TIMEOUT,
  CHECKPOINT_PUBLISH_WAIT,
  DRAIN_WORD_LOOK,
} from "../capture.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type CaptureFlushObservation } from "../service.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { CaptureObservations } from "./capture-observations.ts";
import { DrainRegistry } from "./drain-registry.ts";
import { ExecutorIdentity } from "./executor-identity.ts";
import { WorktreeLeases } from "./worktree-leases.ts";

/** What LeaseHolderFlushes offers the rest of the engine. */
export interface LeaseHolderFlushesShape {
  readonly flushLeaseHolder: (
    worktreeId: WorktreeId,
    why: string,
    purpose: "checkpoint" | "barrier",
  ) => Effect.Effect<CaptureFlushObservation | SourcedObservation>;
}

/**
 * Flush whoever holds a worktree's lease before a checkpoint reads its head, or take a running
 * drain's word on it.
 */
export class LeaseHolderFlushes extends Context.Service<
  LeaseHolderFlushes,
  LeaseHolderFlushesShape
>()("@mend/sessions/engine/capture/LeaseHolderFlushes") {
  static readonly make: Effect.Effect<
    LeaseHolderFlushesShape,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | ExecutorIdentity
    | CaptureObservations
    | DrainRegistry
    | WorktreeLeases
    | SessionsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sessions = yield* SessionsRepo;
    const { capture } = yield* SessionPrincipals;
    const { judgeLapsedLease } = yield* WorktreeLeases;
    const { workspaceFinalFlushed } = yield* ExecutorIdentity;
    const {
      stopUnderWayOn,
      nextAsk,
      terminating,
      drainSaved,
      drains,
      lastReadings,
      lastReadingAsks,
    } = yield* DrainRegistry;
    const { observeCaptureFlush } = yield* CaptureObservations;

    /**
     * Flush whoever holds a worktree's lease, when that is a session's live executor: the
     * head a checkpoint is observed from is then the disk as of now, not the last cadence
     * tick. `none` only when it is known that no executor holds anything more
     * (`CaptureFlushObservation`); `incomplete` when the flush was refused, timed out or left
     * small captures behind, and whenever that cannot be known — the caller then observes
     * whatever head is registered, or waits (`flushCaptures`, `landingCheckpoint`). Bulk still
     * uploading does not hold a checkpoint up once sealantd says which pending captures are bulk;
     * a small snap that failed, a path it could not read or a small refusal does, however empty
     * the queue (`captureCaughtUp`).
     */
    const flushLeaseHolder = Effect.fnUntraced(function* (
      worktreeId: WorktreeId,
      why: string,
      /**
       * `checkpoint`: a review's, a mark's — during a Stop it may be taken from the Stop's own
       * final save, as it stood then. `barrier`: a landing's, which must see the disk as it is
       * now — during a Stop it is never answered caught up (`awaitStopSettled`).
       */
      purpose: "checkpoint" | "barrier",
    ): Effect.fn.Return<CaptureFlushObservation | SourcedObservation> {
      if (capture === null) return "none" satisfies CaptureFlushObservation;
      const lease = yield* capture.chains.leaseOf(worktreeId);
      // Never claimed, or released after its holder ended: the registered head is everything.
      if (lease === null || lease.executorId === null) {
        return "none" satisfies CaptureFlushObservation;
      }
      // Mend's own short claim (capture 0 registering): nothing of an executor, but the chain is
      // moving under it right now.
      if (lease.executorId.startsWith("mend:")) {
        return (lease.live ? "incomplete" : "none") satisfies CaptureFlushObservation;
      }
      const holder = yield* sessions
        .byId(SessionId.make(lease.executorId))
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (!lease.live) {
        // A lapse is not an end. With no row nothing of that executor can register any more; a
        // row with no workspace is a launch cut short around its create, whose executor may
        // still hold work (`launchUnresolved`); otherwise only the platform's word that it
        // ended says so.
        const judged = yield* judgeLapsedLease(holder, lease, null);
        return (judged.state === "dead" ? "none" : "incomplete") satisfies CaptureFlushObservation;
      }
      if (holder === null || holder.sealantWorkspaceId === null) {
        return "incomplete" satisfies CaptureFlushObservation;
      }
      const workspaceId = holder.sealantWorkspaceId;
      // An executor already sent a final flush takes nothing else; asking the final kind again
      // ships what it holds.
      const ending = yield* workspaceFinalFlushed(worktreeId, workspaceId);
      // A Stop's drain sent the executor its final flush, the one that saves it, or Mend is
      // stopping it: nothing else is asked of it. Asked again, the executor answered, and
      // publishing that answer waited on the evidence permit the drain holds while the platform
      // stops the executor: a review opened during a Stop had no answer in 120 s (packaged
      // acceptance, arm64, 2026-10-10).
      if (stopUnderWayOn(workspaceId, ending)) {
        // A landing's barrier is the disk as it is now. A completed final may later answer
        // `changed` (ADR 0002 decision 7), so the Stop's save is never taken as caught up; the
        // landing waits for the Stop to settle, outside the checkpoint writer, or refuses.
        if (purpose === "barrier") {
          yield* Effect.logInfo(
            `session engine: ${why} · the session is stopping · its final save is not taken as caught up`,
          ).pipe(Effect.annotateLogs({ sessionId: holder.id, worktreeId, workspaceId }));
          return "incomplete" satisfies CaptureFlushObservation;
        }
        // A review's or a mark's checkpoint is the Stop's final save as it stood then, as the
        // Stop's own checkpoint is, and carries where it came from (`CheckpointSource`): the
        // capture and the time of that reading, never the checkpoint's own as a fresh one.
        const drained = yield* drainWordFor(workspaceId, nextAsk());
        if (drained !== null) {
          const observed = observedOf(drained.word) ?? "incomplete";
          yield* Effect.logInfo(
            `session engine: ${why} · ${
              drained.source === null
                ? "the registered head · the Stop's final save had not answered"
                : checkpointSourceWords(drained.source, drained.source.observedAt.toISOString())
            } · ${observed}`,
          ).pipe(Effect.annotateLogs({ sessionId: holder.id, worktreeId, workspaceId }));
          return { observed, source: drained.source };
        }
        // The drain ended meanwhile: the lease as it stands now.
        if (!terminating.has(workspaceId)) {
          return yield* flushLeaseHolder(worktreeId, why, purpose);
        }
        return "incomplete" satisfies CaptureFlushObservation;
      }
      // Read first, as the holder: a workspace sealant does not answer for within the flush's
      // bound is not flushed.
      const known = yield* sealantWorkspaces
        .workspaceStatus(workspaceId)
        .pipe(
          Effect.timeoutOption(CHECKPOINT_FLUSH_TIMEOUT),
          Effect.option,
          Effect.map(Option.flatten),
          asSealantUser(holder.ownerUserId),
        );
      if (Option.isNone(known)) return "incomplete" satisfies CaptureFlushObservation;
      // The flush is bounded by its own timeout, its publication by `CHECKPOINT_PUBLISH_WAIT`:
      // past both the checkpoint observes the registered head.
      const reading = yield* observeCaptureFlush(
        holder,
        { id: workspaceId },
        why,
        CHECKPOINT_FLUSH_TIMEOUT,
        ending ? "final" : "suspend",
      ).pipe(Effect.timeoutOption(Duration.sum(CHECKPOINT_FLUSH_TIMEOUT, CHECKPOINT_PUBLISH_WAIT)));
      if (Option.isNone(reading)) {
        yield* Effect.logWarning(
          "session engine: capture flush · its answer was not published in time · the registered head is observed",
        ).pipe(Effect.annotateLogs({ sessionId: holder.id, worktreeId, workspaceId, why }));
        return "incomplete" satisfies CaptureFlushObservation;
      }
      return (
        reading.value !== null && captureCaughtUp(reading.value) ? "flushed" : "incomplete"
      ) satisfies CaptureFlushObservation;
    });

    /**
     * A running drain's word on its executor, for a review's or a mark's checkpoint that took ask
     * `askedAs` (`nextAsk`): the drain's saved word once it read the executor saved, or a reading
     * the drain asked for after the checkpoint asked that did not save (an answer asked before it
     * says nothing of the disk since), each with where it came from (`CheckpointSource`). Null
     * once no drain runs on it. Waited for at most `CHECKPOINT_FLUSH_TIMEOUT` (the drain's final
     * flush may still be shipping): `refused` past it, from no reading, and the checkpoint
     * observes the registered head.
     */
    const drainWordFor = Effect.fnUntraced(function* (
      workspaceId: SealantWorkspaceId,
      askedAs: number,
    ): Effect.fn.Return<{
      readonly word: DrainWord;
      readonly source: CheckpointSource | null;
    } | null> {
      const deadline =
        clock.currentTimeNanosUnsafe() + Duration.toNanosUnsafe(CHECKPOINT_FLUSH_TIMEOUT);
      while (true) {
        const saved = drainSaved.get(workspaceId);
        if (saved !== undefined) {
          return {
            word: saved.word,
            source: new CheckpointSource({
              kind: "stop-final",
              captureN: saved.captureN,
              observedAt: saved.at,
            }),
          };
        }
        if (!drains.has(workspaceId)) return null;
        const latest = lastReadings.get(workspaceId);
        const asked = lastReadingAsks.get(workspaceId);
        if (latest !== undefined && asked !== undefined && asked.ask > askedAs) {
          return {
            word: latest,
            source: new CheckpointSource({
              kind: captureSaved(latest) ? "stop-final" : "stop-reading",
              captureN: latest.headN,
              observedAt: asked.at,
            }),
          };
        }
        if (clock.currentTimeNanosUnsafe() >= deadline) {
          return { word: "refused", source: null };
        }
        yield* Effect.sleep(DRAIN_WORD_LOOK);
      }
    });

    return LeaseHolderFlushes.of({ flushLeaseHolder });
  });
  static readonly layerNoDeps: Layer.Layer<
    LeaseHolderFlushes,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | ExecutorIdentity
    | CaptureObservations
    | DrainRegistry
    | WorktreeLeases
    | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    LeaseHolderFlushes,
    never,
    | ProjectRepositories
    | WorktreesRepo
    | SessionLaunchRecordsRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | HotWorkspacesRepo
    | SessionRepository
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | ResourceRuntime
    | AgentMemoryHomesRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ExecutorIdentity.layer,
          CaptureObservations.layer,
          DrainRegistry.layer,
          WorktreeLeases.layer,
        ),
      ),
    ),
  );
}
