import type { SessionTakeoverRefusalReason } from "@mend/api-contracts";
import {
  FencedNodePreservationsRepo,
  ProjectsRepo,
  ServicesRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorsRepo,
  SessionLifecycleRepo,
  SessionListsRepo,
  SessionNotFoundError,
  SessionProcessesRepo,
  SessionsRepo,
} from "@mend/db";
import { SealantWorkspaceId, type SessionId, type WorktreeId } from "@mend/domain";
import {
  resumesOwnHarness,
  SERVER_COMPUTE_PLACEMENT,
  takeoverConfirmationWords,
  type Session,
  sessionRootOf,
} from "@mend/domain/workbench";
import { asSealantUser, SealantNodes } from "@mend/sealant";
import { Cause, Clock, Context, Effect, Fiber, Layer, Result } from "effect";

import { LocalAttachTickets } from "../../local-attach-tickets.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { LaunchGating } from "../launches/gate.ts";
import { ProtocolLaunches } from "../launches/protocol-launch.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionMoves } from "../moves/service.ts";
import { SessionPrincipals } from "../principals.ts";
import { PreviewPreparations } from "../services-and-previews/preview-preparations.ts";
import { SessionTakeoverRefusedError } from "./errors.ts";

export interface TakeoverSessionInput {
  readonly sessionId: SessionId;
  readonly actorUserId: string;
  readonly confirmUnsavedLoss: boolean;
}

export interface TakeoverSessionResult {
  readonly session: Session;
  readonly outcome: "taken-over" | "stopped-saved";
  readonly fencedNodeId: string;
  readonly fencedNodeName: string | null;
  readonly fencedEpoch: number;
  readonly newEpoch: number | null;
  readonly baseCaptureN: number | null;
  readonly preservationRecordId: string;
  readonly message: string;
}

export interface SessionTakeoverShape {
  readonly takeover: (
    input: TakeoverSessionInput,
  ) => Effect.Effect<TakeoverSessionResult, SessionNotFoundError | SessionTakeoverRefusedError>;
  readonly isTakingOver: (worktreeId: WorktreeId) => Effect.Effect<boolean>;
}

const isActiveStatus = (status: Session["status"]): boolean =>
  status === "running" ||
  status === "starting" ||
  status === "waiting" ||
  status === "idle" ||
  status === "stopping";

const errorMessageOf = (error: unknown): string => {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    const msg = error.message;
    if (typeof msg === "string" && msg.trim().length > 0) return msg;
  }
  return String(error);
};

const refuse = (
  sessionId: SessionId,
  reason: SessionTakeoverRefusalReason,
  message: string,
  extra?: {
    readonly lastSavedCaptureN?: number | null;
    readonly lastSavedAt?: Date | null;
  },
): Effect.Effect<never, SessionTakeoverRefusedError> =>
  Effect.fail(
    new SessionTakeoverRefusedError({
      sessionId,
      reason,
      message,
      ...(extra?.lastSavedCaptureN === undefined
        ? {}
        : { lastSavedCaptureN: extra.lastSavedCaptureN }),
      ...(extra?.lastSavedAt === undefined ? {} : { lastSavedAt: extra.lastSavedAt }),
    }),
  );

type SessionTakeoverDeps =
  | SessionPrincipals
  | SessionsRepo
  | SessionListsRepo
  | SessionLifecycleRepo
  | SessionExecutorsRepo
  | SessionCaptureDrainsRepo
  | SessionProcessesRepo
  | ProjectsRepo
  | ServicesRepo
  | FencedNodePreservationsRepo
  | SealantNodes
  | LocalAttachTickets
  | LaunchRegistry
  | ProcessWatch
  | SessionSocketHost
  | LaunchGating
  | ProtocolLaunches
  | PreviewPreparations
  | SessionMoves;

type SessionTakeoverLayerDeps =
  | Exclude<
      SessionTakeoverDeps,
      | SessionPrincipals
      | LaunchRegistry
      | ProcessWatch
      | LaunchGating
      | ProtocolLaunches
      | PreviewPreparations
      | SessionMoves
    >
  | Layer.Services<typeof SessionPrincipals.layer>
  | Layer.Services<typeof LaunchRegistry.layer>
  | Layer.Services<typeof ProcessWatch.layer>
  | Layer.Services<typeof LaunchGating.layer>
  | Layer.Services<typeof ProtocolLaunches.layer>
  | Layer.Services<typeof PreviewPreparations.layer>
  | Layer.Services<typeof SessionMoves.layer>;

/**
 * Unplanned offline PC takeover (ADR 0030 §5.C, SLNT-1589).
 *
 * When a paired computer sleeps or drops offline, skips the 10-minute planned drain wait,
 * requires explicit owner confirmation naming the unsaved capture window, atomically fences
 * the worktree lease (`epoch = E + 1`) in one Postgres CAS statement, records a durable
 * `pending_fence` row for wake-up delivery, and resumes the session on server compute from
 * capture `N` without revoking the stale PC's capture channel token (so waking `sealantd`
 * receives `409` and pauses with `SIGSTOP`).
 */
export class SessionTakeover extends Context.Service<SessionTakeover, SessionTakeoverShape>()(
  "@mend/sessions/engine/takeover/SessionTakeover",
) {
  static readonly make: Effect.Effect<SessionTakeoverShape, never, SessionTakeoverDeps> =
    Effect.gen(function* () {
      const { capture, detach } = yield* SessionPrincipals;
      const sessions = yield* SessionsRepo;
      const sessionLists = yield* SessionListsRepo;
      const sessionLifecycle = yield* SessionLifecycleRepo;
      const sessionExecutors = yield* SessionExecutorsRepo;
      const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
      const sessionProcesses = yield* SessionProcessesRepo;
      const projects = yield* ProjectsRepo;
      const services = yield* ServicesRepo;
      const fencedPreservations = yield* FencedNodePreservationsRepo;
      const sealantNodes = yield* SealantNodes;
      const localAttachTickets = yield* LocalAttachTickets;
      const { replacing } = yield* LaunchRegistry;
      const processWatch = yield* ProcessWatch;
      const socketHost = yield* SessionSocketHost;
      const { oneLaunch } = yield* LaunchGating;
      const { resumeSession } = yield* ProtocolLaunches;
      const { restartReplacedServices } = yield* PreviewPreparations;
      const sessionMoves = yield* SessionMoves;
      const clock = yield* Clock.Clock;

      const takingOverWorktrees = new Set<WorktreeId>();

      const isTakingOver = (worktreeId: WorktreeId) =>
        Effect.sync(() => takingOverWorktrees.has(worktreeId));

      const takeover = Effect.fn("SessionTakeover.takeover")(function* (
        input: TakeoverSessionInput,
      ) {
        if (capture === null) {
          return yield* refuse(
            input.sessionId,
            "capture-disabled",
            "Offline takeover requires capture mode to be enabled on this server.",
          );
        }

        const session = yield* sessions.byId(input.sessionId);
        if (session.ownerUserId === null || session.ownerUserId !== input.actorUserId) {
          return yield* refuse(
            session.id,
            "not-owner",
            "Only the session owner can take over a session running on their paired computer.",
          );
        }

        if (session.executorNodeId === null) {
          return yield* refuse(
            session.id,
            "not-on-node",
            "This session is already on the server and does not need an offline takeover.",
          );
        }

        if (!isActiveStatus(session.status) || session.sealantWorkspaceId === null) {
          return yield* refuse(
            session.id,
            "not-running",
            "Only a running paired-computer session can be taken over. Resume this session instead.",
          );
        }

        if (
          takingOverWorktrees.has(session.worktreeId) ||
          (yield* sessionMoves.isMoving(session.worktreeId))
        ) {
          return yield* refuse(
            session.id,
            "already-moving",
            "A move or takeover is already in progress for this workspace.",
          );
        }

        if (replacing.has(session.id)) {
          return yield* refuse(
            session.id,
            "already-moving",
            "A workspace replacement is already under way for this session.",
          );
        }

        const nodeId = session.executorNodeId;
        const nodeName = session.executorNodeName;
        const nodeLabel = nodeName ?? nodeId;

        // Verify the paired node is confirmed offline (or removed) before abandoning its workspace.
        const nodeResult = yield* sealantNodes.get(session.ownerUserId, nodeId).pipe(Effect.result);
        if (Result.isFailure(nodeResult)) {
          if (nodeResult.failure.status !== 404) {
            return yield* refuse(
              session.id,
              "node-status-unavailable",
              `Could not check whether ${nodeLabel} is offline. Try again in a moment.`,
            );
          }
        } else if (nodeResult.success.status === "online" || nodeResult.success.connected) {
          return yield* refuse(
            session.id,
            "node-online",
            `${nodeLabel} is online. Use Move to server instead so your latest edits are saved first.`,
          );
        }

        // Protect sibling active sessions sharing the worktree (matching SessionMoves Fix 5).
        const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
        const siblingSessions = yield* sessionLists.listForWorktree(session.worktreeId);
        const activeSiblings = siblingSessions.filter(
          (candidate) => candidate.id !== session.id && isActiveStatus(candidate.status),
        );
        if (activeSiblings.length > 0) {
          return yield* refuse(
            session.id,
            "sibling-sessions-active",
            "Another active session is sharing this workspace. Stop it before taking over on the server.",
          );
        }
        const holder =
          lease?.executorId !== undefined && lease.executorId !== null
            ? (siblingSessions.find((candidate) => candidate.id === lease.executorId) ?? session)
            : session;

        const head = yield* capture.chains.headOf(sessionRootOf(holder));
        const lastSavedCaptureN = head?.head?.n ?? null;
        const lastSavedAt = head?.head?.createdAt ?? holder.captureRegisteredAt ?? null;
        const nowMs = clock.currentTimeMillisUnsafe();

        if (!input.confirmUnsavedLoss) {
          return yield* refuse(
            session.id,
            "confirmation-required",
            takeoverConfirmationWords(nodeLabel, lastSavedCaptureN, lastSavedAt, nowMs),
            { lastSavedCaptureN, lastSavedAt },
          );
        }

        const fencedWorkspaceId = SealantWorkspaceId.make(
          holder.sealantWorkspaceId ?? session.sealantWorkspaceId,
        );
        const fencedRunId = holder.sealantRunId ?? session.sealantRunId;
        const expectedEpoch = lease?.epoch ?? head?.headEpoch ?? 0;
        const project = yield* projects
          .byId(holder.projectId)
          .pipe(
            Effect.catchTag("ProjectNotFoundError", () =>
              refuse(session.id, "not-running", "The session's project could not be found."),
            ),
          );
        const ownerUserId = holder.ownerUserId ?? session.ownerUserId;

        takingOverWorktrees.add(holder.worktreeId);
        replacing.add(holder.id);

        const runTakeover = Effect.gen(function* () {
          const liveWorkspaceProcs =
            yield* sessionProcesses.listLiveForWorkspace(fencedWorkspaceId);
          const restartRecipeNames: Array<string> = [];
          for (const row of liveWorkspaceProcs) {
            if (row.kind !== "service" || row.serviceId === null || row.sessionId !== holder.id) {
              continue;
            }
            const service = yield* services.byId(row.serviceId);
            if (
              service !== null &&
              (service.declarationSource === "recipe-file" ||
                service.declarationSource === "recipe-project")
            ) {
              restartRecipeNames.push(service.name);
            }
          }

          // 1. Atomic single-CAS Postgres fence: epoch = E + 1, head_epoch = E + 1, clear holder.
          const fenced = yield* capture.chains.fence(sessionRootOf(holder), expectedEpoch).pipe(
            Effect.mapError(
              () =>
                new SessionTakeoverRefusedError({
                  sessionId: session.id,
                  reason: "lease-conflict",
                  message:
                    "The worktree lease changed while taking over. Refresh the session and try again.",
                }),
            ),
          );

          // 2. Capture outgoing launch id before clearing the executor so wake-up / revocation
          //    revokes the exact launch credential (with legacy sessionId fallback), then persist
          //    the durable pending-fence record.
          const outgoingLaunch = yield* sessionExecutors.executorLaunchOf(holder.id);
          const fencedLaunchId =
            outgoingLaunch !== null && outgoingLaunch.workspaceId === fencedWorkspaceId
              ? outgoingLaunch.launchId
              : holder.id;

          const record = yield* fencedPreservations.createPending({
            organizationId: project.organizationId,
            sessionId: holder.id,
            worktreeId: holder.worktreeId,
            ownerUserId,
            nodeId,
            nodeName,
            fencedWorkspaceId,
            fencedLaunchId,
            fencedRunId,
            fencedEpoch: expectedEpoch,
            baseCaptureN: lastSavedCaptureN,
            baseCaptureId: head?.head?.id ?? null,
          });

          // 3. Best-effort revoke local attach tickets.
          yield* localAttachTickets
            .revokeForSession(ownerUserId, nodeId, holder.id, "offline-takeover")
            .pipe(
              Effect.ignore({
                log: "Warn",
                message: "session takeover: best-effort local attach ticket revocation failed",
              }),
            );

          // 4. Retire stale outgoing processes/sockets locally WITHOUT revoking the outgoing
          //    capture-channel token, so waking `sealantd` authenticates and gets `409` -> SIGSTOP.
          //    Detach the fenced PC workspace pointer from the session row (it is now durably
          //    recorded on `fenced_node_preservations`) so `resumeSession` boots immediately on
          //    server compute from capture `N` instead of attempting a 10-minute drain against the
          //    offline PC.
          const savedWords =
            lastSavedCaptureN === null
              ? "Stopped · capture saved"
              : `Stopped · saved at capture ${lastSavedCaptureN}`;
          yield* processWatch.reapWorkspaceProcesses(fencedWorkspaceId);
          yield* socketHost.stop(holder.id);
          yield* sessionCaptureDrains.endCaptureDrain(holder.id);
          yield* sessionExecutors.clearFencedExecutor(holder.id, fencedWorkspaceId);
          yield* sessionLifecycle.settle(holder.id, "stopped", savedWords);

          // 5. Switch requested placement to Server and boot a server executor from capture N.
          yield* sessions.setRequestedPlacement(holder.id, SERVER_COMPUTE_PLACEMENT);

          const resumeHarness = resumesOwnHarness(holder.harness) ? null : "shell";
          const relaunchResult = yield* oneLaunch(holder.id)(
            resumeSession(holder.id, resumeHarness, true, null, ownerUserId),
          ).pipe(asSealantUser(ownerUserId), Effect.result);

          if (Result.isFailure(relaunchResult)) {
            const failureReason = errorMessageOf(relaunchResult.failure);
            yield* Effect.logWarning(
              "session takeover: server relaunch failed after epoch fence · landed stopped-saved",
            ).pipe(
              Effect.annotateLogs({
                sessionId: holder.id,
                worktreeId: holder.worktreeId,
                fencedEpoch: expectedEpoch,
                baseCaptureN: lastSavedCaptureN,
                error: failureReason,
              }),
            );
            yield* sessionLifecycle.settle(holder.id, "stopped", savedWords);
            yield* sessionLifecycle.restate(holder.id, "stopped", savedWords);
            const settled = yield* sessions.byId(holder.id);
            return {
              session: settled,
              outcome: "stopped-saved" as const,
              fencedNodeId: nodeId,
              fencedNodeName: nodeName,
              fencedEpoch: expectedEpoch,
              newEpoch: fenced.epoch,
              baseCaptureN: lastSavedCaptureN,
              preservationRecordId: record.id,
              message:
                lastSavedCaptureN === null
                  ? `Disconnected ${nodeLabel}, but the server could not start the session yet. Resume it from the session page.`
                  : `Disconnected ${nodeLabel} at capture ${lastSavedCaptureN}, but the server could not start the session yet. Resume it from the session page.`,
            };
          }

          if (restartRecipeNames.length > 0) {
            yield* restartReplacedServices(holder, restartRecipeNames).pipe(
              asSealantUser(ownerUserId),
              Effect.ignore({
                log: "Warn",
                message: "session takeover: restarting recipe services on server failed",
              }),
            );
          }

          const updatedSession = yield* sessions.byId(holder.id);
          const newLease = yield* capture.chains.leaseOf(sessionRootOf(holder));
          return {
            session: updatedSession,
            outcome: "taken-over" as const,
            fencedNodeId: nodeId,
            fencedNodeName: nodeName,
            fencedEpoch: expectedEpoch,
            newEpoch: newLease?.epoch ?? fenced.epoch,
            baseCaptureN: lastSavedCaptureN,
            preservationRecordId: record.id,
            message:
              lastSavedCaptureN === null
                ? "Continued session on the server."
                : `Continued session on the server from capture ${lastSavedCaptureN}.`,
          };
        }).pipe(
          Effect.tapCause((cause) =>
            Effect.logWarning("session takeover: background takeover exited with error").pipe(
              Effect.annotateLogs({
                sessionId: holder.id,
                worktreeId: holder.worktreeId,
                cause: Cause.pretty(cause),
              }),
            ),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              takingOverWorktrees.delete(holder.worktreeId);
              replacing.delete(holder.id);
            }),
          ),
        );

        const fiber = yield* detach(runTakeover);
        return yield* Fiber.join(fiber);
      });

      return SessionTakeover.of({ takeover, isTakingOver });
    });

  static readonly layerNoDeps: Layer.Layer<SessionTakeover, never, SessionTakeoverDeps> =
    Layer.effect(this, this.make);

  static readonly layer: Layer.Layer<SessionTakeover, never, SessionTakeoverLayerDeps> =
    memoizedLayer(() =>
      this.layerNoDeps.pipe(
        Layer.provide(
          Layer.mergeAll(
            SessionPrincipals.layer,
            LaunchRegistry.layer,
            ProcessWatch.layer,
            LaunchGating.layer,
            ProtocolLaunches.layer,
            PreviewPreparations.layer,
            SessionMoves.layer,
          ),
        ),
      ),
    );
}
