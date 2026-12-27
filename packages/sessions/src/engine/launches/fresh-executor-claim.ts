import { SessionsRepo, HotWorkspacesRepo, WorktreesRepo } from "@mend/db";
import { SessionId, SealantWorkspaceId } from "@mend/domain";
import {
  launchLogRepositoryJoined,
  personalNodeTurnRefusal,
  type ComputePlacementTarget,
  type HarnessLayout,
  type Session,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { HotWorkspace } from "@mend/domain/workbench";
import { forkSealantBackground } from "@mend/sealant";
import { Effect, Duration, Clock, Context, Layer, type Scope } from "effect";

import { LAUNCH_CLAIM_TTL_SECONDS } from "../../capture-channel.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import { SHARED_AS_BEFORE, type LaunchLayout } from "../../harness-layout-steps.ts";
import { standbyLaunchIdOf } from "../capture.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { CaptureLaunchSetup } from "../capture/launch-setup.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { WorktreeLeases } from "../capture/worktree-leases.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { type SpreadWorktree, WorktreeCreation } from "../executors/worktree-creation.ts";
import { type ResolvedComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { LinkedProjects } from "../provisioning/linked-projects.ts";
import { PersonDeliveries } from "../provisioning/person-delivery.ts";
import { PersonDotfiles } from "../provisioning/person-dotfiles.ts";
import { platformShape } from "../provisioning/workspace-inputs.ts";
import { SessionBusyError, LaunchRefusedError, LaunchStepFailedError } from "../refusals.ts";
import { SessionWords } from "../session-words.ts";
import { Standbys } from "../standbys.ts";
import type { StandbysShape } from "../standbys.ts";
import { failureWords, onFailureOrDefect } from "../unrecorded.ts";
import {
  type AdmittedLaunch,
  type FreshLaunchError,
  executorCreateKeyFor,
  launchSettles,
} from "./fresh-launch-state.ts";
import { savedConversationArgv } from "./launch-plan.ts";
import { RetainedLaunches } from "./retained-launch.ts";

/**
 * Verify that joining `holder`'s already-running executor satisfies this session's requested
 * compute placement (ADR 0030): an explicit `server` request cannot silently join a paired PC,
 * and a node-pinned request cannot silently join the server (when fallback is off) or a different
 * node/runtime.
 */
const joinPlacementRefusal = (
  requested: ComputePlacementTarget | null,
  resolved: ResolvedComputePlacement,
  holder: Session,
): string | null => {
  const holderLabel = holder.executorNodeName ?? holder.executorNodeId;
  if (requested?.kind === "server") {
    if (holder.executorNodeId !== null) {
      return `This worktree is currently running on ${holderLabel}, while this session requested the server. Stop the active session or let this session use the live worktree.`;
    }
    return null;
  }
  if (requested?.kind === "local") {
    if (holder.executorNodeId === null) {
      if (requested.fallbackToServer !== true) {
        return "This worktree is currently running on the server, while this session is set to run on your hardware. Stop the active session or choose Server (cloud).";
      }
      return null;
    }
    if (requested.runtime !== undefined && holder.executorNodeRuntime !== requested.runtime) {
      return `This worktree is currently running on ${holderLabel} with ${holder.executorNodeRuntime ?? "an unknown runtime"}, while this session requested ${requested.runtime}. Stop the active session first.`;
    }
    return null;
  }
  if (requested?.kind === "node") {
    if (holder.executorNodeId === null) {
      if (!requested.fallbackToServer) {
        return "This worktree is currently running on the server, while this session requires a paired node without server fallback. Stop the active session or allow server fallback.";
      }
      return null;
    }
    if (holder.executorNodeId !== requested.nodeId) {
      return `This worktree is currently running on ${holderLabel}, which is not the paired node requested for this session. Stop the active session first.`;
    }
    if (requested.runtime !== undefined && holder.executorNodeRuntime !== requested.runtime) {
      return `This worktree is currently running on ${holderLabel} with ${holder.executorNodeRuntime ?? "an unknown runtime"}, while this session requested ${requested.runtime}. Stop the active session first.`;
    }
    return null;
  }
  // No explicit per-session override: if placement resolved to a specific paired node, do not
  // silently attach to a different paired node.
  if (
    resolved.kind === "node" &&
    holder.executorNodeId !== null &&
    holder.executorNodeId !== resolved.node.nodeId
  ) {
    return `This worktree is currently running on ${holderLabel}, while your compute placement targets ${resolved.node.name}. Stop the active session or switch placement.`;
  }
  return null;
};

/** A claimed standby, adopted as the session's executor. */
export type AdoptedStandby = NonNullable<
  Effect.Success<ReturnType<StandbysShape["adoptClaimedWorkspace"]>>
>;

/**
 * Where a fresh launch's executor comes from: the standby it claimed, the lease holder's executor
 * it joins, or the worktree's lease claimed for a cold executor of its own.
 */
export type ClaimedLaunch =
  | { readonly kind: "joined"; readonly session: Session }
  | {
      readonly kind: "own";
      /** The session as the claim left it: with its worktree's root, once it has one. */
      readonly session: Session;
      /** The repositories that joined the worktree at this launch. */
      readonly joined: SpreadWorktree["joined"];
      /** The session's row in the hot pool, when it claimed a standby at provision. */
      readonly claimedEntry: HotWorkspace | null;
      /** The claimed standby, adopted: null when there was none or it does not serve this launch. */
      readonly adopted: AdoptedStandby | null;
      /** The claimed standby's layout, decided before anything was asked of it. */
      readonly standbyLayout: LaunchLayout | null;
      /** The cold executor's launch identity, minted before its lease is claimed. */
      readonly coldLaunchKey: string;
      readonly launchLayout: LaunchLayout;
      /** Capture mode: the lease this launch claimed, or kept from a create asked again. */
      readonly launchClaim: { readonly epoch: number } | null;
    };

/** A fresh launch's executor found: a claimed standby, a join, or the worktree's lease for a cold one. */
export interface FreshExecutorClaimsShape {
  /** The harness layout an executor of this launch runs in, decided before its create commits to it. */
  readonly decideLayout: (
    sessionId: SessionId,
    admitted: AdmittedLaunch,
    layoutLaunchId: string,
    standby: HarnessLayout | null,
  ) => Effect.Effect<LaunchLayout, FreshLaunchError>;
  /**
   * The claimed standby adopted, or drained when it cannot serve this launch; in capture mode the
   * lease holder's executor joined (the launch then runs there) or waited out, capture 0 attached,
   * and the worktree's lease claimed for this launch's cold executor.
   */
  readonly claim: (
    sessionId: SessionId,
    admitted: AdmittedLaunch,
  ) => Effect.Effect<ClaimedLaunch, FreshLaunchError>;
}

export class FreshExecutorClaims extends Context.Service<
  FreshExecutorClaims,
  FreshExecutorClaimsShape
>()("@mend/sessions/engine/launches/FreshExecutorClaims") {
  static readonly make: Effect.Effect<
    FreshExecutorClaimsShape,
    never,
    | RetainedLaunches
    | Scope.Scope
    | CaptureDrainPolicy
    | SessionsRepo
    | HotWorkspacesRepo
    | WorktreesRepo
    | WorktreeCreation
    | SessionWords
    | SessionPrincipals
    | CaptureLaunchSetup
    | SessionGates
    | WorktreeLeases
    | DrainRegistry
    | ExecutorLayouts
    | PersonDeliveries
    | PersonDotfiles
    | LinkedProjects
    | Standbys
    | ProcessWatch
    | SessionReconciles
  > = Effect.gen(function* () {
    const { launchInRetainedWorkspace } = yield* RetainedLaunches;
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    const drainPolicy = yield* CaptureDrainPolicy;
    const sessions = yield* SessionsRepo;
    const hotWorkspaces = yield* HotWorkspacesRepo;
    const { capture } = yield* SessionPrincipals;
    const { ensureCaptureZero } = yield* CaptureLaunchSetup;
    const { spreadWorktree } = yield* WorktreeCreation;
    const { noteLaunchLog } = yield* SessionWords;
    const worktreesRepo = yield* WorktreesRepo;
    const { stoppedDuringLaunch } = yield* SessionGates;
    const { awaitWorktreeHolder, leaseHolderWorkspace } = yield* WorktreeLeases;
    const { enterJoin, leaveJoin } = yield* DrainRegistry;
    const { layoutSteps } = yield* ExecutorLayouts;
    const { headHoldsPeople } = yield* PersonDeliveries;
    const { dotfilesNotPerPerson } = yield* PersonDotfiles;
    const { refuseWorkspaceRepositories } = yield* LinkedProjects;
    const { drainHotWorkspace, adoptClaimedWorkspace } = yield* Standbys;
    const { settleSession } = yield* ProcessWatch;
    const { stopWorkspaceIfUnleased } = yield* SessionReconciles;

    const decideLayoutOf = (sessionId: SessionId, admitted: AdmittedLaunch) => {
      const { session, project, ownerUserId } = admitted;
      const { settleOnFailure } = launchSettles(settleSession, stoppedDuringLaunch, sessionId);
      const launchImage = Effect.suspend(() => Effect.succeed(project.workspaceImage));
      return (layoutLaunchId: string, standby: HarnessLayout | null) =>
        capture === null
          ? Effect.succeed(SHARED_AS_BEFORE)
          : layoutSteps
              .decide({
                worktreeId: session.worktreeId,
                sessionId,
                launchId: layoutLaunchId,
                ownerUserId,
                organizationId: project.organizationId,
                harness: platformShape(session.harness).harness,
                image: launchImage,
                headHasPeople: headHoldsPeople(sessionRootOf(session)),
                // A claimed standby's claim found this launch runs in the layout it booted
                // in, and that stands.
                ...(standby === null ? {} : { standby }),
                // Decision 1's fallback for dotfiles until the platform applies them per person.
                launcherHasDotfiles: launchImage.pipe(
                  Effect.flatMap((image) => dotfilesNotPerPerson(project, image, ownerUserId)),
                  Effect.map((found) => found.notApplied.length > 0),
                ),
              })
              .pipe(settleOnFailure);
    };
    const decideLayout = (
      sessionId: SessionId,
      admitted: AdmittedLaunch,
      layoutLaunchId: string,
      standby: HarnessLayout | null,
    ) => decideLayoutOf(sessionId, admitted)(layoutLaunchId, standby);

    const claim = Effect.fn("FreshExecutorClaims.claim")(function* (
      sessionId: SessionId,
      admitted: AdmittedLaunch,
    ) {
      const { plan, project, selectedOnly, manifest, reusedCreateKey, correlationId, ownerUserId } =
        admitted;
      let session = admitted.session;
      let joined: SpreadWorktree["joined"] = [];
      const { argv, nativeImport, protocolStart, resumeId: protocolResumeId } = admitted.plan;
      const { settleOnFailure } = launchSettles(settleSession, stoppedDuringLaunch, sessionId);
      const claimedEntry =
        manifest === null && nativeImport === null ? yield* hotWorkspaces.byId(sessionId) : null;
      // A standby claimed before this check existed, or before its repositories changed, is
      // checked as a cold launch is before it runs anything: refused, it goes, worktree kept.
      if (claimedEntry !== null && claimedEntry.status === "claimed") {
        yield* refuseWorkspaceRepositories(project, ownerUserId).pipe(
          onFailureOrDefect((cause) =>
            drainHotWorkspace(claimedEntry, { keepWorktree: true }).pipe(
              Effect.andThen(
                settleSession(sessionId, "failed", `launch failed: ${failureWords(cause)}`),
              ),
              Effect.ignore({
                log: "Warn",
                message: "session engine: drain hot workspace failed; skipped",
              }),
            ),
          ),
        );
      }
      const adoptedStandby =
        claimedEntry !== null && claimedEntry.status === "claimed"
          ? yield* adoptClaimedWorkspace(claimedEntry)
          : null;
      // A claimed standby's layout, decided before anything is asked of it: its claim's
      // decision stands against what was learnt of the image since (`decide`'s `standby`).
      const standbyLayout =
        adoptedStandby !== null && claimedEntry !== null
          ? yield* decideLayout(
              sessionId,
              admitted,
              standbyLaunchIdOf(claimedEntry.id),
              claimedEntry.harnessLayout,
            )
          : null;
      // A standby serves only a launch decided in the layout it booted in (`standbyLayoutFor`).
      // A person standby's owner map is complete only for a fresh worktree of its owner's: a
      // decision for any other reason (the worktree turned person, or its head gained `people/`,
      // between the claim and now) would restore someone's saved directory under a map that
      // does not name them (review of mend#596, N1). Either way nothing has run in it yet: it
      // goes, and the launch goes on cold.
      // A standby holds every login its owner connected (`platformShape("shell")`). An owner
      // who chose their selected agent's login only after the claim, before this launch, gets
      // the narrower create: the standby goes the same way (review of mend#684, round 1).
      // A standby runs on the server, never on a paired personal compute node (ADR 0030): if
      // compute placement resolved to a paired node after provision claimed a standby (e.g. from
      // the user's account/device default preference), drain the standby and release its claim so
      // the cold paired-node launch proceeds cleanly.
      const standbyOnWrongHost = admitted.resolvedPlacement.kind === "node";
      const standbyMismatch =
        standbyLayout !== null &&
        claimedEntry !== null &&
        (standbyOnWrongHost ||
          standbyLayout.layout !== claimedEntry.harnessLayout ||
          (standbyLayout.layout === "person" && standbyLayout.source !== "flag") ||
          selectedOnly);
      if (standbyMismatch && claimedEntry !== null) {
        yield* Effect.logInfo(
          standbyOnWrongHost
            ? "session engine: claimed standby runs on the server while this launch targets a paired node · cold launch"
            : selectedOnly
              ? "session engine: claimed standby holds more logins than its owner now gives · cold launch"
              : "session engine: claimed standby's layout does not serve this launch · cold launch",
        ).pipe(
          Effect.annotateLogs({
            sessionId,
            standby: claimedEntry.harnessLayout,
            decided: standbyLayout?.layout ?? null,
            source: standbyLayout?.source ?? null,
          }),
        );
        yield* drainHotWorkspace(claimedEntry, { keepWorktree: true }).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: drain hot workspace failed; skipped",
          }),
        );
      }
      const adopted = standbyMismatch ? null : adoptedStandby;
      // An unusable standby (dead, half-stamped) was never replanned: nothing of the session's
      // is on it, so its claim is released at once rather than waited out by the cold path.
      if (capture !== null && claimedEntry !== null && adopted === null) {
        const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
        if (
          lease !== null &&
          lease.executorId === sessionId &&
          lease.launchId === standbyLaunchIdOf(claimedEntry.id)
        ) {
          yield* capture.chains.release(sessionRootOf(session), lease.epoch);
          yield* Effect.logInfo(
            "session engine: capture mode · claimed standby unusable · its claim released · cold launch",
          ).pipe(Effect.annotateLogs({ sessionId, epoch: lease.epoch }));
        }
      }
      // Capture mode: one executor per worktree (ADR-0002 "The key is the worktree"). A join,
      // a sibling shell or a phone pickup runs as another process inside the lease holder's
      // executor; a launch that would need a second executor for a leased worktree is refused
      // with `worktree_leased`.
      if (capture !== null && adopted === null) {
        const waitStartedAt = clock.currentTimeMillisUnsafe();
        const waitDeadline = waitStartedAt + Duration.toMillis(drainPolicy.leaseWait);
        let holder = yield* awaitWorktreeHolder(session, reusedCreateKey, waitDeadline);
        // The join counts as in use first (`workspaceHolds`), then looks at its holder once more: a
        // drain that began before it was counted reads here, and the launch waits for it again,
        // then joins what holds the worktree or runs on a fresh executor.
        let joinedWorkspace: SealantWorkspaceId | null = null;
        while (holder.kind === "held" && joinedWorkspace === null) {
          const workspaceId = SealantWorkspaceId.make(holder.workspace.id);
          yield* enterJoin(workspaceId);
          const again = yield* leaseHolderWorkspace(session, reusedCreateKey).pipe(
            Effect.onError(() => leaveJoin(workspaceId)),
          );
          if (again.kind === "held" && again.workspace.id === holder.workspace.id) {
            joinedWorkspace = workspaceId;
            break;
          }
          yield* leaveJoin(workspaceId);
          yield* Effect.logInfo(
            `session engine: capture mode · the lease holder is ${again.kind} at the join · the launch waits`,
          ).pipe(Effect.annotateLogs({ sessionId, holderSessionId: holder.sessionId }));
          if (clock.currentTimeMillisUnsafe() >= waitDeadline) {
            holder = again;
            break;
          }
          holder = yield* awaitWorktreeHolder(session, reusedCreateKey, waitDeadline);
        }
        if (holder.kind === "held" && joinedWorkspace !== null) {
          const joinedId = joinedWorkspace;
          const holderSessionId = SessionId.make(holder.sessionId);
          // Whose home the join runs in (docs/adr/0010): unknown fails closed so another member
          // can never join an unverified personal paired-node executor (ADR 0030).
          const holderSession = yield* sessions
            .byId(holderSessionId)
            .pipe(Effect.orElseSucceed(() => null));
          if (holderSession === null) {
            yield* leaveJoin(joinedId);
            return yield* settleOnFailure(
              Effect.fail(
                new LaunchRefusedError({
                  reason: "compute-placement",
                  message:
                    "The live workspace holder could not be verified; start again once the current session finishes.",
                }),
              ),
            );
          }
          const holderOwner = holderSession.ownerUserId;
          // Strict single-owner v1: check both the actual launch sender and session owner against
          // the holder's personal paired node (ADR 0030).
          const senderUserId = admitted.launcherUserId ?? ownerUserId;
          const nodeJoinRefusal =
            personalNodeTurnRefusal(holderSession, senderUserId) ??
            personalNodeTurnRefusal(holderSession, ownerUserId) ??
            joinPlacementRefusal(
              session.requestedPlacement,
              admitted.resolvedPlacement,
              holderSession,
            );
          if (nodeJoinRefusal !== null) {
            yield* leaveJoin(joinedId);
            return yield* settleOnFailure(
              Effect.fail(
                new LaunchRefusedError({
                  reason: "compute-placement",
                  message: nodeJoinRefusal,
                }),
              ),
            );
          }
          const holderNode =
            holderSession.executorNodeId !== null
              ? {
                  nodeId: holderSession.executorNodeId,
                  nodeName: holderSession.executorNodeName,
                  runtime: holderSession.executorNodeRuntime,
                }
              : null;
          yield* Effect.logInfo("session engine: capture mode · joining the lease holder").pipe(
            Effect.annotateLogs({ sessionId, holderSessionId: holder.sessionId }),
          );
          // A resume through a join opens the conversation it names, as a cold one does.
          const joinedSession = yield* launchInRetainedWorkspace(
            sessionId,
            {
              ...plan,
              argv: savedConversationArgv(session.harness, manifest, protocolStart, argv),
              nativeImport: null,
              launchCorrelationId: correlationId,
              resumeId:
                manifest !== null && manifest.harness === session.harness
                  ? manifest.providerSessionId
                  : protocolResumeId,
            },
            {
              workspace: holder.workspace,
              executorOwnerUserId: holderOwner,
              executorNode: holderNode,
            },
          ).pipe(
            Effect.catchTag("SessionNotLiveError", (error) =>
              Effect.fail(
                new SessionBusyError({
                  reason: "worktree-leased",
                  message: `the lease holder's executor went away while joining: ${error.sessionId}`,
                  cause: error,
                }),
              ),
            ),
            Effect.ensuring(leaveJoin(joinedId)),
            // A failed join may have kept a Stop from ending the holder's executor (it counted
            // as in use): that Stop is asked again, and it drains only what nothing holds. A join
            // that died or was interrupted may have kept it as well.
            Effect.onError(() =>
              forkSealantBackground(stopWorkspaceIfUnleased(holderSessionId), scope),
            ),
          );
          return { kind: "joined", session: joinedSession } satisfies ClaimedLaunch;
        }
        if (holder.kind !== "free") {
          const message =
            holder.kind === "held"
              ? `worktree leased · session ${holder.sessionId}'s executor is saving before it ends · start again once it has`
              : holder.kind === "unreachable"
                ? `worktree leased · held by session ${holder.sessionId} under epoch ${holder.epoch} · the lease expires at ${holder.expiresAt} unless its heartbeat continues`
                : holder.kind === "ending"
                  ? `worktree leased · session ${holder.sessionId}'s executor is saving before it ends · start again once it has`
                  : `worktree leased · session ${holder.sessionId}'s lease lapsed under epoch ${holder.epoch} · its executor ${holder.state === "answering" ? "still answers" : "was not answered for"} · nothing stopped · it may hold work not yet saved`;
          const waitedMinutes = Math.round(
            (clock.currentTimeMillisUnsafe() - waitStartedAt) / 60_000,
          );
          const error = new SessionBusyError({
            reason: "worktree-leased",
            message: waitedMinutes >= 1 ? `${message} · waited ${waitedMinutes} min` : message,
          });
          yield* settleSession(sessionId, "failed", error.message).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: settle session failed; skipped",
            }),
          );
          return yield* error;
        }
      }
      // Capture mode: a worktree without a chain was made before captures — attach it now,
      // so capture 0 carries its directory's current files (a claimed standby did this at
      // claim, before its lease was taken).
      if (capture !== null && adopted === null) {
        // Nobody holds the worktree: the repositories the project gained since join it now, and
        // from here on its lease is its root's.
        const worktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
        joined = yield* spreadWorktree(project, worktree, ownerUserId).pipe(
          Effect.andThen(({ rootId, joined: added }) =>
            ensureCaptureZero(project.id, session.worktreeId).pipe(Effect.as({ rootId, added })),
          ),
          Effect.tap(({ rootId }) =>
            Effect.gen(function* () {
              if (rootId !== session.rootWorktreeId) session = yield* sessions.byId(sessionId);
            }),
          ),
          Effect.map(({ added }) => added),
          Effect.tap((added) =>
            Effect.forEach(
              added,
              ({ name, from }) => noteLaunchLog(sessionId, launchLogRepositoryJoined(name, from)),
              { discard: true },
            ),
          ),
          Effect.catchTag("SessionNotFoundError", Effect.die),
          Effect.mapError(
            (error) =>
              new LaunchStepFailedError({
                reason: "capture-zero-not-registered",
                message: `capture 0 could not be registered for worktree ${session.worktree}: ${error._tag === "GitError" ? error.stderr : error.message}`,
                cause: error,
              }),
          ),
          settleOnFailure,
        );
      }
      let launchClaim: { readonly epoch: number } | null = null;
      // The cold executor's launch identity, minted before its lease is claimed: the lease is
      // bound to it (cross-repo decision 11), and so are its token and its create.
      const coldLaunchKey =
        reusedCreateKey ??
        executorCreateKeyFor(sessionId, new Date(clock.currentTimeMillisUnsafe()));
      const launchLayout: LaunchLayout =
        adopted !== null && standbyLayout !== null
          ? standbyLayout
          : yield* decideLayout(sessionId, { ...admitted, session }, coldLaunchKey, null);
      // Capture mode: Mend claims the lease at launch (epoch + 1, the chain fenced in the
      // same statement) with a boot-sized TTL, bound to the launch; the executor learns the
      // epoch from its first plan and the first heartbeat brings the TTL back to the 30 s
      // cadence. The same create asked again (`reusedCreateKey`) is the same launch and keeps
      // that epoch — the executor it makes, whichever request commits, plans under it — for as
      // long as its ownership is unresolved: a claim that lapsed meanwhile is renewed under
      // its own epoch, never fenced by a new one (review 2026-09-28 (4) #14). Only a confirmed
      // cancellation or end (which releases the lease) lets a new epoch be taken.
      const reusedClaim =
        capture === null || reusedCreateKey === null
          ? null
          : yield* capture.chains.leaseOf(sessionRootOf(session));
      const reusedHeld =
        reusedClaim !== null &&
        reusedClaim.executorId === sessionId &&
        ((reusedClaim.launchId ?? null) === null || reusedClaim.launchId === reusedCreateKey);
      const renewedReserved =
        capture !== null &&
        adopted === null &&
        reusedClaim !== null &&
        reusedHeld &&
        !reusedClaim.live &&
        (yield* capture.chains.heartbeat(
          sessionRootOf(session),
          reusedClaim.epoch,
          LAUNCH_CLAIM_TTL_SECONDS,
          { executorId: sessionId, launchId: coldLaunchKey },
        ));
      if (
        capture !== null &&
        adopted === null &&
        reusedClaim !== null &&
        reusedHeld &&
        (reusedClaim.live || renewedReserved)
      ) {
        launchClaim = { epoch: reusedClaim.epoch };
      } else if (capture !== null && adopted === null) {
        launchClaim = yield* capture.chains
          .claim(sessionRootOf(session), sessionId, LAUNCH_CLAIM_TTL_SECONDS, coldLaunchKey)
          .pipe(
            Effect.mapError(
              () =>
                new SessionBusyError({
                  reason: "worktree-leased",
                  message: "worktree leased · another executor claimed it first",
                }),
            ),
            settleOnFailure,
          );
      }
      // A cold provision that failed before the platform accepted its create ran no executor:
      // the launch's own claim is released, or it would refuse the next launch of this very
      // worktree for its whole TTL. After the create, an executor may exist and keeps the lease.
      return {
        kind: "own",
        session,
        joined,
        claimedEntry,
        adopted,
        standbyLayout,
        coldLaunchKey,
        launchLayout,
        launchClaim,
      } satisfies ClaimedLaunch;
    });

    return FreshExecutorClaims.of({ decideLayout, claim });
  });

  static readonly layerNoDeps: Layer.Layer<
    FreshExecutorClaims,
    never,
    | RetainedLaunches
    | CaptureDrainPolicy
    | SessionsRepo
    | HotWorkspacesRepo
    | WorktreesRepo
    | WorktreeCreation
    | SessionWords
    | SessionPrincipals
    | CaptureLaunchSetup
    | SessionGates
    | WorktreeLeases
    | DrainRegistry
    | ExecutorLayouts
    | PersonDeliveries
    | PersonDotfiles
    | LinkedProjects
    | Standbys
    | ProcessWatch
    | SessionReconciles
  > = Layer.effect(this, this.make);
}
