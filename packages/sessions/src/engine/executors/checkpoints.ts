import type {
  SetupRunsRepo,
  OrganizationSettingsRepo,
  HotWorkspacesRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionLifecycleRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionExecutorsRepo,
  SessionListsRepo,
  SessionLaunchRecordsRepo,
  ProjectRepositories,
} from "@mend/db";
import {
  whileAdmittedOrRefused,
  dieOnRemovalFence,
  type AdmissionRefusal,
  type SessionsRepo,
  type SessionProcessesRepo,
  ServiceForwardsRepo,
  CheckpointsRepo,
  RemovalFencesRepo,
  WorktreesRepo,
  WorktreeChangesRepo,
} from "@mend/db";
import type { ProjectNotFoundError } from "@mend/db";
import { SessionId, WorktreeId, type SealantRunId } from "@mend/domain";
import { Sha } from "@mend/domain";
import { makeKeyedLocks } from "@mend/domain/keyed-locks";
import {
  type Session,
  type Worktree,
  type CheckpointTrigger,
  type Checkpoint,
  type CheckpointUnconfirmed,
  type HistoryAdmissionRefusedError,
  setOrdinalOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { type SealantPlatformServices } from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import type { GitError } from "@mend/store";
import { logFailureByName } from "@mend/telemetry";
import { Effect, Context, Layer, Scope } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import { type SessionRepositoryError, SessionRepository } from "../../session-repository.ts";
import { WorktreeReads } from "../../worktree-reads.ts";
import { LeaseHolderFlushes } from "../capture/lease-holder-flushes.ts";
import { CapturesBehindError } from "../errors.ts";
import { sourcedOf, type TurnEnd, checkpointRefused } from "../executors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type CaptureFlushObservation } from "../service.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What Checkpoints offers the rest of the engine. */
export interface CheckpointsShape {
  readonly withCheckpointWriter: <A, E, R>(
    worktreeId: WorktreeId,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly takeWorktreeSnapshot: (
    worktree: Worktree,
    trigger:
      | "restore"
      | "session-start"
      | "command-settle"
      | "turn-boundary"
      | "review-open"
      | "user-mark"
      | "proof-capture"
      | "restore-save",
    sessionId: SessionId | null,
    cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
    requireCaughtUp: boolean,
    observedByDrain?: CaptureFlushObservation,
    turnEnd?: TurnEnd,
  ) => Effect.Effect<
    {
      readonly checkpoint: Checkpoint;
      readonly captureId: string | null;
      readonly gitHead: Sha | null;
    },
    SessionRepositoryError | CapturesBehindError | HistoryAdmissionRefusedError
  >;
  readonly takeWorktreeCheckpoint: (
    worktree: Worktree,
    trigger:
      | "restore"
      | "session-start"
      | "command-settle"
      | "turn-boundary"
      | "review-open"
      | "user-mark"
      | "proof-capture"
      | "restore-save",
    sessionId: SessionId | null,
    cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
    observed?: CaptureFlushObservation,
    turnEnd?: TurnEnd,
  ) => Effect.Effect<Checkpoint, SessionRepositoryError | HistoryAdmissionRefusedError>;
  readonly takeCheckpoint: (
    session: Session,
    trigger:
      | "restore"
      | "session-start"
      | "command-settle"
      | "turn-boundary"
      | "review-open"
      | "user-mark"
      | "proof-capture"
      | "restore-save",
    cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
    observed?: CaptureFlushObservation,
    turnEnd?: TurnEnd,
  ) => Effect.Effect<Checkpoint, GitError | ProjectNotFoundError | HistoryAdmissionRefusedError>;
  readonly tryCheckpoint: (
    session: Session,
    trigger: CheckpointTrigger,
    cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
    observed?: CaptureFlushObservation,
    turnEnd?: TurnEnd,
  ) => Effect.Effect<Checkpoint | null>;
  readonly refreshChangeHead: (session: Session) => Effect.Effect<void>;
}

/**
 * Capture mode's checkpoints: one writer per worktree, snapshots of the worktree's chain, and a
 * change's head refreshed after one.
 */
export class Checkpoints extends Context.Service<Checkpoints, CheckpointsShape>()(
  "@mend/sessions/engine/executors/Checkpoints",
) {
  static readonly make: Effect.Effect<
    CheckpointsShape,
    never,
    | SessionRepository
    | SessionPrincipals
    | Scope.Scope
    | WorktreesRepo
    | LeaseHolderFlushes
    | RemovalFencesRepo
    | CheckpointsRepo
    | WorktreeChangesRepo
    | WorktreeReads
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const changes = yield* WorktreeChangesRepo;
    const worktreeReads = yield* WorktreeReads;
    const worktreesRepo = yield* WorktreesRepo;
    const removalFences = yield* RemovalFencesRepo;
    const checkpoints = yield* CheckpointsRepo;
    const sessionRepo = yield* SessionRepository;
    const { capture } = yield* SessionPrincipals;
    const { flushLeaseHolder } = yield* LeaseHolderFlushes;

    /**
     * Capture mode's one writer of a worktree's checkpoint rows: a per-worktree permit in this
     * process (the engine is the only process that allocates ordinals). The advisory lock the
     * co-located store takes is bypassed here — transaction-mode pooling drops it (ADR-0002) —
     * and without a permit a run-end `turn-boundary` checkpoint and a user mark both read
     * `count = N`, both derive on the runner, and the second insert hits the unique
     * `(worktree_id, ordinal)` index (observed: the packaged acceptance's user mark answered
     * 500). A worktree's permit is dropped once nothing holds or waits for it (`keyed-locks.ts`).
     */
    const checkpointWriters = yield* makeKeyedLocks<WorktreeId>();

    const withCheckpointWriter = <A, E, R>(
      worktreeId: WorktreeId,
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> => checkpointWriters.withLock(worktreeId)(effect);

    /**
     * The other repositories' checkouts in `worktreeId`'s worktree that have a chain to add to,
     * each with its newest checkpoint and its next ordinal. One still being made has none.
     */
    const siblingsOf = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
      const { checkouts } = yield* worktreesRepo.checkoutsOf(worktreeId).pipe(Effect.orDie);
      const found = yield* Effect.forEach(
        checkouts.filter(({ worktree }) => worktree.id !== worktreeId),
        ({ worktree }) =>
          Effect.gen(function* () {
            const latest = yield* checkpoints.latestForWorktree(worktree.id);
            if (latest === null) return [];
            return [{ worktree, latest, ordinal: latest.ordinal + 1 }];
          }),
      );
      return found.flat();
    });

    /**
     * Snapshot the WORKTREE's chain: the per-worktree advisory lock serializes
     * concurrent writers (two live sessions settling at once) around the
     * read-count/snapshot/insert critical section — it also keeps the two
     * `git add -A` passes over the shared directory from interleaving. In
     * capture mode the writer permit above takes the lock's place. Either way
     * the unique `(worktree_id, ordinal)` index is the backstop, and a taken
     * ordinal is answered, never a defect: the same snapshot already recorded
     * is returned as it stands; a different one re-reads the chain and takes
     * the next ordinal, once.
     *
     * In a worktree of several repositories the snapshot is of all of them at one moment
     * (docs/adr/0032): one flush, a checkpoint in each at the same set ordinal, stored together or
     * not at all. The answer is `worktree`'s own. A checkout's first checkpoint is where its
     * change starts, so it is taken alone, at 0 whenever the repository joined.
     */
    const takeWorktreeSnapshotBody = Effect.fn("SessionEngine.takeWorktreeSnapshot")(function* (
      worktree: Worktree,
      trigger: CheckpointTrigger,
      sessionId: SessionId | null,
      cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
      /**
       * A landing's checkpoint: refused (`CapturesBehindError`) unless the flush caught the
       * registered head up with the executor, or it is known nothing more is held.
       */
      requireCaughtUp: boolean,
      /**
       * What the drain's own final flush observed of the executor, when the checkpoint was put
       * off until it (`deferToFinal`): no flush is asked for, that one stands for it.
       */
      observedByDrain?: CaptureFlushObservation,
      /** A conversation turn's end: the checkpoint names the turn, and says what it can't confirm. */
      turnEnd?: TurnEnd,
    ) {
      const attempt = (
        retry: boolean,
      ): Effect.Effect<
        {
          readonly checkpoint: Checkpoint;
          readonly captureId: string | null;
          readonly gitHead: Sha | null;
        },
        SessionRepositoryError | CapturesBehindError
      > =>
        Effect.gen(function* () {
          const previous = yield* checkpoints.latestForWorktree(worktree.id);
          const ordinal = yield* checkpoints.countForWorktree(worktree.id);
          const siblings = ordinal === 0 ? [] : yield* siblingsOf(worktree.id);
          // Capture mode: the lease holder flushes first, so the head this checkpoint is
          // observed from is the disk as of now. A flush that does not complete costs nothing
          // but the wait for a capture to land — except for a landing, which needs the disk.
          const { observed, source } =
            observedByDrain === undefined
              ? sourcedOf(
                  yield* flushLeaseHolder(
                    worktree.id,
                    `checkpoint · ${trigger}`,
                    requireCaughtUp || turnEnd?.barrier === true ? "barrier" : "checkpoint",
                  ),
                )
              : { observed: observedByDrain, source: null };
          if (requireCaughtUp && observed === "incomplete") {
            return yield* new CapturesBehindError({
              worktreeId: worktree.id,
              attempts: 1,
              stopping: false,
            });
          }
          const flushed = observed === "flushed";
          const snapshot = yield* sessionRepo.checkpoint({
            projectId: worktree.projectId,
            scope: worktree.id,
            worktreeName: worktree.directory,
            index: ordinal,
            parent: previous?.sha ?? null,
            flushed,
          });
          const captureId = snapshot.captureId ?? null;
          const besides = yield* Effect.forEach(
            siblings,
            (sibling) =>
              sessionRepo
                .checkpoint({
                  projectId: sibling.worktree.projectId,
                  scope: sibling.worktree.id,
                  worktreeName: sibling.worktree.directory,
                  index: sibling.ordinal,
                  parent: sibling.latest.sha,
                  flushed,
                })
                .pipe(Effect.map((taken) => ({ sibling, snapshot: taken }))),
            { concurrency: "unbounded" },
          );
          // A turn's checkpoint says what Mend can't confirm (SLNT-1263): the capture did not
          // catch up with the disk, or the next turn was sent before the snapshot (read after
          // it, so a turn sent while it was taken counts too).
          const unconfirmed: CheckpointUnconfirmed | null =
            turnEnd === undefined
              ? null
              : observed === "incomplete"
                ? "capture-behind"
                : (yield* turnEnd.nextSent)
                  ? "next-turn-started"
                  : null;
          const shared = {
            sessionId,
            sealantRunId: cursor.sealantRunId,
            seq: cursor.sequence,
            trigger,
            source,
            turnId: turnEnd?.turnId ?? null,
            unconfirmed,
          };
          const own = {
            ...shared,
            worktreeId: worktree.id,
            ordinal,
            ref: snapshot.ref,
            sha: snapshot.sha,
            captureId,
          };
          const setOrdinal =
            1 +
            Math.max(
              ...[previous, ...siblings.map(({ latest }) => latest)].map((latest) =>
                latest === null ? -1 : setOrdinalOf(latest),
              ),
            );
          const stored =
            siblings.length === 0
              ? checkpoints.create({ ...own, ...(ordinal === 0 ? {} : { setOrdinal }) })
              : checkpoints
                  .createAcross([
                    { ...own, setOrdinal },
                    ...besides.map(({ sibling, snapshot: taken }) => ({
                      ...shared,
                      worktreeId: sibling.worktree.id,
                      ordinal: sibling.ordinal,
                      setOrdinal,
                      ref: taken.ref,
                      sha: taken.sha,
                      captureId: taken.captureId ?? null,
                    })),
                  ])
                  .pipe(
                    Effect.flatMap(([first]) =>
                      first === undefined
                        ? Effect.die(new Error("a worktree's checkpoints were not stored"))
                        : Effect.succeed(first),
                    ),
                  );
          const checkpoint = yield* stored.pipe(
            Effect.catchTag("CheckpointOrdinalTakenError", (taken) =>
              Effect.gen(function* () {
                const annotations = {
                  worktreeId: worktree.id,
                  ordinal,
                  trigger,
                  existingTrigger: taken.existing.trigger,
                  existingSha: taken.existing.sha,
                  sha: snapshot.sha,
                };
                // With several repositories the row that got there first says nothing of the others.
                if (siblings.length === 0 && taken.existing.sha === snapshot.sha) {
                  yield* Effect.logInfo(
                    "session engine: checkpoint ordinal taken · same snapshot · observed",
                  ).pipe(Effect.annotateLogs(annotations));
                  return taken.existing;
                }
                if (!retry) {
                  return yield* Effect.die(
                    new Error(
                      `checkpoint ordinal ${ordinal} of worktree ${worktree.id} was taken twice underneath the writer`,
                    ),
                  );
                }
                yield* Effect.logWarning(
                  "session engine: checkpoint ordinal taken · re-reading the chain",
                ).pipe(Effect.annotateLogs(annotations));
                return (yield* attempt(false)).checkpoint;
              }),
            ),
          );
          return { checkpoint, captureId, gitHead: snapshot.gitHead ?? null };
        });
      return yield* capture === null
        ? checkpoints.withWorktreeLock(worktree.id, attempt(true))
        : withCheckpointWriter(worktree.id, attempt(true));
    });

    /** A snapshot for a session runs admitted; a refused admission stays typed here. */
    const takeWorktreeSnapshotOrRefused = (
      ...args: Parameters<typeof takeWorktreeSnapshotBody>
    ): Effect.Effect<
      Effect.Success<ReturnType<typeof takeWorktreeSnapshotBody>>,
      Effect.Error<ReturnType<typeof takeWorktreeSnapshotBody>> | AdmissionRefusal
    > => {
      const sessionId = args[2];
      const snapshot = takeWorktreeSnapshotBody(...args);
      return sessionId === null
        ? snapshot
        : whileAdmittedOrRefused(removalFences, sessionId, snapshot);
    };

    const takeWorktreeSnapshot: CheckpointsShape["takeWorktreeSnapshot"] = (...args) =>
      dieOnRemovalFence(takeWorktreeSnapshotOrRefused(...args));

    const takeWorktreeCheckpointOrRefused = (
      worktree: Worktree,
      trigger: CheckpointTrigger,
      sessionId: SessionId | null,
      cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
      observed?: CaptureFlushObservation,
      turnEnd?: TurnEnd,
    ): Effect.Effect<Checkpoint, SessionRepositoryError | AdmissionRefusal> =>
      takeWorktreeSnapshotOrRefused(
        worktree,
        trigger,
        sessionId,
        cursor,
        false,
        observed,
        turnEnd,
      ).pipe(
        Effect.map((taken) => taken.checkpoint),
        // Only a landing's snapshot requires the captures caught up.
        Effect.catchTag("CapturesBehindError", (error) => Effect.die(error)),
      );

    const takeWorktreeCheckpoint = (
      ...args: Parameters<typeof takeWorktreeCheckpointOrRefused>
    ): Effect.Effect<Checkpoint, SessionRepositoryError | HistoryAdmissionRefusedError> =>
      dieOnRemovalFence(takeWorktreeCheckpointOrRefused(...args));

    const takeCheckpointOrRefused = Effect.fn("SessionEngine.takeCheckpoint")(function* (
      session: Session,
      trigger: CheckpointTrigger,
      cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
      observed?: CaptureFlushObservation,
      turnEnd?: TurnEnd,
    ) {
      // The FK guarantees the row; a miss here is corruption, not a condition.
      const worktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
      return yield* takeWorktreeCheckpointOrRefused(
        worktree,
        trigger,
        session.id,
        cursor,
        observed,
        turnEnd,
      );
    });

    const takeCheckpoint = (...args: Parameters<typeof takeCheckpointOrRefused>) =>
      dieOnRemovalFence(takeCheckpointOrRefused(...args));

    /**
     * A checkpoint that cannot be taken is a gap, carried as content — never a crash. That
     * includes one whose admission a removal's mark or a rollback's fence refuses: the session is no longer live at an agent's end, so a removal
     * that marks its worktree or project right then refuses the end's checkpoint. Whatever asked
     * for it goes on; at an agent's end, that is the harvest and the sweep that ends the
     * workspace, which nothing would come back to do (SLNT-1243).
     */
    const tryCheckpoint = (
      session: Session,
      trigger: CheckpointTrigger,
      cursor: { readonly sealantRunId: SealantRunId | null; readonly sequence: bigint },
      observed?: CaptureFlushObservation,
      turnEnd?: TurnEnd,
    ) =>
      takeCheckpointOrRefused(session, trigger, cursor, observed, turnEnd).pipe(
        Effect.catchTags({
          RemovalFencedError: (refusal) => checkpointRefused(session, trigger, refusal),
          HistoryAdmissionRefusedError: (refusal) => checkpointRefused(session, trigger, refusal),
        }),
        Effect.catch((error) =>
          Effect.logWarning("session engine: checkpoint failed").pipe(
            Effect.annotateLogs({ sessionId: session.id, trigger, error: String(error) }),
            Effect.as(null),
          ),
        ),
      );

    const refreshHeadOf = Effect.fnUntraced(function* (worktreeId: WorktreeId, session: Session) {
      const change = yield* changes.byWorktree(worktreeId);
      if (change === null) return;
      const latest = yield* checkpoints.latestForWorktree(worktreeId);
      if (latest === null) return;
      // The refresh stamps this session as the change's last contributor.
      yield* changes.refreshHead(change.id, latest.sha, session.id);
      // How many files the change has, kept beside the head so the inbox can tell a session
      // that changed nothing from one with work to review without reading the worktree
      // (SLNT-1113). Counted off the caller's path: a Stop or a turn never waits on it, and a
      // count that lands after a newer refresh is refused by the head it was counted at.
      yield* worktreeReads.changedFiles(change.projectId, change.worktreeId, change.baseSha).pipe(
        Effect.flatMap((files) =>
          changes.recordFileCount(change.id, latest.sha, files.value.length),
        ),
        Effect.catch((error) =>
          Effect.logWarning("session engine: change files not counted").pipe(
            Effect.annotateLogs({ changeId: change.id, error: String(error) }),
          ),
        ),
        logFailureByName("session engine: change files not counted", { changeId: change.id }),
        Effect.forkIn(scope),
      );
    });

    // Every repository of the worktree has a change of its own, and a checkpoint is of them all.
    const refreshChangeHead = Effect.fnUntraced(function* (session: Session) {
      const { checkouts } = yield* worktreesRepo.checkoutsOf(session.worktreeId).pipe(Effect.orDie);
      yield* Effect.forEach(checkouts, ({ worktree }) => refreshHeadOf(worktree.id, session), {
        discard: true,
      });
    });

    return Checkpoints.of({
      withCheckpointWriter,
      takeWorktreeSnapshot,
      takeWorktreeCheckpoint,
      takeCheckpoint,
      tryCheckpoint,
      refreshChangeHead,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    Checkpoints,
    never,
    | SessionRepository
    | SessionPrincipals
    | WorktreesRepo
    | LeaseHolderFlushes
    | RemovalFencesRepo
    | CheckpointsRepo
    | WorktreeChangesRepo
    | WorktreeReads
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    Checkpoints,
    never,
    | ProjectRepositories
    | SessionLaunchRecordsRepo
    | SessionRepository
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | WorktreesRepo
    | SealantPlatformServices
    | HotWorkspacesRepo
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | ResourceRuntime
    | RemovalFencesRepo
    | CheckpointsRepo
    | WorktreeChangesRepo
    | WorktreeReads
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
      Layer.provide(Layer.mergeAll(SessionPrincipals.layer, LeaseHolderFlushes.layer)),
    ),
  );
}
