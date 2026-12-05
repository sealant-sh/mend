import { SessionProcessesRepo, SessionsRepo } from "@mend/db";
import { SessionId, SealantWorkspaceId } from "@mend/domain";
import { isLiveProcess } from "@mend/domain/workbench";
import {
  asSealantUser,
  SealantPlatformError,
  forkSealantBackground,
  SealantClient,
} from "@mend/sealant";
import { Effect, Clock } from "effect";

import { WorkspaceCaller } from "../../workspace-caller.ts";
import { type DrainOutcome } from "../capture.ts";
import { DeferredWork } from "../capture/deferred-work.ts";
import { ExecutorEndWrites } from "../capture/executor-end-writes.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import { WorktreeLeases } from "../capture/worktree-leases.ts";
import { LAUNCH_STOP_UNOBSERVED_SUMMARY } from "../drains.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { SessionPrincipals } from "../principals.ts";

/** When a create under `key` was asked (`executorCreateKeyFor`); null for any other key. */
const createAskedAtOf = (key: string): Date | null => {
  const ms = Number(key.split(":")[2]);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms) : null;
};

/** A create sealant fenced before it made anything, found with no launch asking again. */
const LAUNCH_CANCELLED_SUMMARY = "launch cancelled · nothing was created";

/**
 * A launch whose create answer was lost, whose executor Mend found by its key and drained, and
 * which then ended (terminated, or found gone): nothing runs and nothing launches (e2e8 (i)).
 */
const LAUNCH_INTERRUPTED_SUMMARY =
  "launch interrupted · the create's answer was lost · its executor ended";

/**
 * A session's executor create whose answer never reached its row: what its key made, looked up
 * again, and the launch it interrupted settled.
 */
export const makeExecutorCreates = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const scope = yield* Effect.scope;

  const sealant = yield* SealantClient;

  // Whose platform identity a call about a workspace runs as (`workspace-caller.ts`): the
  // engine tells it when a creator is recorded, and asks it before restoring a process.
  const workspaceCaller = yield* WorkspaceCaller;

  const sessions = yield* SessionsRepo;

  const processes = yield* SessionProcessesRepo;

  const { owned, capture } = yield* SessionPrincipals;

  const { leaseExecutorWorkspace } = yield* WorktreeLeases;
  const { workspaceState } = yield* WorkspaceLookups;
  const { owedBeforeRelease } = yield* DeferredWork;
  const { noteExecutorResource } = yield* ExecutorEndWrites;
  const { creatingExecutors } = yield* LaunchRegistry;

  const { settleSession } = yield* ProcessWatch;
  const { stopWorkspaceIfUnleased } = yield* SessionReconciles;

  /**
   * A session's executor create whose answer is not on its row (`executor_create_key`): a
   * create whose answer was lost (a timeout, a restart mid-create). The key finds what it
   * made (sealant's `workspaces.findByIdempotencyKey`):
   * - `adopted`: an executor exists — it goes on the row as the session's under its launch
   *   (the key), and drains unless `drain` is false (the caller drains it itself);
   * - `reserved`: nothing is on record under the key as of the lookup — which is not proof
   *   (review 2026-09-28 (3) #21): the create may still be on its way and commit after it.
   *   The key stays, holding the worktree; a launch of the session asks the same create
   *   again under it, which can only ever make that one executor;
   * - `cancelled`: sealant fenced the key (`fenceWorkspaceCreate`): nothing is made under it
   *   now or later — the key clears, and the launch's own claim on the worktree is released
   *   when no other executor of the session can hold it;
   * - `unsupported`: the SDK cannot look (0.37.2) — ownership stays unresolved, holding the
   *   worktree and removal;
   * - `unknown`: the platform did not answer, or answered what Mend does not read — looked at
   *   again next tick.
   */
  const resolveExecutorCreate = (
    sessionId: SessionId,
    key: string,
    options?: { readonly drain?: boolean },
  ) =>
    Effect.gen(function* () {
      if (capture === null) return "gone" as const;
      const lookupFailed = (error: SealantPlatformError) =>
        Effect.logWarning("session engine: capture mode · executor create · lookup failed").pipe(
          Effect.annotateLogs({ sessionId, key, error: error.message }),
          Effect.as(null),
        );
      const found = yield* sealant.findWorkspaceByKey(key).pipe(Effect.catch(lookupFailed));
      if (found === null) return "unknown" as const;
      if (found.kind === "unsupported") return "unsupported" as const;
      if (found.kind === "unknown") {
        yield* Effect.logWarning(
          "session engine: capture mode · executor create · the lookup answered what Mend does not read · unresolved",
        ).pipe(Effect.annotateLogs({ sessionId, key, detail: found.detail }));
        return "unknown" as const;
      }
      const session = yield* sessions.byId(sessionId);
      let workspaceFound = found.kind === "found" ? found.workspaceId : null;
      if (workspaceFound === null) {
        // Nothing on record yet (or a create still open under the key). Only sealant's fence
        // makes that final: `cancelCreate` refuses a delayed original create for good.
        const fence =
          found.kind === "cancelled"
            ? ({ kind: "cancelled" } as const)
            : yield* sealant.fenceWorkspaceCreate(key).pipe(Effect.catch(lookupFailed));
        if (fence === null || fence.kind === "unknown" || fence.kind === "open") {
          return "unknown" as const;
        }
        if (fence.kind === "found") {
          workspaceFound = fence.workspaceId;
        } else if (fence.kind === "cancelled") {
          yield* sessions.clearExecutorCreate(sessionId, key);
          const lease = yield* capture.repo.leaseOf(session.worktreeId);
          // A lease bound to this very key is this create's, and the fence says nothing was
          // or will be made under it: released whatever the previous executor reads. The row's
          // own executor's lease (or an unbound one) only once that executor's end is read;
          // another launch's is not this one to free.
          const ofThisCreate = lease !== null && lease.launchId === key;
          const ofTheRowsExecutor =
            lease !== null &&
            !ofThisCreate &&
            ((lease.launchId ?? null) === null ||
              (session.sealantWorkspaceId !== null &&
                (yield* leaseExecutorWorkspace(session, lease)) === session.sealantWorkspaceId));
          const previousEnded =
            !ofTheRowsExecutor ||
            session.sealantWorkspaceId === null ||
            (yield* workspaceState(session.sealantWorkspaceId)) === "dead";
          const releasable =
            lease !== null &&
            lease.executorId === sessionId &&
            (ofThisCreate || (ofTheRowsExecutor && previousEnded));
          if (releasable) {
            if (ofTheRowsExecutor && session.sealantWorkspaceId !== null) {
              yield* owedBeforeRelease(session.sealantWorkspaceId);
            }
            yield* capture.repo.release(session.worktreeId, lease.epoch);
          }
          yield* Effect.logInfo(
            releasable
              ? "session engine: capture mode · executor create · fenced · none was made · lease released"
              : "session engine: capture mode · executor create · fenced · none was made · the lease stays · its holder's end is not confirmed",
          ).pipe(Effect.annotateLogs({ sessionId, key, epoch: lease?.epoch ?? null }));
          // Found by the reaper, with no launch asking again (a launch resolves its own key
          // with `drain: false` and goes on): a session left `starting` with no executor has
          // nothing running and nothing made — it reads so (e2e run 6).
          if (
            options?.drain !== false &&
            session.sealantWorkspaceId === null &&
            session.settledAt === null
          ) {
            yield* settleSession(sessionId, "stopped", LAUNCH_CANCELLED_SUMMARY);
          }
          return "cancelled" as const;
        } else {
          yield* Effect.logInfo(
            "session engine: capture mode · executor create · none on record yet · the key stays reserved",
          ).pipe(Effect.annotateLogs({ sessionId, key }));
          return "reserved" as const;
        }
      }
      const workspaceId = SealantWorkspaceId.make(workspaceFound);
      if (session.sealantWorkspaceId === workspaceId) {
        yield* sessions.clearExecutorCreate(sessionId, key);
        return "adopted" as const;
      }
      yield* sessions.recordAcceptedWorkspace(
        sessionId,
        workspaceId,
        createAskedAtOf(key) ?? new Date(clock.currentTimeMillisUnsafe()),
        key,
      );
      yield* workspaceCaller.recorded(workspaceId, session.ownerUserId);
      yield* noteExecutorResource(sessionId, { id: workspaceId });
      yield* Effect.logWarning(
        "session engine: capture mode · executor create · its answer was lost · the executor it made is the session's · draining it",
      ).pipe(Effect.annotateLogs({ sessionId, key, workspaceId }));
      if (options?.drain !== false) {
        yield* forkSealantBackground(
          stopWorkspaceIfUnleased(sessionId, { force: true, reason: "stop" }).pipe(
            Effect.flatMap((outcome) => settleInterruptedLaunch(sessionId, workspaceId, outcome)),
            asSealantUser(session.ownerUserId),
          ),
          scope,
        );
      }
      return "adopted" as const;
    }).pipe(
      owned(sessionId),
      // No row: nothing of that session can register any more (its row is its identity).
      Effect.catchTag("SessionNotFoundError", () => Effect.succeed("gone" as const)),
    );

  /**
   * Found by the reaper, with no launch asking again: a session left `starting` whose lost
   * create's executor was drained and then ended has nothing running and nothing launching —
   * it reads `stopped · launch interrupted · …`, never `starting` with no executor (e2e8 (i),
   * the case e2e run 6 fixed for a create that made nothing). Only once the executor's end was
   * observed (`terminated`, `gone`); one it kept reads its drain's own words. A stop the
   * platform took whose end was not observed (`stop-requested`) reads `stopping · … · stop
   * requested · end not observed yet`, and the reaper settles it once the executor is gone
   * (review 2026-09-28 (19) #2).
   */
  const settleInterruptedLaunch = (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
    outcome: DrainOutcome | "none",
  ) =>
    Effect.gen(function* () {
      if (outcome !== "terminated" && outcome !== "gone" && outcome !== "stop-requested") {
        return;
      }
      const session = yield* sessions.byId(sessionId);
      const awaitingEnd =
        session.status === "stopping" && session.summary === LAUNCH_STOP_UNOBSERVED_SUMMARY;
      if (
        session.settledAt !== null ||
        (session.status !== "starting" && !awaitingEnd) ||
        session.sealantWorkspaceId !== workspaceId ||
        creatingExecutors.has(sessionId) ||
        (yield* processes.listForSession(sessionId)).some(isLiveProcess)
      ) {
        return;
      }
      if (outcome === "stop-requested") {
        if (awaitingEnd) return;
        // The words first: a restart between the two writes leaves `starting` saying what was
        // observed, never `stopping` with an older run's words.
        yield* sessions.setSummary(sessionId, LAUNCH_STOP_UNOBSERVED_SUMMARY);
        yield* sessions.setStatus(sessionId, "stopping", [session.status]);
        yield* Effect.logWarning(
          "session engine: capture mode · executor create · its answer was lost · stop requested · end not observed yet · stopping",
        ).pipe(Effect.annotateLogs({ sessionId, workspaceId, outcome }));
        return;
      }
      yield* settleSession(sessionId, "stopped", LAUNCH_INTERRUPTED_SUMMARY);
      yield* Effect.logInfo(
        "session engine: capture mode · executor create · its answer was lost · its executor ended · stopped",
      ).pipe(Effect.annotateLogs({ sessionId, workspaceId, outcome }));
    }).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.void));

  return { resolveExecutorCreate, settleInterruptedLaunch };
});

export type ExecutorCreates = Effect.Success<typeof makeExecutorCreates>;
