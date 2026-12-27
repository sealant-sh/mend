import { SessionExecutorsRepo, SharedConversationsRepo } from "@mend/db";
import { SealantWorkspaceId } from "@mend/domain";
import { sessionRootOf } from "@mend/domain/workbench";
import {
  forkSealantBackground,
  type WorkspaceRef,
  type SealantPlatformServices,
  SealantWorkspaces,
} from "@mend/sealant";
import { Effect, Option, Cause, Context, Layer, type Scope } from "effect";

import { ResourceRuntime } from "../../resources/runtime.ts";
import { WorkspaceCaller } from "../../workspace-caller.ts";
import { ExecutorEndWrites } from "../capture/executor-end-writes.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { CaptureLaunchSetup } from "../capture/launch-setup.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { SessionPrincipals } from "../principals.ts";
import { LaunchSteps } from "../provisioning/launch-steps.ts";
import { WorkspaceCreates } from "../provisioning/workspace-create.ts";
import { SessionWords } from "../session-words.ts";
import { failureWords, onFailureOrDefect } from "../unrecorded.ts";
import { ExecutorCreates } from "./executor-create.ts";
import {
  type FreshLaunchContext,
  type FreshLaunchError,
  type ProvisionedExecutor,
  createRefused,
  launchEndWords,
} from "./fresh-launch-state.ts";

/** A fresh launch's cold executor: its create asked and accepted, held until its process row names it. */
export interface ColdExecutorsShape {
  /**
   * The executor the platform accepted is the session's at once: on the row (capture mode) before
   * any setup command, relocation, install or harness runs in it.
   */
  readonly acceptExecutor: (
    ctx: FreshLaunchContext,
    workspace: WorkspaceRef,
    launch: string,
  ) => Effect.Effect<void>;
  /** An executor the launch gives up: stopped (co-located), or drained in the background (capture mode). */
  readonly abandonExecutor: (
    ctx: FreshLaunchContext,
    workspace: WorkspaceRef,
    message: string,
  ) => Effect.Effect<void>;
  /**
   * From the moment a provision answers with its executor until the process row names it, the one
   * exit handler (`launchInternalBody`) ends what the launch holds however it stops short.
   */
  readonly holdUnrecorded: (ctx: FreshLaunchContext, workspace: WorkspaceRef) => void;
  /**
   * A cold executor created under `key`: the head it lays down and whether the worktree binds a
   * resource read after the lease claim, the create asked and accepted, its claim or key released
   * or resolved however the provision ends before an executor exists.
   */
  readonly provisionCold: (
    ctx: FreshLaunchContext,
    key: string,
  ) => Effect.Effect<ProvisionedExecutor, FreshLaunchError>;
}

export class ColdExecutors extends Context.Service<ColdExecutors, ColdExecutorsShape>()(
  "@mend/sessions/engine/launches/ColdExecutors",
) {
  static readonly make: Effect.Effect<
    ColdExecutorsShape,
    never,
    | ExecutorCreates
    | Scope.Scope
    | SealantPlatformServices
    | ResourceRuntime
    | WorkspaceCaller
    | SessionExecutorsRepo
    | SharedConversationsRepo
    | SessionPrincipals
    | SessionWords
    | ExecutorEndWrites
    | LaunchRegistry
    | CaptureLaunchSetup
    | SessionGates
    | WorkspaceCreates
    | LaunchSteps
    | ProcessWatch
    | SessionReconciles
  > = Effect.gen(function* () {
    const { resolveExecutorCreate } = yield* ExecutorCreates;
    const scope = yield* Effect.scope;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const resourceRuntime = yield* ResourceRuntime;
    // Whose platform identity a call about a workspace runs as (`workspace-caller.ts`): the
    // engine tells it when a creator is recorded, and asks it before restoring a process.
    const workspaceCaller = yield* WorkspaceCaller;
    const sessionExecutors = yield* SessionExecutorsRepo;
    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* SharedConversationsRepo;
    const { owned, capture } = yield* SessionPrincipals;
    const { watchLaunchPhase } = yield* SessionWords;
    const { noteExecutorResource } = yield* ExecutorEndWrites;
    const { creatingExecutors } = yield* LaunchRegistry;
    const { restoredCaptureOf } = yield* CaptureLaunchSetup;
    const { stoppedDuringLaunch } = yield* SessionGates;
    const { provisionWorkspace } = yield* WorkspaceCreates;
    const { timeLaunchStep } = yield* LaunchSteps;
    const { settleSession } = yield* ProcessWatch;
    const { stopWorkspaceIfUnleased } = yield* SessionReconciles;

    /** One launch's cold executor steps, over that launch's hold (`FreshLaunchHold`). */
    const coldOf = (ctx: FreshLaunchContext) => {
      const { sessionId, admitted, hold, unrecorded, adopted, launchWorktree } = ctx;
      const { waking, session, project, shape, reusedCreateKey, ownerUserId, resolvedPlacement } =
        admitted;
      const pairedNode = resolvedPlacement.kind === "node" ? resolvedPlacement.node : null;
      // Capture mode: the executor the platform accepted is the session's at once — its
      // workspace on the row before any setup command, relocation, install or harness runs in
      // it (review 2026-09-28 #7). Whatever fails after that leaves an addressable executor that
      // holds removal and its worktree until its end is observed, and it is drained, never
      // stopped outright: it may hold work nothing else has.
      // The launch identity of the executor this launch is asking for (cross-repo decision 5):
      // set by each create before it is asked, never shared with another executor.
      const acceptExecutor = (workspace: WorkspaceRef, launch: string) =>
        Effect.gen(function* () {
          hold.executorCreated = true;
          if (capture === null) return;
          yield* sessionExecutors.recordAcceptedWorkspace(
            sessionId,
            SealantWorkspaceId.make(workspace.id),
            hold.executorStartedAt,
            launch,
            pairedNode === null
              ? null
              : {
                  nodeId: pairedNode.nodeId,
                  nodeName: pairedNode.name,
                  runtime: pairedNode.runtime,
                },
          );
          yield* workspaceCaller.recorded(workspace.id, ownerUserId);
          yield* noteExecutorResource(sessionId, workspace);
        });
      const abandonExecutor = (workspace: WorkspaceRef, message: string) =>
        capture === null
          ? sealantWorkspaces.stopWorkspace(workspace.id).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: stop workspace failed; skipped",
              }),
            )
          : Effect.logWarning(
              "session engine: capture mode · the launch failed after its executor was created · draining it",
            ).pipe(
              Effect.annotateLogs({ sessionId, workspaceId: workspace.id, message }),
              Effect.andThen(
                forkSealantBackground(
                  owned(sessionId)(
                    stopWorkspaceIfUnleased(sessionId, { force: true, reason: "stop" }),
                  ),
                  scope,
                ),
              ),
              Effect.asVoid,
            );
      // Set once the session's row names this co-located launch's workspace
      // (`recordAcceptedWorkspace`).
      /**
       * What an ended launch step leaves of its executor. A failure or a defect abandons it, as a
       * failed launch always has. An interruption (a shutdown) leaves an executor a row names — the
       * session's (`acceptExecutor` in capture mode, `recordAcceptedWorkspace`) or the pool's (a
       * claimed standby) — to whatever reads that row at the next start, and reaps one nothing
       * names, which would otherwise run until the platform's TTL.
       */
      const abandonAfter = (workspace: WorkspaceRef, cause: Cause.Cause<unknown>) =>
        Cause.hasInterruptsOnly(cause) && (capture !== null || adopted || hold.workspaceRecorded)
          ? Effect.void
          : abandonExecutor(workspace, failureWords(cause));
      // The key this launch's create is asked under, written on the row right before it is
      // asked (`createKey.onAsking`); null until then.
      const releaseUnusedClaim = Effect.gen(function* () {
        if (capture === null || hold.launchClaim === null || hold.executorCreated) return;
        // A create asked again under a key whose earlier attempt never answered holds that
        // attempt's claim (review 2026-09-28 (5) #13): this attempt's failure says nothing of
        // the earlier one, which may still commit. The claim stays until the key resolves —
        // an executor found under it, or the platform's fence (`resolveExecutorCreate`).
        if (
          reusedCreateKey !== null &&
          (yield* sessionExecutors.executorCreateOf(sessionId)) === reusedCreateKey
        ) {
          return;
        }
        const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
        if (lease?.executorId !== sessionId || lease.epoch !== hold.launchClaim.epoch) return;
        yield* capture.chains.release(sessionRootOf(session), hold.launchClaim.epoch);
        yield* Effect.logInfo(
          "session engine: capture mode · launch failed before any executor · lease released",
        ).pipe(Effect.annotateLogs({ sessionId, epoch: hold.launchClaim.epoch }));
      });
      // The capture this launch's setup commands were skipped for (`prepareExecutor`): said on
      // the session line once the launch starts.
      // The fence of the take on the session's conversation this launch holds once it has one
      // (`startInConversation`), until its process row is recorded with it.
      /**
       * From the moment a provision answers with its executor until the process row names it, the
       * executor is this launch's alone, and one handler (`launchInternalBody`) ends what it holds
       * however the launch stops short, at whichever step: the take on its conversation given back,
       * the executor abandoned as after any failed launch (`abandonAfter`: an interruption leaves
       * one a row names for the next start), and the session settled failed unless the launch was
       * interrupted or its owner stopped it. A step that settles in its own words settles first.
       */
      const holdUnrecorded = (workspace: WorkspaceRef) => {
        unrecorded.cleanup = (cause) =>
          Effect.gen(function* () {
            const fence = hold.heldFence;
            if (fence !== null) yield* harnessLayouts.releaseConversation(sessionId, { fence });
            yield* abandonAfter(workspace, cause);
            if (Cause.hasInterruptsOnly(cause) || stoppedDuringLaunch(sessionId)) return;
            yield* settleSession(sessionId, "failed", launchEndWords(Cause.squash(cause))).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            );
          });
      };
      const provisionCold = (key: string) => {
        // One launch per physical executor: a fresh key, or — for a create whose answer was
        // lost and that nothing is on record for yet — the same key asked again, which can
        // only ever make that one executor. Minted before the lease is claimed for it.
        hold.launchId = key;
        // Read after this launch's lease claim: the head the executor's plan lays down, and
        // whether the worktree binds a resource at this create.
        return Effect.all([
          restoredCaptureOf(sessionRootOf(session)),
          resourceRuntime.bindsAny(project.id, session.worktreeId),
        ]).pipe(
          Effect.flatMap(([restoredFrom, bindsResources]) =>
            provisionColdFrom(key, restoredFrom, bindsResources),
          ),
          timeLaunchStep(sessionId, "provision"),
          Effect.tap((provisioned) =>
            Effect.sync(() => {
              hold.setupSkippedFrom = provisioned.setupSkippedFrom;
              holdUnrecorded(provisioned.workspace);
            }),
          ),
        );
      };
      const sessionRuntime = launchWorktree.sessionRuntime;
      const provisionColdFrom = (
        key: string,
        restoredFrom: number | null,
        bindsResources: boolean,
      ) => {
        // The executor this provision's create answered with, once it has.
        let created: WorkspaceRef | null = null;
        return provisionWorkspace({
          project,
          purpose: session.purpose,
          runtime: sessionRuntime,
          pairedNode,
          accessPolicy: launchWorktree.accessPolicy,
          restoredFrom,
          ...((pairedNode !== null || sessionRuntime === "boat") && !bindsResources
            ? { resources: "none" as const }
            : {}),
          sessionId,
          layout: { launch: hold.launchLayout, worktreeId: session.worktreeId },
          socketDir: hold.socketDir,
          shape,
          ownerUserId,
          // A launch the owner stopped keeps the stop's words: its build failing afterwards
          // (stood down, or given up on) is not how the session ended.
          onFailure: (message, failure) =>
            stoppedDuringLaunch(sessionId)
              ? Effect.void
              : settleSession(
                  sessionId,
                  "failed",
                  launchEndWords(failure === undefined ? message : failure),
                ).pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "session engine: settle session failed; skipped",
                  }),
                ),
          onCreated: (workspace) =>
            Effect.suspend(() => {
              created = workspace;
              return acceptExecutor(workspace, key);
            }),
          abandon: abandonExecutor,
          launchId: key,
          // A paired node runs its own runtime; elsewhere the worktree's (`host-vm` boots a
          // microVM, which the launch's words name).
          watchCreate: watchLaunchPhase(sessionId, pairedNode?.runtime ?? sessionRuntime),
          ...(waking ? {} : { warmHarness: session.harness }),
          ...(capture === null
            ? {}
            : {
                createKey: {
                  key,
                  onAsking: Effect.gen(function* () {
                    creatingExecutors.add(sessionId);
                    yield* sessionExecutors.recordExecutorCreate(sessionId, key);
                    hold.createKey = key;
                  }),
                },
              }),
        }).pipe(
          // A defect too: the claim or the key is released or resolved as after any failure. An
          // interruption (a shutdown) leaves both as the row says, for the next start: the claim
          // lapses with its TTL and a key asked is resolved by the platform's fence.
          onFailureOrDefect((cause) => {
            const error = Cause.findErrorOption(cause);
            return hold.createKey === null || hold.executorCreated
              ? releaseUnusedClaim
              : // The create was asked and did not answer with a workspace. A refusal (4xx)
                // made none under THIS attempt; anything else may have made one Mend has not
                // seen. A key asked again after an earlier attempt that never answered stays
                // reserved whatever this attempt heard (review 2026-09-28 (5) #13): a
                // refusal — a validation sealant runs before its idempotent replay, an access
                // check — disproves nothing of that earlier request, which may still commit.
                // Only an executor found under the key or the platform's fence releases it.
                Option.isSome(error) && createRefused(error.value)
                ? hold.createKey === reusedCreateKey
                  ? Effect.logWarning(
                      "session engine: capture mode · executor create · asked again and refused · the earlier attempt is still unresolved · the key stays reserved",
                    ).pipe(
                      Effect.annotateLogs({
                        sessionId,
                        key: hold.createKey,
                        status:
                          error.value._tag === "SealantPlatformError" ? error.value.status : null,
                        error: error.value.message,
                      }),
                    )
                  : sessionExecutors
                      .clearExecutorCreate(sessionId, hold.createKey)
                      .pipe(Effect.andThen(releaseUnusedClaim))
                : resolveExecutorCreate(sessionId, hold.createKey).pipe(Effect.asVoid);
          }),
          // A provision that failed after its create answered abandons the executor itself
          // (`stop`). One that died or was interrupted there would leave it running.
          Effect.onError((cause) => {
            const workspace = created;
            return workspace === null || Option.isSome(Cause.findErrorOption(cause))
              ? Effect.void
              : abandonAfter(workspace, cause);
          }),
          Effect.ensuring(Effect.sync(() => creatingExecutors.delete(sessionId))),
        );
      };
      return {
        acceptExecutor,
        abandonExecutor,
        abandonAfter,
        holdUnrecorded,
        provisionCold,
      };
    };

    return ColdExecutors.of({
      acceptExecutor: (ctx, workspace, launch) => coldOf(ctx).acceptExecutor(workspace, launch),
      abandonExecutor: (ctx, workspace, message) => coldOf(ctx).abandonExecutor(workspace, message),
      holdUnrecorded: (ctx, workspace) => coldOf(ctx).holdUnrecorded(workspace),
      provisionCold: (ctx, key) => coldOf(ctx).provisionCold(key),
    });
  });

  static readonly layerNoDeps: Layer.Layer<
    ColdExecutors,
    never,
    | ExecutorCreates
    | SealantPlatformServices
    | ResourceRuntime
    | WorkspaceCaller
    | SessionExecutorsRepo
    | SharedConversationsRepo
    | SessionPrincipals
    | SessionWords
    | ExecutorEndWrites
    | LaunchRegistry
    | CaptureLaunchSetup
    | SessionGates
    | WorkspaceCreates
    | LaunchSteps
    | ProcessWatch
    | SessionReconciles
  > = Layer.effect(this, this.make);
}
