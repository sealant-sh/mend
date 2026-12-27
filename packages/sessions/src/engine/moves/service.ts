import {
  ProjectRepositories,
  ProjectsRepo,
  ServicesRepo,
  SessionLifecycleRepo,
  SessionListsRepo,
  SessionNotFoundError,
  SessionsRepo,
  WorktreesRepo,
} from "@mend/db";
import { SealantWorkspaceId, type SessionId, type WorktreeId } from "@mend/domain";
import {
  type ComputeNodeRuntime,
  type ComputePlacementTarget,
  resumesOwnHarness,
  SERVER_COMPUTE_PLACEMENT,
  type Session,
  sessionRootOf,
} from "@mend/domain/workbench";
import { asSealantUser } from "@mend/sealant";
import { Cause, Clock, Context, Duration, Effect, Fiber, Layer, Result } from "effect";

import { LocalAttachTickets } from "../../local-attach-tickets.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { LaunchGating } from "../launches/gate.ts";
import { ProtocolLaunches } from "../launches/protocol-launch.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { ComputePlacement } from "../placement/service.ts";
import { SessionPrincipals } from "../principals.ts";
import { RetirementChecks } from "../recovery/retirement-checks.ts";
import { PreviewPreparations } from "../services-and-previews/preview-preparations.ts";
import { SessionMoveRefusedError, type SessionMoveRefusalReason } from "./errors.ts";

export type MoveSessionPlacement =
  | { readonly kind: "server" }
  | {
      readonly kind: "node";
      readonly nodeId: string;
      readonly nodeName: string | null;
      readonly runtime: ComputeNodeRuntime | null;
    };

export interface MoveSessionInput {
  readonly sessionId: SessionId;
  readonly actorUserId: string;
  readonly targetPlacement: ComputePlacementTarget;
  readonly force?: boolean;
}

export interface MoveSessionResult {
  readonly session: Session;
  readonly outcome: "moved" | "already-there" | "stopped-saved";
  readonly fromPlacement: MoveSessionPlacement;
  readonly toPlacement: MoveSessionPlacement;
  readonly savedCaptureN: number | null;
  readonly epoch: number | null;
  readonly message: string;
}

export interface SessionMovesShape {
  readonly move: (
    input: MoveSessionInput,
  ) => Effect.Effect<MoveSessionResult, SessionNotFoundError | SessionMoveRefusedError>;
  readonly isMoving: (worktreeId: WorktreeId) => Effect.Effect<boolean>;
}

const placementOfSession = (session: Session): MoveSessionPlacement =>
  session.executorNodeId === null
    ? { kind: "server" }
    : {
        kind: "node",
        nodeId: session.executorNodeId,
        nodeName: session.executorNodeName,
        runtime: session.executorNodeRuntime,
      };

const strictTargetOf = (target: ComputePlacementTarget): ComputePlacementTarget =>
  target.kind === "server"
    ? SERVER_COMPUTE_PLACEMENT
    : target.kind === "cloud"
      ? {
          kind: "cloud",
          ...(target.excludeNodeId === undefined ? {} : { excludeNodeId: target.excludeNodeId }),
          ...(target.runtime === undefined ? {} : { runtime: target.runtime }),
        }
      : target.kind === "local"
        ? {
            kind: "local",
            ...(target.preferredNodeId === undefined
              ? {}
              : { preferredNodeId: target.preferredNodeId }),
            ...(target.runtime === undefined ? {} : { runtime: target.runtime }),
            fallbackToServer: false,
          }
        : {
            kind: "node",
            nodeId: target.nodeId,
            ...(target.runtime === undefined ? {} : { runtime: target.runtime }),
            fallbackToServer: false,
          };

const placementLabel = (placement: MoveSessionPlacement): string =>
  placement.kind === "server" ? "the server" : (placement.nodeName ?? placement.nodeId);

const errorMessageOf = (error: unknown): string => {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    const msg = error.message;
    if (typeof msg === "string" && msg.trim().length > 0) return msg;
  }
  return String(error);
};

const isActiveSiblingStatus = (status: Session["status"]): boolean =>
  status === "running" || status === "starting" || status === "waiting" || status === "idle";

const refuse = (
  sessionId: SessionId,
  reason: SessionMoveRefusalReason,
  message: string,
): Effect.Effect<never, SessionMoveRefusedError> =>
  Effect.fail(new SessionMoveRefusedError({ sessionId, reason, message }));

const LEASE_RELEASE_WAIT_MS = 60_000;
const LEASE_RELEASE_POLL_MS = 250;

/**
 * Planned `PC <-> Server` session moves (ADR 0030 §5.B, SLNT-1588).
 *
 * Coordinates `SessionReconciles.drainThenTerminate`, `RetirementChecks`, `LocalAttachTickets`
 * revocation, `WorktreeLeases` release, `ComputePlacement` pre-flight validation, and
 * `ProtocolLaunches.resumeSession` without expanding `SessionEngine` (`A28`).
 */
export class SessionMoves extends Context.Service<SessionMoves, SessionMovesShape>()(
  "@mend/sessions/engine/moves/SessionMoves",
) {
  static readonly make: Effect.Effect<
    SessionMovesShape,
    never,
    | SessionPrincipals
    | SessionsRepo
    | SessionListsRepo
    | SessionLifecycleRepo
    | ProjectsRepo
    | WorktreesRepo
    | ServicesRepo
    | ComputePlacement
    | LocalAttachTickets
    | DrainRegistry
    | LaunchRegistry
    | SessionReconciles
    | RetirementChecks
    | LaunchGating
    | ProtocolLaunches
    | PreviewPreparations
  > = Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const { capture, detach } = yield* SessionPrincipals;
    const sessions = yield* SessionsRepo;
    const sessionLists = yield* SessionListsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const projects = yield* ProjectsRepo;
    const worktreesRepo = yield* WorktreesRepo;
    const services = yield* ServicesRepo;
    const computePlacement = yield* ComputePlacement;
    const localAttachTickets = yield* LocalAttachTickets;
    const { drains } = yield* DrainRegistry;
    const { replacing, stoppedDuringReplacement } = yield* LaunchRegistry;
    const { drainThenTerminate } = yield* SessionReconciles;
    const { retirementStopsFor } = yield* RetirementChecks;
    const { oneLaunch } = yield* LaunchGating;
    const { resumeSession } = yield* ProtocolLaunches;
    const { restartReplacedServices } = yield* PreviewPreparations;

    const movingWorktrees = new Set<WorktreeId>();

    const isMoving = (worktreeId: WorktreeId): Effect.Effect<boolean> =>
      Effect.sync(() => movingWorktrees.has(worktreeId));

    const move = Effect.fn("SessionMoves.move")(function* (
      input: MoveSessionInput,
    ): Effect.fn.Return<MoveSessionResult, SessionNotFoundError | SessionMoveRefusedError> {
      if (capture === null) {
        return yield* refuse(
          input.sessionId,
          "capture-disabled",
          "Moving a session between placements requires capture mode, which is not enabled on this server.",
        );
      }

      const session = yield* sessions.byId(input.sessionId);
      const changeOwner = yield* worktreesRepo.changeOwnerOf(session.worktreeId);
      const isSessionOwner =
        session.ownerUserId !== null && input.actorUserId === session.ownerUserId;
      const isChangeOwner = changeOwner !== null && input.actorUserId === changeOwner;
      if (!isSessionOwner && !isChangeOwner) {
        return yield* refuse(
          session.id,
          "not-owner",
          "Only the session owner or worktree owner can move this session.",
        );
      }
      if (input.targetPlacement.kind === "node" && !isSessionOwner) {
        return yield* refuse(
          session.id,
          "not-owner",
          "Only the session owner can move a session onto a personal paired computer.",
        );
      }

      if (session.status !== "running" || session.sealantWorkspaceId === null) {
        return yield* refuse(
          session.id,
          "not-running",
          "Only a running session can be moved. Start or resume it on the target placement instead.",
        );
      }

      const workspaceId = SealantWorkspaceId.make(session.sealantWorkspaceId);
      const worktreeSessions = yield* sessionLists.listForWorktree(session.worktreeId);
      const sharingWorkspace = worktreeSessions.filter(
        (member) => member.sealantWorkspaceId === session.sealantWorkspaceId,
      );
      const currentLease = yield* capture.chains.leaseOf(sessionRootOf(session));
      const holder =
        (currentLease?.executorId !== undefined && currentLease.executorId !== null
          ? sharingWorkspace.find((member) => member.id === currentLease.executorId)
          : undefined) ??
        sharingWorkspace.find((member) => member.id === session.id) ??
        session;

      if (input.targetPlacement.kind === "node") {
        const otherOwner = sharingWorkspace.find(
          (member) => member.ownerUserId !== null && member.ownerUserId !== holder.ownerUserId,
        );
        if (otherOwner !== undefined) {
          return yield* refuse(
            session.id,
            "shared-worktree-personal-node",
            "This workspace has sessions owned by another member and cannot move to a personal paired computer.",
          );
        }
      }

      // Protect sibling sessions sharing the same workspace before any mutation or drain.
      const activeSibling = sharingWorkspace.find(
        (member) => member.id !== session.id && isActiveSiblingStatus(member.status),
      );
      if (activeSibling !== undefined || holder.id !== session.id) {
        return yield* refuse(
          session.id,
          "sibling-sessions-active",
          "Another session is sharing this workspace. Stop other sessions in this worktree before moving.",
        );
      }

      const fromPlacement = placementOfSession(holder);
      const strictTarget = strictTargetOf(input.targetPlacement);
      const alreadyAtTarget =
        (strictTarget.kind === "server" && holder.executorNodeId === null) ||
        (strictTarget.kind === "node" &&
          holder.executorNodeId === strictTarget.nodeId &&
          (strictTarget.runtime === undefined ||
            strictTarget.runtime === holder.executorNodeRuntime));

      if (alreadyAtTarget) {
        yield* sessions.setRequestedPlacement(holder.id, strictTarget);
        const updated = yield* sessions.byId(holder.id);
        const lease = yield* capture.chains.leaseOf(sessionRootOf(holder));
        const head = yield* capture.chains.headOf(sessionRootOf(holder));
        return {
          session: updated,
          outcome: "already-there",
          fromPlacement,
          toPlacement: fromPlacement,
          savedCaptureN: head?.head?.n ?? null,
          epoch: lease?.epoch ?? null,
          message: `Session is already running on ${placementLabel(fromPlacement)}.`,
        };
      }

      // Pre-flight target validation BEFORE touching or draining the live source workspace.
      const project = yield* projects
        .byId(holder.projectId)
        .pipe(
          Effect.catchTag("ProjectNotFoundError", () =>
            refuse(session.id, "target-unavailable", "The session's project could not be found."),
          ),
        );
      const resolvedTarget = yield* computePlacement
        .resolveForLaunch({
          session: { ...holder, requestedPlacement: strictTarget },
          organizationId: project.organizationId,
          launcherUserId: holder.ownerUserId ?? input.actorUserId,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new SessionMoveRefusedError({
                sessionId: session.id,
                reason: "target-unavailable",
                message: error.message,
              }),
          ),
        );

      const plannedToPlacement: MoveSessionPlacement =
        resolvedTarget.kind === "server"
          ? { kind: "server" }
          : {
              kind: "node",
              nodeId: resolvedTarget.node.nodeId,
              nodeName: resolvedTarget.node.name,
              runtime: resolvedTarget.node.runtime,
            };

      if (
        movingWorktrees.has(holder.worktreeId) ||
        replacing.has(holder.id) ||
        drains.has(workspaceId)
      ) {
        return yield* refuse(
          session.id,
          "already-moving",
          "A move or workspace drain is already under way for this worktree.",
        );
      }

      movingWorktrees.add(holder.worktreeId);
      replacing.add(holder.id);

      // Run synchronous pre-flight checks (active turns/terminal agents and sibling processes)
      // before admitting the background move so refusals return immediately on the request.
      const preflight = yield* Effect.gen(function* () {
        const checked = yield* retirementStopsFor(holder, workspaceId, true);
        if (checked.live.some((row) => row.sessionId !== holder.id)) {
          return yield* refuse(
            session.id,
            "sibling-sessions-active",
            "Another session has a live process in this workspace. Stop other sessions in this worktree before moving.",
          );
        }
        const activeAgentWork = checked.stops.some(
          (stop) => stop.kind === "turn" || stop.kind === "terminal",
        );
        if (activeAgentWork && input.force !== true) {
          return yield* refuse(
            session.id,
            "turn-in-progress",
            "An agent turn is still running. Wait for it to finish, or interrupt it and move now.",
          );
        }

        // Collect mend.toml recipe Services owned by holder so we restart them on the target.
        const restartServices: Array<string> = [];
        for (const row of checked.live) {
          if (row.kind !== "service" || row.serviceId === null || row.sessionId !== holder.id) {
            continue;
          }
          const service = yield* services.byId(row.serviceId);
          if (
            service !== null &&
            (service.declarationSource === "recipe-file" ||
              service.declarationSource === "recipe-project")
          ) {
            restartServices.push(service.name);
          }
        }
        return { restartServices };
      }).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            movingWorktrees.delete(holder.worktreeId);
            replacing.delete(holder.id);
            stoppedDuringReplacement.delete(holder.id);
          }),
        ),
      );

      const { restartServices } = preflight;
      const previousRequestedPlacement = holder.requestedPlacement;

      // Once admitted, run drain + lease-wait + target-resume in the engine's own background scope
      // so HTTP client disconnect / Ctrl-C only stops waiting and never aborts a move mid-flight.
      const runMove = Effect.gen(function* () {
        const revokeLocalTickets = () => {
          if (fromPlacement.kind !== "node" || holder.ownerUserId === null) {
            return Effect.void;
          }
          return localAttachTickets
            .revokeForSession(holder.ownerUserId, fromPlacement.nodeId, holder.id, "session-moved")
            .pipe(
              Effect.ignore({
                log: "Debug",
                message: "session moves: revoking outgoing local attach tickets failed; skipped",
              }),
            );
        };

        // Cut any active loopback fast-path sockets on the outgoing paired node right away.
        yield* revokeLocalTickets();

        yield* Effect.logInfo("session moves: draining source workspace for planned move").pipe(
          Effect.annotateLogs({
            sessionId: holder.id,
            worktreeId: holder.worktreeId,
            workspaceId,
            from: placementLabel(fromPlacement),
            to: placementLabel(plannedToPlacement),
            force: input.force === true,
          }),
        );

        const drainOutcome = yield* drainThenTerminate(
          holder.id,
          workspaceId,
          "replacement",
          true,
        ).pipe(asSealantUser(holder.ownerUserId));

        if (drainOutcome !== "terminated" && drainOutcome !== "stop-requested") {
          const message =
            drainOutcome === "gone"
              ? "The outgoing workspace ended before Mend could confirm a final capture. Check the session status before resuming."
              : `Could not save a final capture before moving (${drainOutcome}). The session is still running where it was.`;
          return yield* refuse(session.id, "drain-failed", message);
        }

        yield* revokeLocalTickets();

        // Require confirmed lease release before relaunching so the target claims epoch E + 1 cleanly.
        let leaseReleased = false;
        const releaseDeadline = clock.currentTimeMillisUnsafe() + LEASE_RELEASE_WAIT_MS;
        while (clock.currentTimeMillisUnsafe() < releaseDeadline) {
          const lease = yield* capture.chains.leaseOf(sessionRootOf(holder));
          if (lease === null || !lease.live) {
            leaseReleased = true;
            break;
          }
          yield* Effect.sleep(Duration.millis(LEASE_RELEASE_POLL_MS));
        }

        if (!leaseReleased) {
          return yield* refuse(
            session.id,
            "drain-failed",
            "The outgoing workspace has not released its worktree lease yet. Wait for it to finish stopping before resuming.",
          );
        }

        const headAfterDrain = yield* capture.chains.headOf(sessionRootOf(holder));
        const savedCaptureN = headAfterDrain?.head?.n ?? null;
        const headEpochAfterDrain = headAfterDrain?.head?.epoch ?? null;

        // If the user pressed Stop while the outgoing workspace was draining, honor it instead of
        // relaunching on the target placement.
        if (stoppedDuringReplacement.has(holder.id)) {
          const savedWords =
            savedCaptureN === null
              ? "Stopped · capture saved"
              : `Stopped · saved at capture ${savedCaptureN}`;
          yield* sessionLifecycle.settle(holder.id, "stopped", savedWords);
          yield* sessionLifecycle.restate(holder.id, "stopped", savedWords);
          const settled = yield* sessions.byId(holder.id);
          return {
            session: settled,
            outcome: "stopped-saved" as const,
            fromPlacement,
            toPlacement: plannedToPlacement,
            savedCaptureN,
            epoch: headEpochAfterDrain,
            message:
              savedCaptureN === null
                ? "Session stopped while moving. Latest capture saved."
                : `Session stopped while moving at capture ${savedCaptureN}.`,
          };
        }

        // Persist the explicit target placement on the moved session before relaunch.
        yield* sessions.setRequestedPlacement(holder.id, strictTarget);

        // Resume on target placement (claims epoch E + 1, materializes capture K, restores
        // harness home, and preserves the exact Claude/Codex conversation and T3 thread).
        const resumeHarness = resumesOwnHarness(holder.harness) ? null : "shell";
        const relaunchResult = yield* oneLaunch(holder.id)(
          resumeSession(holder.id, resumeHarness, true, null, holder.ownerUserId),
        ).pipe(asSealantUser(holder.ownerUserId), Effect.result);

        if (Result.isFailure(relaunchResult)) {
          const failureReason = errorMessageOf(relaunchResult.failure);
          const savedWords =
            savedCaptureN === null
              ? "Stopped · capture saved"
              : `Stopped · saved at capture ${savedCaptureN}`;
          yield* Effect.logWarning(
            "session moves: target launch failed after final capture sealed · landed stopped-saved",
          ).pipe(
            Effect.annotateLogs({
              sessionId: holder.id,
              worktreeId: holder.worktreeId,
              savedCaptureN,
              target: placementLabel(plannedToPlacement),
              error: failureReason,
            }),
          );
          // Restore previous requestedPlacement so the owner isn't stranded on an unreachable strict
          // target and can immediately resume on the previous placement (e.g. server).
          yield* sessions.setRequestedPlacement(holder.id, previousRequestedPlacement);
          yield* sessionLifecycle.settle(holder.id, "stopped", savedWords);
          yield* sessionLifecycle.restate(holder.id, "stopped", savedWords);
          const settled = yield* sessions.byId(holder.id);
          return {
            session: settled,
            outcome: "stopped-saved" as const,
            fromPlacement,
            toPlacement: plannedToPlacement,
            savedCaptureN,
            epoch: headEpochAfterDrain,
            message:
              savedCaptureN === null
                ? `Session stopped with its latest capture saved. Could not start on ${placementLabel(plannedToPlacement)}.`
                : `Session stopped at capture ${savedCaptureN}. Could not start on ${placementLabel(plannedToPlacement)}.`,
          };
        }

        if (restartServices.length > 0) {
          yield* restartReplacedServices(holder, restartServices).pipe(
            asSealantUser(holder.ownerUserId),
            Effect.ignore({
              log: "Warn",
              message: "session moves: restarting recipe services on target failed",
            }),
          );
        }

        const movedSession = yield* sessions.byId(holder.id);
        const newLease = yield* capture.chains.leaseOf(sessionRootOf(holder));
        const finalToPlacement = placementOfSession(movedSession);
        const resolvedFinalTo =
          finalToPlacement.kind === plannedToPlacement.kind ? finalToPlacement : plannedToPlacement;

        return {
          session: movedSession,
          outcome: "moved" as const,
          fromPlacement,
          toPlacement: resolvedFinalTo,
          savedCaptureN,
          epoch: newLease?.epoch ?? headEpochAfterDrain,
          message:
            savedCaptureN === null
              ? `Moved session to ${placementLabel(resolvedFinalTo)}.`
              : `Moved session to ${placementLabel(resolvedFinalTo)} at capture ${savedCaptureN}.`,
        };
      }).pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning("session moves: background move exited with error").pipe(
            Effect.annotateLogs({
              sessionId: holder.id,
              worktreeId: holder.worktreeId,
              cause: Cause.pretty(cause),
            }),
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            movingWorktrees.delete(holder.worktreeId);
            replacing.delete(holder.id);
            stoppedDuringReplacement.delete(holder.id);
          }),
        ),
      );

      const moveFiber = yield* detach(runMove);
      return yield* Fiber.join(moveFiber);
    });

    return SessionMoves.of({ move, isMoving });
  });

  static readonly layerNoDeps: Layer.Layer<
    SessionMoves,
    never,
    | SessionPrincipals
    | SessionsRepo
    | SessionListsRepo
    | SessionLifecycleRepo
    | ProjectsRepo
    | WorktreesRepo
    | ServicesRepo
    | ComputePlacement
    | LocalAttachTickets
    | DrainRegistry
    | LaunchRegistry
    | SessionReconciles
    | RetirementChecks
    | LaunchGating
    | ProtocolLaunches
    | PreviewPreparations
  > = Layer.effect(this, this.make);

  static readonly layer: Layer.Layer<
    SessionMoves,
    never,
    | import("../session-scope-registry.ts").SessionScopeRegistry
    | import("@mend/db").ProjectsRepo
    | import("@mend/db").WorktreesRepo
    | import("@mend/sealant").SealantPlatformServices
    | import("@mend/db").SessionRunsRepo
    | import("@mend/db").SessionProcessesRepo
    | import("@mend/db").SessionProcessObservationsRepo
    | import("@mend/db").PreviewsRepo
    | import("@mend/db").PreviewControlsRepo
    | import("@mend/db").HarnessLayoutsRepo
    | import("@mend/db").LinuxIdentitiesRepo
    | import("@mend/db").SharedConversationsRepo
    | import("@mend/db").ExecutorRetirementsRepo
    | import("@mend/db").AgentMemoryHomesRepo
    | import("@mend/db").AgentMemoryRepo
    | import("@mend/db").SessionHistoryRepo
    | import("@mend/db").SessionRollbacksRepo
    | import("@mend/db").CaptureRetentionRepo
    | import("@mend/db").SessionLaunchRecordsRepo
    | import("@mend/db").SessionLifecycleRepo
    | import("@mend/db").SessionListsRepo
    | import("@mend/db").SessionsRepo
    | import("@mend/db").SessionExecutorsRepo
    | import("@mend/db").SessionCaptureDrainsRepo
    | import("@mend/db").SessionCaptureObservationsRepo
    | import("@mend/db").SessionExecutorEvidenceRepo
    | import("@mend/db").ConversationAdmissionsRepo
    | import("@mend/db").ConversationDispatchRepo
    | import("@mend/db").ConversationItemsRepo
    | import("@mend/db").ConversationProtocolStateRepo
    | import("@mend/db").ConversationRequestsRepo
    | import("@mend/db").ConversationSteersRepo
    | import("@mend/db").ConversationTerminalTurnsRepo
    | import("@mend/db").ConversationTurnsRepo
    | import("@mend/db").SessionRecoveryReadsRepo
    | import("@mend/db").SessionControlEventsRepo
    | import("../../resources/runtime.ts").ResourceRuntime
    | import("../../resources/status-reads.ts").ResourceStatusReads
    | import("../../capture-runtime.ts").CaptureDrainPolicy
    | import("../../capture-runtime.ts").CaptureRuntime
    | import("../../session-repository.ts").SessionRepository
    | import("@mend/db").HotWorkspacesRepo
    | import("@mend/db").ServiceForwardsRepo
    | import("@mend/db").SetupRunsRepo
    | import("@mend/db").RemovalFencesRepo
    | import("@mend/db").CheckpointsRepo
    | import("@mend/db").WorktreeChangesRepo
    | import("../../worktree-reads.ts").WorktreeReads
    | import("@mend/store").SourcePolicy
    | import("@mend/db").InstanceRolesRepo
    | import("@mend/store").MendKeys
    | import("@mend/store").AgentBridge
    | import("@mend/db").ServicesRepo
    | import("@mend/db").ServiceObservationsRepo
    | import("@mend/db").OrganizationsRepo
    | import("@mend/db").OrganizationMembersRepo
    | import("@mend/db").OrganizationSettingsRepo
    | import("@mend/db").SessionChannelTokensRepo
    | import("@mend/db").UserAgentLoginsRepo
    | import("@mend/db").UserGitAuthorRepo
    | import("@mend/sealant").PersonLayoutPlatform
    | import("../../harness-layout-steps.ts").HarnessLayoutConfig
    | import("@mend/db").BoatKeysRepo
    | import("@mend/db").UserDotfilesRepo
    | import("@mend/store").DotfilesStore
    | import("../../dotfiles.ts").DotfilesCloner
    | import("@mend/db").SkillsRepo
    | import("@mend/db").PiProfilesRepo
    | import("@mend/db").SecretFilesRepo
    | import("@mend/db").McpServersRepo
    | import("@mend/db").DopplerRepo
    | import("@mend/db").ScreensRepo
    | import("@mend/db").ImportedConversationsRepo
    | import("@mend/db").ReferencesRepo
    | import("@mend/db").ProjectMountsRepo
    | import("@mend/db").ProjectLinksRepo
    | import("@mend/db").SessionRepositoriesRepo
    | import("@mend/db").FoldersRepo
    | import("../../access-policy.ts").AccessPolicyStore
    | import("../../access-policy.ts").AccessPolicies
    | import("@mend/db").ProjectEnvironmentRepo
    | import("@mend/db").ProjectSecretsRepo
    | import("@mend/db").ProjectClusterBindingsRepo
    | import("@mend/store").SecretCipher
    | import("@mend/db").ProjectServiceRecipesRepo
    | import("@mend/db").SessionPagesRepo
    | import("../../service-host.ts").ServiceHost
    | import("../../session-socket.ts").SessionSocketHost
    | import("@mend/db").EventPublisher
    | import("../../workspace-caller.ts").WorkspaceCaller
    | import("../../host-user-namespaces.ts").WorkspaceHostUserNamespaces
    | import("../../protocol-host.ts").ProtocolHost
    | import("../../protocol-host/turns.ts").ProtocolTurns
    | import("../../workspace-git-hooks.ts").WorkspaceGitHooks
    | import("@mend/db").SessionGitOpsRepo
    | import("../../service-launch.ts").PreviewUrls
    | import("../../forward.ts").ForwardAdapter
    | import("@mend/store").DeploymentConfig
    | import("@mend/network").NetworkConfig
    | import("@mend/db").MessageSettingsRepo
    | import("@mend/db").AuditEventsRepo
    | ComputePlacement
    | LocalAttachTickets
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          DrainRegistry.layer,
          LaunchRegistry.layer,
          SessionReconciles.layer,
          RetirementChecks.layer,
          LaunchGating.layer,
          ProtocolLaunches.layer,
          PreviewPreparations.layer,
        ),
      ),
    ),
  );
}
