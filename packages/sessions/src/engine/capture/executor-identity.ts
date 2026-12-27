import type { OrganizationSettingsRepo } from "@mend/db";
import {
  SessionExecutorEvidenceRepo,
  SessionListsRepo,
  SessionCaptureDrainsRepo,
  SessionsRepo,
  WorktreesRepo,
  SessionExecutorsRepo,
} from "@mend/db";
import type { CaptureSavedObservation } from "@mend/db";
import type { CaptureUnsavedObservation } from "@mend/db";
import { SessionId, type WorktreeId, SealantWorkspaceId } from "@mend/domain";
import { type Session, type CapturePosition, sessionRootOf } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { DeploymentConfig } from "@mend/store";
import { Effect, Context, Layer } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import type { CaptureCompletionSeal } from "../../capture-seals.ts";
import {
  standbyEpochOf,
  isStandbyPlaceholderAnswer,
  type StandbyPlaceholder,
} from "../../hot-pool.ts";
import { standbyLaunchIdOf } from "../capture.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What ExecutorIdentity offers the rest of the engine. */
export interface ExecutorIdentityShape {
  readonly evidenceSettled: (workspaceId: string) => Effect.Effect<boolean>;
  readonly workspaceFinalFlushed: (
    worktreeId: WorktreeId,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<boolean>;
  readonly leasedExecutorOf: (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<{ executorId: string; epoch: number } | null>;
  readonly executorLaunchIdOf: (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<string | null>;
  readonly executorAnswersOf: (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<{
    saved: CaptureSavedObservation | null;
    unsaved: readonly CaptureUnsavedObservation[];
    version: number;
    placeholder: { launchId: string; epoch: number } | null;
  }>;
  readonly standbyPlaceholderOf: (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<{ launchId: string; epoch: number } | null>;
  readonly executorSealRecordOf: (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<{
    seal: CaptureCompletionSeal;
    position: CapturePosition;
    holder: SessionId;
  } | null>;
}

/**
 * Which executor runs in a workspace, as Mend knows it: the lease that names it, its launch, what
 * it answered, the standby it was, and the store's sealed record of its final flush.
 */
export class ExecutorIdentity extends Context.Service<ExecutorIdentity, ExecutorIdentityShape>()(
  "@mend/sessions/engine/capture/ExecutorIdentity",
) {
  static readonly make: Effect.Effect<
    ExecutorIdentityShape,
    never,
    | SessionPrincipals
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
    | WorktreesRepo
  > = Effect.gen(function* () {
    const sessionExecutorEvidence = yield* SessionExecutorEvidenceRepo;
    const sessionLists = yield* SessionListsRepo;
    const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
    const sessions = yield* SessionsRepo;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const { capture } = yield* SessionPrincipals;
    const worktrees = yield* WorktreesRepo;

    /** Nothing asked and unpublished: the evidence kept is all that was received. */
    const evidenceSettled = (workspaceId: string) =>
      sessionExecutorEvidence.evidenceFenced(workspaceId).pipe(Effect.map((fenced) => !fenced));

    /**
     * Whether a final flush was sent to `workspaceId` by any session of the worktree: such an
     * executor admits nothing more (no exec, no session, no replan), so nothing is started,
     * joined or resumed in it — the next run is a fresh executor.
     */
    const workspaceFinalFlushed = Effect.fnUntraced(function* (
      worktreeId: WorktreeId,
      workspaceId: SealantWorkspaceId,
    ) {
      if (capture === null) return false;
      for (const member of yield* sessionLists.listForWorktree(worktreeId)) {
        if ((yield* sessionCaptureDrains.finalFlushedWorkspace(member.id)) === workspaceId)
          return true;
      }
      return false;
    });

    /**
     * The executor in `workspaceId` as the worktree's lease still names it — the session its
     * channel token was issued for, and its epoch: held by `session`, or by the session whose
     * workspace it is. Null once released, or when another executor holds the worktree.
     */
    const leasedExecutorOf = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: SealantWorkspaceId,
    ) {
      if (capture === null) return null;
      const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
      if (lease === null || lease.executorId === null || lease.executorId.startsWith("mend:")) {
        return null;
      }
      const held = { executorId: lease.executorId, epoch: lease.epoch };
      if (lease.executorId === session.id) {
        return session.sealantWorkspaceId === null || session.sealantWorkspaceId === workspaceId
          ? held
          : null;
      }
      const holder = yield* sessions
        .byId(SessionId.make(lease.executorId))
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      return holder !== null && holder.sealantWorkspaceId === workspaceId ? held : null;
    });

    /**
     * The launch of the executor in `workspaceId`, as Mend knows it: the session's own when its
     * row names that workspace, else the lease holder's whose workspace it is. Null when
     * neither names one.
     */
    const executorLaunchIdOf = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: SealantWorkspaceId,
    ) {
      const own = yield* sessionExecutors.executorLaunchOf(session.id);
      if (own !== null && own.workspaceId === workspaceId) return own.launchId;
      const leased = yield* leasedExecutorOf(session, workspaceId);
      if (leased === null) return null;
      const held = yield* sessionExecutors.executorLaunchOf(SessionId.make(leased.executorId));
      return held !== null && held.workspaceId === workspaceId ? held.launchId : null;
    });

    /**
     * Everything the executor in `workspaceId` answered about its capture, whoever asked
     * (cross-repo decision 14, review 2026-09-28 (5) #3): its own evidence — the latest
     * completed final flush and the latest answer that said it held unsaved work, as the
     * executor ordered them (0087, decision 17) — and the version read (decision 18). A
     * session's own row repeats answers the executor's row already holds, without the position
     * that orders them, so it is not consulted.
     */
    const executorAnswersOf = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: SealantWorkspaceId,
    ) {
      const evidence = yield* sessionExecutorEvidence.executorEvidenceOf(workspaceId);
      const kept = evidence?.unsaved ?? [];
      // A claimed standby's answers under its placeholder are about the base it booted on, not
      // the worktree its claim re-planned it onto (SLNT-1044): kept as received, never weighed
      // as this executor's unsaved work. Left out here, where every decision reads them, so an
      // executor that kept one before this rule reads by it too.
      const placeholder =
        kept.length === 0 ? null : yield* standbyPlaceholderOf(session, workspaceId);
      return {
        saved: evidence?.saved ?? null,
        unsaved:
          placeholder === null
            ? kept
            : kept.filter((answer) => !isStandbyPlaceholderAnswer(answer.position, placeholder)),
        version: evidence?.version ?? 0,
        placeholder,
      };
    });

    /**
     * The placeholder the executor in `workspaceId` answered under before its claim's re-plan
     * took, when it is a claimed standby (`hot-pool.ts` "Capture-mode standby"): its launch, and
     * the synthetic epoch it booted under — its pool row's creation, which its claim recorded as
     * the executor's start. Null for any other executor, or when its start is not that one.
     */
    const standbyPlaceholderOf = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: SealantWorkspaceId,
    ) {
      const launchId = yield* executorLaunchIdOf(session, workspaceId);
      const prefix = standbyLaunchIdOf("");
      if (launchId === null || !launchId.startsWith(prefix)) return null;
      // The standby's launch names its pool row, whose id the claiming session took.
      const holder =
        launchId === standbyLaunchIdOf(session.id)
          ? session
          : yield* sessions
              .byId(SessionId.make(launchId.slice(prefix.length)))
              .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (
        holder === null ||
        launchId !== standbyLaunchIdOf(holder.id) ||
        holder.sealantWorkspaceId !== workspaceId ||
        holder.executorStartedAt === null
      ) {
        return null;
      }
      return {
        launchId,
        epoch: standbyEpochOf(holder.executorStartedAt),
      } satisfies StandbyPlaceholder;
    });

    /**
     * Whether every repository of the worktree is sealed by the executor that ended. sealantd ends
     * each root's chain with a seal of its own, and one executor holds them all under one launch: a
     * checkout whose lease still names that launch, with no standing seal or a capture after it,
     * holds work that may exist nowhere else. A completion is attested for the workspace, never
     * for the root alone.
     */
    const checkoutsSealed = Effect.fnUntraced(function* (
      session: Session,
      launchId: string,
      executorId: string,
    ) {
      if (capture === null || session.rootWorktreeId === null) return true;
      const { checkouts } = yield* worktrees.checkoutsOf(session.rootWorktreeId).pipe(Effect.orDie);
      for (const { worktree } of checkouts) {
        const lease = yield* capture.chains.leaseOf(worktree.id);
        // Joined the project since: this executor never had it.
        if (lease === null || lease.executorId !== executorId || lease.launchId !== launchId)
          continue;
        const seal = yield* capture.seals.sealedCompletion(worktree.id, launchId, lease.epoch);
        if (seal === null || seal.epoch !== lease.epoch) return false;
        const chain = yield* capture.chains.headOf(worktree.id);
        if (chain !== null && chain.headEpoch === lease.epoch && chain.headN > seal.n) return false;
      }
      return true;
    });

    /**
     * The store's sealed record (`CaptureSeals`) of the executor in `workspaceId`'s completed
     * final flush, bound to that executor and its epoch, with no capture registered after it
     * under that epoch. Null otherwise.
     */
    const executorSealRecordOf = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: SealantWorkspaceId,
    ) {
      if (capture === null) return null;
      const executor = yield* leasedExecutorOf(session, workspaceId);
      if (executor === null) return null;
      // The seal names one physical executor — its launch (cross-repo decision 5) — and only
      // the launch recorded with this very workspace is the executor being asked about. No
      // launch recorded with it: nothing to attest.
      const launch = yield* sessionExecutors.executorLaunchOf(SessionId.make(executor.executorId));
      if (launch === null || launch.workspaceId !== workspaceId) return null;
      const seal = yield* capture.seals.sealedCompletion(
        sessionRootOf(session),
        launch.launchId,
        executor.epoch,
      );
      if (seal === null || seal.epoch !== executor.epoch) return null;
      if (seal.executorId !== launch.launchId) return null;
      const chain = yield* capture.chains.headOf(sessionRootOf(session));
      if (chain !== null && chain.headEpoch === executor.epoch && chain.headN > seal.n) {
        return null;
      }
      if (!(yield* checkoutsSealed(session, launch.launchId, executor.executorId))) return null;
      // Where the executor sealed, in its own order (`final_seal.boot_id`, `.boot_generation`,
      // `.observation`); a seal without that stamp is ordered against nothing.
      const position: CapturePosition = {
        epoch: seal.epoch,
        launchId: seal.executorId,
        bootId: seal.bootId ?? null,
        bootGeneration: seal.bootGeneration ?? null,
        observation: seal.observation ?? null,
        headN: seal.n,
      };
      return { seal, position, holder: SessionId.make(executor.executorId) };
    });

    return ExecutorIdentity.of({
      evidenceSettled,
      workspaceFinalFlushed,
      leasedExecutorOf,
      executorLaunchIdOf,
      executorAnswersOf,
      standbyPlaceholderOf,
      executorSealRecordOf,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ExecutorIdentity,
    never,
    | SessionPrincipals
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
    | WorktreesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ExecutorIdentity,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
    | WorktreesRepo
  > = memoizedLayer(() => this.layerNoDeps.pipe(Layer.provide(SessionPrincipals.layer)));
}
