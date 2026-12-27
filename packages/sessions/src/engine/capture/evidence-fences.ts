import type {
  OrganizationSettingsRepo,
  SessionCaptureDrainsRepo,
  SessionListsRepo,
  WorktreesRepo,
} from "@mend/db";
import { SessionExecutorEvidenceRepo, SessionsRepo, SessionExecutorsRepo } from "@mend/db";
import { SessionId, SealantWorkspaceId } from "@mend/domain";
import { makeKeyedLocks } from "@mend/domain/keyed-locks";
import { type Session, saveCoversUnsaved } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { type WorkspaceStopOptions, type WorkspaceRef } from "@mend/sealant";
import { DeploymentConfig } from "@mend/store";
import { Effect, Duration, Clock, Context, Layer, Scope } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import type { CaptureCompletionSeal } from "../../capture-seals.ts";
import { EVIDENCE_SETTLE_LOOK, type EvidenceFence } from "../capture.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { ExecutorIdentity } from "./executor-identity.ts";

/** What EvidenceFences offers the rest of the engine. */
export interface EvidenceFencesShape {
  readonly withEvidenceLock: <A, E, R>(
    workspaceId: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly awaitEvidenceSettled: (
    workspaceId: string,
    wait: Duration.Duration,
  ) => Effect.Effect<boolean>;
  readonly fencedObservation: <A, E, R>(
    workspaceId: string,
    ask: (fence: EvidenceFence) => Effect.Effect<A | null, E, R>,
  ) => Effect.Effect<A | null, E, R>;
  readonly evidenceStillCurrent: (token: {
    readonly workspaceId: string;
    readonly version: number;
    readonly settled: boolean;
  }) => Effect.Effect<boolean>;
  readonly executorSealOf: (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<CaptureCompletionSeal | null>;
  readonly stopOptionsFor: (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    options?: { readonly discardUnsaved: boolean },
  ) => Effect.Effect<WorkspaceStopOptions | undefined>;
}

/**
 * An executor's evidence, one decision at a time (cross-repo decision 18): the per-workspace lock,
 * the fence around every ask, and what a stop carries of the executor's sealed final flush.
 */
export class EvidenceFences extends Context.Service<EvidenceFences, EvidenceFencesShape>()(
  "@mend/sessions/engine/capture/EvidenceFences",
) {
  static readonly make: Effect.Effect<
    EvidenceFencesShape,
    never,
    | Scope.Scope
    | ExecutorIdentity
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sessionExecutorEvidence = yield* SessionExecutorEvidenceRepo;
    const sessions = yield* SessionsRepo;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const { evidenceSettled, executorSealRecordOf, executorAnswersOf, leasedExecutorOf } =
      yield* ExecutorIdentity;

    // ── An executor's evidence, one decision at a time (cross-repo decision 18) ──────────
    // Every answer asked of an executor is fenced from the moment it is asked until it is
    // published: while one is in flight, or one arrived and could not be published, the
    // executor's evidence is unknown — no seal stands for it and nothing reads it saved. The
    // fence is durable (0088, review 2026-09-28 (7) #3): written before the ask, and deleted
    // in the very transaction that publishes the answer — the session's reading, its saved or
    // unsaved word and the executor's evidence — so neither a restart nor another engine
    // process nor a failed write reads the executor settled on less than it answered. An ask
    // that comes back with no answer deletes its fence; one whose answer arrived and was not
    // published keeps it until an answer asked after it is published. Publication, and every
    // decision that attests or reads "saved" on the evidence, run under one permit per
    // executor, and a decision commits only while the evidence version it read is still the
    // current one.
    const evidenceLocks = yield* makeKeyedLocks<string>();

    const withEvidenceLock = <A, E, R>(
      workspaceId: string,
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> => evidenceLocks.withLock(workspaceId)(effect);

    /** This engine process, as the fences it opens name it. */
    const fenceHolder = `engine:${crypto.randomUUID()}`;

    /**
     * Whether every answer asked of the executor in `workspaceId` was published within `wait`:
     * looked at every `EVIDENCE_SETTLE_LOOK` until it is, or the wait runs out.
     */
    const awaitEvidenceSettled = Effect.fnUntraced(function* (
      workspaceId: string,
      wait: Duration.Duration,
    ) {
      const deadline = clock.currentTimeMillisUnsafe() + Duration.toMillis(wait);
      while (!(yield* evidenceSettled(workspaceId))) {
        if (clock.currentTimeMillisUnsafe() >= deadline) return false;
        yield* Effect.sleep(EVIDENCE_SETTLE_LOOK);
      }
      return true;
    });

    /**
     * Ask `ask` of the executor fenced: the fence is written before it and closed after it —
     * deleted when nothing arrived, kept (`unpublished`) when an answer arrived and was not
     * published. Null when the fence could not be written: nothing is asked unfenced.
     */
    const fencedObservation = <A, E, R>(
      workspaceId: string,
      ask: (fence: EvidenceFence) => Effect.Effect<A | null, E, R>,
    ): Effect.Effect<A | null, E, R> =>
      Effect.acquireUseRelease(
        sessionExecutorEvidence.openEvidenceFence(workspaceId, fenceHolder).pipe(
          Effect.map((ticket): EvidenceFence | null => ({
            ticket,
            holder: fenceHolder,
            answered: false,
            published: false,
          })),
          // Storage briefly unreachable: nothing is asked unfenced. A defect still fails the ask.
          Effect.catchTag("StorageUnavailable", (error) =>
            Effect.logWarning(
              "session engine: capture evidence · the fence could not be written · not asked",
            ).pipe(
              Effect.annotateLogs({
                workspaceId,
                operation: error.operation,
                cause: error.message,
              }),
              Effect.as(null),
            ),
          ),
        ),
        (fence) => (fence === null ? Effect.succeed(null) : ask(fence)),
        (fence) =>
          fence === null || fence.published
            ? Effect.void
            : sessionExecutorEvidence
                .closeEvidenceFence(fence.ticket, fence.answered ? "unpublished" : "unanswered")
                .pipe(
                  Effect.catchTag("StorageUnavailable", (error) =>
                    Effect.logWarning(
                      "session engine: capture evidence · the fence could not be closed · the executor's evidence stays unknown",
                    ).pipe(
                      Effect.annotateLogs({
                        workspaceId,
                        operation: error.operation,
                        cause: error.message,
                      }),
                    ),
                  ),
                ),
      );

    /**
     * The executor's evidence as a decision reads it: what is kept, the version it read, and
     * whether it is settled. Null when nothing is kept.
     */
    const evidenceToken = Effect.fnUntraced(function* (workspaceId: string) {
      const evidence = yield* sessionExecutorEvidence.executorEvidenceOf(workspaceId);
      return {
        workspaceId,
        version: evidence?.version ?? 0,
        settled: yield* evidenceSettled(workspaceId),
      };
    });

    /** Whether the evidence a decision read is still the current one, and settled. */
    const evidenceStillCurrent = Effect.fnUntraced(function* (token: {
      readonly workspaceId: string;
      readonly version: number;
      readonly settled: boolean;
    }) {
      if (!token.settled || !(yield* evidenceSettled(token.workspaceId))) return false;
      const now = yield* sessionExecutorEvidence.executorEvidenceOf(token.workspaceId);
      return (now?.version ?? 0) === token.version;
    });

    /**
     * The sealed record (`executorSealRecordOf`) while it still stands: received evidence beats
     * stored evidence (cross-repo decision 10, review 2026-09-28 (4) #1) — an answer this
     * executor gave after the seal that said it held unsaved work (changed, unreadable, a
     * snapshot that failed, pending) revokes it. Whoever asked — the holder, the session
     * stopping, or any joined session of the same executor — the answer is the executor's
     * (`executorAnswersOf`, review 2026-09-28 (5) #3). Null otherwise.
     */
    const executorSealOf = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: SealantWorkspaceId,
    ) {
      const record = yield* executorSealRecordOf(session, workspaceId);
      if (record === null) return null;
      const { seal } = record;
      // An answer asked and not yet persisted may say anything: nothing stands for it
      // (cross-repo decision 18).
      if (!(yield* evidenceSettled(workspaceId))) {
        yield* Effect.logWarning(
          "session engine: capture mode · sealed, but an answer of the executor is not recorded yet · the seal does not stand",
        ).pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            workspaceId,
            epoch: seal.epoch,
            n: seal.n,
          }),
        );
        return null;
      }
      const { unsaved: answers } = yield* executorAnswersOf(session, workspaceId);
      // Ordered by the executor, never by the store's clock against a worker's (cross-repo
      // decision 17, review 2026-09-28 (6) #6): the seal stands only over unsaved answers made
      // strictly before it; one after it, at its head, or one nothing orders revokes it — any
      // one the executor's evidence keeps (decision 25, review 2026-09-28 (9) #4).
      const unsaved = answers.find(
        (answer) => !saveCoversUnsaved(record.position, answer.position),
      );
      if (unsaved !== undefined) {
        yield* Effect.logWarning(
          "session engine: capture mode · sealed, but the executor answered unsaved work the seal does not cover · the seal no longer stands",
        ).pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            workspaceId,
            epoch: seal.epoch,
            n: seal.n,
            sealPosition: JSON.stringify(record.position),
            unsavedPosition: JSON.stringify(unsaved.position ?? null),
            unsaved: unsaved.words,
          }),
        );
        return null;
      }
      return seal;
    });

    /**
     * What a stop Mend asks of the platform carries: the caller's options, and the store's
     * sealed record of the executor's completed final flush when there is one
     * (`executorSealOf`) — sealant keeps an executor's disk unless it observed `complete: true`
     * itself or is told this. Nothing is attested that the store did not seal.
     */
    const stopOptionsFor = Effect.fnUntraced(function* (
      sessionId: SessionId,
      workspace: WorkspaceRef,
      options?: { readonly discardUnsaved: boolean },
    ): Effect.fn.Return<WorkspaceStopOptions | undefined> {
      const workspaceId = SealantWorkspaceId.make(workspace.id);
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      // The version of the executor's evidence the attestation is decided on (cross-repo
      // decision 18): it is sent only while that is still the current one.
      const read = yield* evidenceToken(workspaceId);
      const seal = session === null ? null : yield* executorSealOf(session, workspaceId);
      if (seal === null || session === null) return options;
      // sealant names an executor by its runtime identity, never by the Sealant workspace id: the
      // one recorded for the very launch the seal names, with this workspace (review
      // 2026-09-28 (3) #1). Never whichever runtime the workspace answers for now — a seal
      // never transfers to another physical executor.
      const holder = yield* leasedExecutorOf(session, workspaceId);
      const recorded =
        holder === null
          ? null
          : yield* sessionExecutors.executorResourceOf(SessionId.make(holder.executorId));
      const resourceId =
        recorded !== null &&
        recorded.workspaceId === workspaceId &&
        recorded.launchId === seal.executorId
          ? recorded.resourceId
          : null;
      if (resourceId === null) {
        yield* Effect.logWarning(
          "session engine: capture mode · sealed, but the executor's runtime identity is unknown · no completion sent",
        ).pipe(Effect.annotateLogs({ sessionId, workspaceId, epoch: seal.epoch, n: seal.n }));
        return options;
      }
      if (!(yield* evidenceStillCurrent(read))) {
        yield* Effect.logWarning(
          "session engine: capture mode · sealed, but the executor's evidence moved while the attestation was decided · no completion sent",
        ).pipe(Effect.annotateLogs({ sessionId, workspaceId, epoch: seal.epoch, n: seal.n }));
        return options;
      }
      return {
        ...options,
        completion: {
          captureN: seal.n,
          epoch: seal.epoch,
          executorId: resourceId,
          launchId: seal.executorId,
          sealedAt: seal.sealedAt.toISOString(),
          // The seal's own stamp (cross-repo decision 17): what sealant orders the attestation
          // by. A seal without one (an older daemon) sends none.
          ...(seal.bootId === undefined ||
          seal.bootId === null ||
          seal.observation === undefined ||
          seal.observation === null
            ? {}
            : {
                origin: {
                  epoch: seal.epoch,
                  launch: seal.executorId,
                  bootId: seal.bootId,
                  bootGeneration: seal.bootGeneration ?? 0,
                  observation: seal.observation,
                  headN: seal.n,
                },
              }),
        },
      };
    });

    return EvidenceFences.of({
      withEvidenceLock,
      awaitEvidenceSettled,
      fencedObservation,
      evidenceStillCurrent,
      executorSealOf,
      stopOptionsFor,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    EvidenceFences,
    never,
    ExecutorIdentity | SessionExecutorEvidenceRepo | SessionExecutorsRepo | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    EvidenceFences,
    never,
    | WorktreesRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionsRepo
    | SessionCaptureDrainsRepo
    | SessionListsRepo
  > = memoizedLayer(() => this.layerNoDeps.pipe(Layer.provide(ExecutorIdentity.layer)));
}
