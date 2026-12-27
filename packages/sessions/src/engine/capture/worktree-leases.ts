import type {
  OrganizationSettingsRepo,
  SessionLifecycleRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionListsRepo,
  SessionLaunchRecordsRepo,
  WorktreesRepo,
} from "@mend/db";
import {
  SessionExecutorsRepo,
  SessionsRepo,
  type SessionProcessesRepo,
  ServiceForwardsRepo,
  SetupRunsRepo,
} from "@mend/db";
import { SessionId, SealantWorkspaceId } from "@mend/domain";
import { type Session, leaseWaitWords, sessionRootOf } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  asSealantUser,
  type WorkspaceRef,
  type SealantPlatformServices,
  SealantWorkspaces,
} from "@mend/sealant";
import { DeploymentConfig } from "@mend/store";
import { Effect, Duration, Clock, Context, Layer } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import { noAnswer, workspaceIsLive, type HolderLookup } from "../capture.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { LaunchCancelledError } from "../refusals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { AgentMemoryMarks } from "./agent-memory-marks.ts";
import { DeferredWork } from "./deferred-work.ts";
import { DrainRegistry } from "./drain-registry.ts";
import { ExecutorIdentity } from "./executor-identity.ts";
import { LaunchRegistry } from "./launch-registry.ts";
import { SessionGates } from "./session-gates.ts";
import { WorkspaceLookups } from "./workspace-lookups.ts";

/** What WorktreeLeases offers the rest of the engine. */
export interface WorktreeLeasesShape {
  readonly launchUnresolved: (session: Session) => Effect.Effect<boolean>;
  readonly leaseExecutorWorkspace: (
    holder: Session,
    lease: { readonly launchId?: string | null },
  ) => Effect.Effect<SealantWorkspaceId | null>;
  readonly judgeLapsedLease: (
    holder: Session | null,
    lease: { readonly launchId?: string | null; readonly live: boolean },
    asking: SessionId | null,
  ) => Effect.Effect<
    | { state: "dead"; workspaceId: null }
    | { state: "unknown"; workspaceId: null }
    | { state: string; workspaceId: SealantWorkspaceId }
  >;
  readonly leaseHolderWorkspace: (
    session: Session,
    ownLaunch: string | null,
  ) => Effect.Effect<
    | {
        kind: "free";
        sessionId?: never;
        epoch?: never;
        state?: never;
        workspace?: never;
        expiresAt?: never;
        lookup?: never;
        observed?: never;
      }
    | {
        kind: "ending";
        sessionId: string;
        epoch: number;
        state?: never;
        workspace?: never;
        expiresAt?: never;
        lookup?: never;
        observed?: never;
      }
    | {
        kind: "lapsed";
        sessionId: string;
        epoch: number;
        state: string;
        workspace?: never;
        expiresAt?: never;
        lookup?: never;
        observed?: never;
      }
    | {
        kind: "held";
        sessionId: string;
        workspace: WorkspaceRef;
        epoch?: never;
        state?: never;
        expiresAt?: never;
        lookup?: never;
        observed?: never;
      }
    | {
        kind: "unreachable";
        sessionId: string;
        epoch: number;
        expiresAt: string;
        lookup:
          | { kind: "failed"; status: number | null; code: string; state?: never }
          | { kind: "not-live"; state: string; status?: never; code?: never }
          | null;
        observed: string;
        state?: never;
        workspace?: never;
      }
  >;
  readonly awaitWorktreeHolder: (
    session: Session,
    ownLaunch: string | null,
    deadline?: number,
  ) => Effect.Effect<
    | {
        kind: "free";
        sessionId?: never;
        epoch?: never;
        state?: never;
        workspace?: never;
        expiresAt?: never;
        lookup?: never;
        observed?: never;
      }
    | {
        kind: "ending";
        sessionId: string;
        epoch: number;
        state?: never;
        workspace?: never;
        expiresAt?: never;
        lookup?: never;
        observed?: never;
      }
    | {
        kind: "lapsed";
        sessionId: string;
        epoch: number;
        state: string;
        workspace?: never;
        expiresAt?: never;
        lookup?: never;
        observed?: never;
      }
    | {
        kind: "held";
        sessionId: string;
        workspace: WorkspaceRef;
        epoch?: never;
        state?: never;
        expiresAt?: never;
        lookup?: never;
        observed?: never;
      }
    | {
        kind: "unreachable";
        sessionId: string;
        epoch: number;
        expiresAt: string;
        lookup:
          | { kind: "failed"; status: number | null; code: string; state?: never }
          | { kind: "not-live"; state: string; status?: never; code?: never }
          | null;
        observed: string;
        state?: never;
        workspace?: never;
      },
    LaunchCancelledError
  >;
  readonly releaseLeaseOfWorkspace: (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<void>;
}

/**
 * Who holds a worktree in capture mode: the executor a lease is bound to, the one judge of a lapsed
 * lease, the wait for the holder, and the lease's release.
 */
export class WorktreeLeases extends Context.Service<WorktreeLeases, WorktreeLeasesShape>()(
  "@mend/sessions/engine/capture/WorktreeLeases",
) {
  static readonly make: Effect.Effect<
    WorktreeLeasesShape,
    never,
    | AgentMemoryMarks
    | SessionPrincipals
    | SessionScopeRegistry
    | SealantPlatformServices
    | CaptureDrainPolicy
    | ExecutorIdentity
    | DrainRegistry
    | DeferredWork
    | LaunchRegistry
    | SessionWords
    | SessionGates
    | WorkspaceLookups
    | SessionExecutorsRepo
    | SessionsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    // Each session's live state, locks and background fibers in this process.
    const sessionScopes = yield* SessionScopeRegistry;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const drainPolicy = yield* CaptureDrainPolicy;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessions = yield* SessionsRepo;
    const { capture } = yield* SessionPrincipals;
    const { sayLaunchPhase } = yield* SessionWords;
    const { creatingExecutors } = yield* LaunchRegistry;
    const { launchGate } = yield* SessionGates;
    const { workspaceState } = yield* WorkspaceLookups;
    const { workOwed, owedBeforeRelease } = yield* DeferredWork;
    const { drains } = yield* DrainRegistry;
    const { workspaceFinalFlushed } = yield* ExecutorIdentity;
    const { memoryHandovers } = yield* AgentMemoryMarks;

    /**
     * Capture mode: the session's row names no workspace, yet the worktree's lease still names
     * the session — its launch claimed the worktree and was cut short around the create (a
     * restart, an interruption, a create whose answer was lost). An executor may exist that
     * Mend cannot address, holding work nothing else has: that ownership is unresolved, and
     * nothing reads it as ended — no removal, no release, no new epoch over it.
     */
    const launchUnresolved = Effect.fnUntraced(function* (session: Session) {
      if (capture === null) return false;
      if (session.sealantWorkspaceId !== null && !(yield* createUnanswered(session.id))) {
        return false;
      }
      const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
      if (lease === null || lease.executorId !== session.id) return false;
      // A lapsed one is resolved by the one judge: a launch the platform fenced made nothing,
      // and an executor confirmed gone holds nothing.
      if (lease.live) return true;
      return (yield* judgeLapsedLease(session, lease, null)).state !== "dead";
    });

    /**
     * An executor create the session asked for whose answer is not on its row
     * (`executor_create_key`): whatever its row names, the lease that names the session may
     * belong to an executor Mend has not seen (`resolveExecutorCreates` finds it).
     */
    const createUnanswered = (sessionId: SessionId) =>
      capture === null
        ? Effect.succeed(false)
        : sessionExecutors.executorCreateOf(sessionId).pipe(Effect.map((key) => key !== null));

    /**
     * The workspace of the executor a lease is bound to, as its holder's row names it: a lease
     * bound to a launch is that launch's executor, and the row speaks for it only while it
     * records that very launch with its workspace. A lease bound to no launch (an older one)
     * is the row's workspace's, as before. Null: nothing here addresses that executor, so
     * nothing here can confirm its end — its lease is held, never released (review of #516:
     * a later replacement's end was taken for an earlier executor's, whose unsaved work its
     * released lease fenced off).
     */
    const leaseExecutorWorkspace = Effect.fnUntraced(function* (
      holder: Session,
      lease: { readonly launchId?: string | null },
    ) {
      if ((lease.launchId ?? null) === null) return holder.sealantWorkspaceId;
      const named = yield* sessionExecutors.executorLaunchOf(holder.id);
      return named !== null && named.launchId === lease.launchId ? named.workspaceId : null;
    });

    /**
     * The executor a lapsed lease is bound to, resolved on the platform's word when the holder's
     * row no longer names its launch: a launch id is the create's idempotency key, so sealant
     * finds the workspace the create made (`found`: that workspace's state decides), or fences
     * the key (`none`: nothing was made under it, nor ever will be — Mend's own launch cut
     * short between its claim and its create, by a restart, leaves exactly this). `unknown`
     * while it cannot be decided: a live lease (a launch under way may still create under its
     * key), an unbound one with no workspace, a create of the holder's not yet answered, a
     * launch of the holder's under way in this process other than the one asking, or a
     * platform that does not answer.
     */
    const resolveLeaseExecutor = Effect.fnUntraced(function* (
      holder: Session,
      lease: { readonly launchId?: string | null; readonly live: boolean },
      asking: SessionId | null,
    ) {
      const named = yield* leaseExecutorWorkspace(holder, lease);
      if (named !== null) return { kind: "workspace" as const, workspaceId: named };
      const launch = lease.launchId ?? null;
      const unknown = { kind: "unknown" as const };
      if (
        capture === null ||
        launch === null ||
        lease.live ||
        creatingExecutors.has(holder.id) ||
        (holder.id !== asking && launchGate.underWay(holder.id)) ||
        (yield* createUnanswered(holder.id))
      ) {
        return unknown;
      }
      const found = yield* sealantWorkspaces
        .findWorkspaceByKey(launch)
        .pipe(asSealantUser(holder.ownerUserId), Effect.catch(noAnswer));
      if (found === null) return unknown;
      if (found.kind === "found") {
        return {
          kind: "workspace" as const,
          workspaceId: SealantWorkspaceId.make(found.workspaceId),
        };
      }
      if (found.kind === "cancelled") return { kind: "none" as const };
      if (found.kind !== "none") return unknown;
      const fence = yield* sealantWorkspaces
        .fenceWorkspaceCreate(launch)
        .pipe(asSealantUser(holder.ownerUserId), Effect.catch(noAnswer));
      if (fence?.kind === "found") {
        return {
          kind: "workspace" as const,
          workspaceId: SealantWorkspaceId.make(fence.workspaceId),
        };
      }
      if (fence?.kind === "cancelled") {
        yield* Effect.logInfo(
          "session engine: capture mode · the lease's launch made no executor · its create is fenced",
        ).pipe(Effect.annotateLogs({ holderSessionId: holder.id, launch }));
        return { kind: "none" as const };
      }
      return unknown;
    });

    /**
     * The one judge of a lapsed lease: what is known of the executor it is bound to. Every path
     * that decides whether a lapsed lease is held or ended asks here — the launch wait, removal
     * holds, the flush before a checkpoint or a landing, an interrupted launch's ownership, the
     * reaper — so none judges it by whatever the holder's row names now (three review rounds
     * found one that did). `dead`: no row (nothing of that executor can register any more), a
     * launch the platform fenced (nothing was made), or its own workspace confirmed gone.
     * `workspaceId` is that executor's when known. Only for a lease that is not live.
     */
    const judgeLapsedLease = Effect.fnUntraced(function* (
      holder: Session | null,
      lease: { readonly launchId?: string | null; readonly live: boolean },
      asking: SessionId | null,
    ) {
      if (holder === null) return { state: "dead" as const, workspaceId: null };
      const resolved = yield* resolveLeaseExecutor(holder, lease, asking);
      if (resolved.kind === "none") return { state: "dead" as const, workspaceId: null };
      if (resolved.kind === "unknown") return { state: "unknown" as const, workspaceId: null };
      if (yield* createUnanswered(holder.id)) {
        return { state: "unknown" as const, workspaceId: resolved.workspaceId };
      }
      const state = yield* workspaceState(resolved.workspaceId).pipe(
        asSealantUser(holder.ownerUserId),
      );
      return { state, workspaceId: resolved.workspaceId };
    });

    /**
     * Who holds a worktree in capture mode, for a session that is not the holder:
     * - `free`: nobody (never claimed, released after its holder ended, or Mend's own short
     *   claim), or a holder whose end the platform confirmed — its lapsed lease is released here
     *   so the next claim may take a new epoch;
     * - `held`: another session's executor, reachable and not ending — a join runs inside it;
     * - `ending`: that executor is saving before it ends (a drain under way): nothing new may
     *   start in it, and no other executor may take the worktree until it has ended;
     * - `unreachable`: a live lease whose executor the platform no longer answers for — refused
     *   until the heartbeat lapses and its end is confirmed;
     * - `lapsed`: another executor's lease lapsed without a release (a partition) and the
     *   platform does not say it ended: it may still hold work it has not shipped, so no new
     *   epoch is granted over it (ADR-0002 "Replacement and pickup").
     *
     * The session's own earlier executor is a holder like any other: a lease bound to a launch
     * of this session other than `ownLaunch` (the create this launch asks again, if any) is
     * that executor's, and no claim takes it over until its end is confirmed and the lease
     * released. Its end is read only through that very executor: when the lease's launch is the
     * one the row names, through the row's workspace (a relaunch or a replacement has drained
     * it, so it reads `ending` until it ends; one kept alive by another session's process reads
     * `held`, and the launch joins it). A launch the row no longer names (an earlier replacement
     * whose row was overwritten) has nothing here that can confirm its end: the launch waits,
     * then is refused, and the lease is never released, since that executor may hold work it
     * has not shipped. Read as free, the launch went on to create an executor whose boot waited
     * in `plan.get` for that lease (alpha 2026-10-03, 8fe91d79: four replacements in a row, each
     * past the platform's readiness budget, `launch-retained`).
     */
    const leaseHolderWorkspace = Effect.fnUntraced(function* (
      session: Session,
      ownLaunch: string | null,
    ) {
      if (capture === null) return { kind: "free" as const };
      const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
      const ownEarlierLaunch =
        lease !== null &&
        lease.executorId === session.id &&
        (lease.launchId ?? null) !== null &&
        lease.launchId !== ownLaunch;
      if (
        lease === null ||
        lease.executorId === null ||
        (lease.executorId === session.id && !ownEarlierLaunch) ||
        lease.executorId.startsWith("mend:")
      ) {
        return { kind: "free" as const };
      }
      const holder = yield* sessions
        .byId(SessionId.make(lease.executorId))
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      // A lapsed lease is judged by `judgeLapsedLease` alone; a live one's executor, to join or
      // to wait on, is the lease's own (`leaseExecutorWorkspace`), never the row's current one.
      const judged = lease.live ? null : yield* judgeLapsedLease(holder, lease, session.id);
      const workspaceId =
        judged !== null
          ? judged.workspaceId
          : holder === null
            ? null
            : yield* leaseExecutorWorkspace(holder, lease);
      if (judged !== null) {
        // Only a positively ended executor is released (`judgeLapsedLease`).
        const state = judged.state;
        if (state === "dead") {
          // Work its Stop put off is still owed: the holder is ending, not free. The drain that
          // ends it runs that work and releases the lease; this launch's own wait keeps its
          // cancellation and deadline instead of waiting here (Astra review, 2026-10-03).
          if (workspaceId !== null && workOwed(workspaceId)) {
            return { kind: "ending" as const, sessionId: lease.executorId, epoch: lease.epoch };
          }
          yield* capture.chains.release(sessionRootOf(session), lease.epoch);
          yield* Effect.logInfo(
            "session engine: capture mode · the previous holder ended · lease released",
          ).pipe(
            Effect.annotateLogs({
              sessionId: session.id,
              holderSessionId: lease.executorId,
              epoch: lease.epoch,
            }),
          );
          return { kind: "free" as const };
        }
        return {
          kind: "lapsed" as const,
          sessionId: lease.executorId,
          epoch: lease.epoch,
          state,
        };
      }
      // A drain that took its slot here and has not written its intent yet is ending it too.
      if (
        holder !== null &&
        (holder.captureDrain !== null ||
          (workspaceId !== null &&
            (drains.has(workspaceId) ||
              (yield* workspaceFinalFlushed(session.worktreeId, workspaceId)))))
      ) {
        return { kind: "ending" as const, sessionId: lease.executorId, epoch: lease.epoch };
      }
      // The holder's executor is its owner's, whoever asks (`WorkspaceCaller`), so it is looked
      // up as that owner, like every other holder check here. Asked as a joiner of another
      // person, sealant answered 404, read as `unreachable`, and the join waited `leaseWait` (30
      // min) on a holder that was running (alpha 2026-10-06, 9e486cfc). What it returns is
      // the holder's workspace by id: the join's own process is opened there under the caller rule
      // (`byWorkspaceCreator`), lent the holder's identity while both may work there.
      const lookup: HolderLookup =
        workspaceId === null || holder === null
          ? { kind: "none" }
          : yield* sealantWorkspaces.workspaceStatus(workspaceId).pipe(
              Effect.map(
                (status): HolderLookup =>
                  workspaceIsLive(status)
                    ? { kind: "live", workspace: { id: workspaceId } }
                    : { kind: "not-live", state: status },
              ),
              asSealantUser(holder.ownerUserId),
              Effect.catch((error) =>
                Effect.succeed<HolderLookup>({
                  kind: "failed",
                  status: error.status,
                  code: error.code,
                  message: error.message,
                }),
              ),
            );
      if (lookup.kind === "live") {
        return {
          kind: "held" as const,
          sessionId: lease.executorId,
          workspace: lookup.workspace,
        };
      }
      return {
        kind: "unreachable" as const,
        sessionId: lease.executorId,
        epoch: lease.epoch,
        expiresAt: lease.expiresAt?.toISOString() ?? "never",
        lookup:
          lookup.kind === "failed"
            ? { kind: "failed" as const, status: lookup.status, code: lookup.code }
            : lookup.kind === "not-live"
              ? { kind: "not-live" as const, state: lookup.state }
              : null,
        // For the log line: what the platform said, in its words.
        observed:
          lookup.kind === "failed"
            ? `${lookup.status ?? "no status"} ${lookup.code} · ${lookup.message}`
            : lookup.kind === "not-live"
              ? `workspace ${lookup.state}`
              : holder === null
                ? "the holder's session row is gone"
                : "no workspace on record for the lease's launch",
      };
    });

    /**
     * One executor per worktree, waited for rather than refused (alpha 2026-09-30: a session
     * started 15 s after another in its worktree ended failed `worktree leased · … saving`, and
     * the save finished 15 s later). While the holder is `ending` (saving before it ends),
     * `unreachable` or `lapsed`, the launch looks again every `leaseWaitInterval` and the session
     * reads `starting · waiting · the previous session in this worktree is saving`. It goes on
     * only on what a retry by hand would have gone on: the lease `free` — released after the
     * holder's end was confirmed (ADR-0002 "Replacement and pickup") — or `held` by a reachable
     * executor it joins. Nothing is stopped and nothing is assumed to have ended. Past
     * `leaseWait` the last reading is answered, and the caller refuses it as before.
     */
    const awaitWorktreeHolder = Effect.fnUntraced(
      function* (
        session: Session,
        ownLaunch: string | null,
        deadline: number = clock.currentTimeMillisUnsafe() +
          Duration.toMillis(drainPolicy.leaseWait),
      ) {
        let said: string | null = null;
        while (true) {
          const holder = yield* leaseHolderWorkspace(session, ownLaunch);
          if (sessionScopes.peek(session.id).worktreeWait === "stopped") {
            return yield* new LaunchCancelledError({
              reason: "worktree-wait",
              message:
                "stopped while waiting for the previous session in this worktree · nothing launched",
            });
          }
          // The holder's launch is still handing its home over: a join would start on the
          // previous person's memory, or have Codex's database moved from under it.
          const handingOver =
            holder.kind === "held" &&
            memoryHandovers.has(session.worktreeId) &&
            clock.currentTimeMillisUnsafe() < deadline;
          if (handingOver) {
            yield* Effect.sleep(drainPolicy.leaseWaitInterval);
            continue;
          }
          if (
            holder.kind === "free" ||
            holder.kind === "held" ||
            clock.currentTimeMillisUnsafe() >= deadline
          ) {
            if (said !== null) {
              yield* Effect.logInfo(
                `session engine: capture mode · launch waited for the worktree · ${holder.kind}`,
              ).pipe(Effect.annotateLogs({ sessionId: session.id }));
            }
            return holder;
          }
          const words = leaseWaitWords(holder);
          if (words !== said) {
            // Why, in the platform's words: a 404 while the holder's heartbeat is live is not
            // "not answering", and the line says what was observed.
            yield* Effect.logInfo(
              "session engine: capture mode · the worktree's previous executor has not ended · the launch waits",
            ).pipe(
              Effect.annotateLogs({
                sessionId: session.id,
                holderSessionId: holder.sessionId,
                holder: holder.kind,
                ...(holder.kind === "unreachable"
                  ? { leaseLive: true, observed: holder.observed }
                  : {}),
              }),
            );
            yield* sayLaunchPhase(session.id, words);
            said = words;
          }
          yield* Effect.sleep(drainPolicy.leaseWaitInterval);
        }
      },
      (effect, session, _ownLaunch, _deadline) =>
        sessionScopes.hold(session.id)(
          Effect.acquireUseRelease(
            sessionScopes.update(session.id, (state) => ({ ...state, worktreeWait: "waiting" })),
            () => effect,
            () => sessionScopes.update(session.id, (state) => ({ ...state, worktreeWait: "none" })),
          ),
        ),
    );

    /**
     * Release the worktree lease when its holder is the executor in `workspaceId`. A lease of
     * this session bound to a launch is that launch's: released for `workspaceId` only while
     * the row names that executor under that very launch, never for an earlier executor of the
     * session whose end is observed after a later one took the worktree.
     */
    const releaseLeaseOfWorkspace = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: SealantWorkspaceId,
    ) {
      if (capture === null) return;
      const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
      if (lease === null || lease.executorId === null || lease.executorId.startsWith("mend:")) {
        return;
      }
      // The holder asked for an executor whose answer is not on its row: the lease may be that
      // executor's, whatever ended here.
      if (yield* createUnanswered(SessionId.make(lease.executorId))) return;
      const holder =
        lease.executorId === session.id
          ? session
          : yield* sessions
              .byId(SessionId.make(lease.executorId))
              .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (holder === null || (yield* leaseExecutorWorkspace(holder, lease)) !== workspaceId) {
        return;
      }
      yield* owedBeforeRelease(workspaceId);
      const released = yield* capture.chains.release(sessionRootOf(session), lease.epoch);
      if (released) {
        yield* Effect.logInfo("session engine: worktree lease released").pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            worktreeId: session.worktreeId,
            workspaceId,
            epoch: lease.epoch,
          }),
        );
      }
    });

    return WorktreeLeases.of({
      launchUnresolved,
      leaseExecutorWorkspace,
      judgeLapsedLease,
      leaseHolderWorkspace,
      awaitWorktreeHolder,
      releaseLeaseOfWorkspace,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    WorktreeLeases,
    never,
    | AgentMemoryMarks
    | SessionPrincipals
    | SessionScopeRegistry
    | SealantPlatformServices
    | CaptureDrainPolicy
    | ExecutorIdentity
    | DrainRegistry
    | DeferredWork
    | LaunchRegistry
    | SessionWords
    | SessionGates
    | WorkspaceLookups
    | SessionExecutorsRepo
    | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    WorktreeLeases,
    never,
    | WorktreesRepo
    | SessionLaunchRecordsRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | ResourceRuntime
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorsRepo
    | SessionExecutorEvidenceRepo
    | SessionListsRepo
    | SessionProcessesRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          AgentMemoryMarks.layer,
          SessionPrincipals.layer,
          ExecutorIdentity.layer,
          DrainRegistry.layer,
          DeferredWork.layer,
          LaunchRegistry.layer,
          SessionWords.layer,
          SessionGates.layer,
          WorkspaceLookups.layer,
        ),
      ),
    ),
  );
}
