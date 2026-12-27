import {
  ConversationAdmissionsRepo,
  ConversationTurnsRepo,
  ConversationSteersRepo,
  ConversationProtocolStateRepo,
  ConversationDispatchRepo,
  ConversationItemsRepo,
  ConversationRequestsRepo,
  ConversationTerminalTurnsRepo,
  FollowUpLeaseRenewError,
  FollowUpsRepo,
  ReviewCommentsRepo,
  ReviewSlicesRepo,
  WorktreeChangesRepo,
  SessionProcessesRepo,
  SessionProcessObservationsRepo,
  SessionsRepo,
  SessionListsRepo,
  SessionLaunchRecordsRepo,
  SessionLifecycleRepo,
  SessionCaptureObservationsRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionExecutorsRepo,
  sessionLaunchLogMemory,
} from "@mend/db";
import { oneChange } from "@mend/db/testing";
import {
  AgentTurnId,
  ChangeId,
  CheckpointId,
  FollowUpId,
  ProjectId,
  ReviewCommentId,
  ReviewSliceId,
  SealantRunId,
  SealantWorkspaceId,
  SessionId,
  WorktreeId,
  SessionProcessId,
  Sha,
} from "@mend/domain";
import {
  AgentTurn,
  Change,
  DiffDigest,
  FollowUp,
  ReviewComment,
  ReviewSlice,
  Session,
  SessionProcess,
} from "@mend/domain/workbench";
import { it, TestClock } from "@mend/test-ci/effect-vitest";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { describe, expect } from "vitest";

import { SessionNotLiveError } from "../src/engine/errors.ts";
import { FollowUpDelivery, FollowUpLauncher } from "../src/follow-up-delivery.ts";

const now = () => new Date("2026-08-20T12:00:00.000Z");
const SESSION_ID = SessionId.make("session-1");
const WORKTREE_ID = WorktreeId.make("worktree-1");
const PROJECT_ID = ProjectId.make("project-1");
const CHANGE_ID = ChangeId.make("change-1");
/** The worktree's second repository, whose comments go with the first one's. */
const WEB_CHANGE_ID = ChangeId.make("change-web");
const WEB_WORKTREE_ID = WorktreeId.make("worktree-web");
const SLICE_ID = ReviewSliceId.make("slice-1");
const CHECKPOINT_A_ID = CheckpointId.make("checkpoint-a");
const CHECKPOINT_B_ID = CheckpointId.make("checkpoint-b");
const COMMENT_ID = ReviewCommentId.make("comment-1");
const DIGEST = DiffDigest.make("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");

interface TestWorld {
  followUp: FollowUp | null;
  comment: ReviewComment;
  process: SessionProcess | null;
  session: Session;
  insideSessionLock: boolean;
  launches: number;
  /** Who each launch said sent the review comments. */
  launchAuthors: Array<string | null>;
  launchRequests: Array<{
    sessionId: SessionId;
    instruction: string;
    correlationId: string;
    author: string | null;
  }>;
  acceptedTurns: Array<{ correlationId: string; turn: AgentTurn }>;
  launcherMode: "success" | "failure" | "held" | "accepted-without-turn";
  launchGate: Deferred.Deferred<void> | null;
  deliveryAttemptId: string | null;
  deliveryLeaseExpiresAt: Date | null;
  renewalDefectsRemaining: number;
}

const makeWorld = (launcherMode: TestWorld["launcherMode"] = "success"): TestWorld => ({
  followUp: null,
  comment: new ReviewComment({
    id: COMMENT_ID,
    changeId: CHANGE_ID,
    file: null,
    line: null,
    endLine: null,
    anchor: null,
    authorKind: "reviewer",
    authorName: "Reviewer",
    body: "Keep the instruction exact.",
    kind: "note",
    suggestion: null,
    state: "open",
    evidence: [],
    sentToSessionId: null,
    createdAt: now(),
    updatedAt: now(),
  }),
  process: null,
  session: new Session({
    id: SESSION_ID,
    projectId: PROJECT_ID,
    worktreeId: WORKTREE_ID,
    harness: "codex",
    providerSessionId: null,
    label: null,
    worktree: "session-1",
    branch: "mend/session-1",
    baseSha: Sha.make("base-sha"),
    baseRef: "main",
    contextSnapshotId: null,
    referenceMounts: [],
    extraMounts: [],
    sealantRunId: SealantRunId.make("run-previous"),
    sealantWorkspaceId: null,
    sealantSessionId: null,
    workspaceExpiresAt: null,
    workspaceTtlRenewedAt: null,
    workspaceTtlRenewalFailedAt: null,
    workspaceTtlRenewalError: null,
    workspaceImage: null,
    dotfiles: null,
    ownerUserId: null,
    hasTranscript: null,
    status: "completed",
    summary: null,
    lastSeenSequence: 0n,
    recordHistoryComplete: true,
    startedAt: now(),
    settledAt: now(),
    createdAt: now(),
    updatedAt: now(),
  }),
  insideSessionLock: false,
  launches: 0,
  launchAuthors: [],
  launchRequests: [],
  acceptedTurns: [],
  launcherMode,
  launchGate: null,
  deliveryAttemptId: null,
  deliveryLeaseExpiresAt: null,
  renewalDefectsRemaining: 0,
});

const updateFollowUp = (world: TestWorld, patch: Partial<FollowUp>): FollowUp => {
  if (world.followUp === null) return Effect.runSync(Effect.die("follow-up missing"));
  const updated = new FollowUp({ ...world.followUp, ...patch });
  world.followUp = updated;
  return updated;
};

const recordAcceptedProcess = (
  world: TestWorld,
  instruction: string,
  correlationId: string,
): void => {
  if (world.process?.kind === "agent-protocol") return;
  world.process = new SessionProcess({
    id: SessionProcessId.make("process-1"),
    sessionId: SESSION_ID,
    sealantWorkspaceId: SealantWorkspaceId.make("workspace-1"),
    sealantSessionId: "pty-1",
    sealantRunId: SealantRunId.make("run-1"),
    launchCorrelationId: correlationId,
    serviceId: null,
    attemptOrdinal: null,
    kind: "agent-pty",
    harness: "codex",
    providerSessionId: null,
    protocolOptions: null,
    label: "codex",
    argv: ["codex", instruction],
    status: "running",
    exitCode: null,
    workspacePort: null,
    protocol: "tcp",
    hostPort: null,
    createdAt: now(),
    exitedAt: null,
    updatedAt: now(),
  });
};

const launchForWorld = (
  world: TestWorld,
  sessionId: SessionId,
  instruction: string,
  correlationId: string,
  author: string | null,
) =>
  Effect.gen(function* () {
    expect(world.insideSessionLock).toBe(false);
    expect(world.followUp?.status).toBe("delivering");
    expect(instruction).toBe("  Address only the selected comment.\nKeep this spacing.  ");
    world.launches += 1;
    if (world.launcherMode === "failure") {
      return yield* new SessionNotLiveError({ sessionId: SESSION_ID });
    }
    if (world.launcherMode === "held") {
      const gate = world.launchGate;
      if (gate === null) return yield* Effect.die("launch gate missing");
      yield* Deferred.await(gate);
    }
    if (world.process?.kind === "agent-protocol") {
      if (world.launcherMode !== "accepted-without-turn") {
        world.acceptedTurns.push({
          correlationId,
          turn: new AgentTurn({
            id: AgentTurnId.make("follow-up-turn"),
            sessionId,
            processId: world.process.id,
            ordinal: 1,
            author,
            input: instruction,
            status: "queued",
            providerTurnId: null,
            error: null,
            usage: null,
            createdAt: now(),
            startedAt: null,
            endedAt: null,
          }),
        });
      }
    } else {
      recordAcceptedProcess(world, instruction, correlationId);
    }
    return world.session;
  });

const testLayer = (world: TestWorld) => {
  const change = new Change({
    id: CHANGE_ID,
    projectId: PROJECT_ID,
    worktreeId: WORKTREE_ID,
    sessionId: SESSION_ID,
    branch: world.session.branch,
    baseSha: world.session.baseSha,
    headSha: null,
    createdAt: now(),
    updatedAt: now(),
  });
  const slice = new ReviewSlice({
    id: SLICE_ID,
    changeId: CHANGE_ID,
    checkpointAId: CHECKPOINT_A_ID,
    checkpointBId: CHECKPOINT_B_ID,
    diffDigest: DIGEST,
    createdAt: now(),
  });

  const followUpsLayer = Layer.succeed(FollowUpsRepo, {
    lastSentBy: () => Effect.die("not in test"),
    turnsForChange: () => Effect.die("not in test"),
    createOrGet: (input) =>
      Effect.sync(() => {
        if (world.followUp !== null) return world.followUp;
        world.followUp = new FollowUp({
          id: FollowUpId.make("follow-up-1"),
          ...input,
          status: "pending",
          deliveryProcessId: null,
          deliverySealantRunId: null,
          deliveryError: null,
          deliveryStartedAt: null,
          createdAt: now(),
          deliveredAt: null,
        });
        return world.followUp;
      }),
    withSessionLock: (_sessionId, effect) =>
      Effect.suspend(() => {
        if (world.insideSessionLock) return Effect.die("nested session lock");
        world.insideSessionLock = true;
        return effect.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              world.insideSessionLock = false;
            }),
          ),
        );
      }),
    byId: () => Effect.succeed(world.followUp),
    byIdempotencyKey: (_sessionId, key) =>
      Effect.succeed(world.followUp?.idempotencyKey === key ? world.followUp : null),
    activeForSession: () => Effect.succeed(world.followUp),
    deliveringForSession: () =>
      Effect.succeed(
        world.followUp?.status === "delivering"
          ? {
              followUp: world.followUp,
              attemptId: world.deliveryAttemptId,
              leaseExpiresAt: world.deliveryLeaseExpiresAt,
            }
          : null,
      ),
    attemptForFollowUp: () =>
      Effect.succeed(
        world.followUp === null
          ? null
          : {
              followUp: world.followUp,
              attemptId: world.deliveryAttemptId,
              leaseExpiresAt: world.deliveryLeaseExpiresAt,
            },
      ),
    markPending: () =>
      Effect.sync(() => {
        world.deliveryAttemptId = null;
        world.deliveryLeaseExpiresAt = null;
        return updateFollowUp(world, {
          status: "pending",
          deliveryError: null,
          deliveryStartedAt: null,
        });
      }),
    claimDelivery: (_id, attemptId, leaseExpiresAt) =>
      Effect.sync(() => {
        if (
          world.followUp === null ||
          (world.followUp.status !== "pending" && world.followUp.status !== "delivery_failed")
        ) {
          return null;
        }
        world.deliveryAttemptId = attemptId;
        world.deliveryLeaseExpiresAt = leaseExpiresAt;
        const followUp = updateFollowUp(world, {
          status: "delivering",
          deliveryError: null,
          deliveryStartedAt: now(),
        });
        return { followUp, attemptId, leaseExpiresAt };
      }),
    renewClaim: (id, attemptId, leaseExpiresAt) =>
      Effect.suspend(() => {
        if (world.renewalDefectsRemaining > 0) {
          world.renewalDefectsRemaining -= 1;
          return Effect.fail(
            new FollowUpLeaseRenewError({
              followUpId: id,
              cause: new Error("transient lease renewal failure"),
            }),
          );
        }
        return Effect.sync(() => {
          if (world.followUp?.status !== "delivering" || world.deliveryAttemptId !== attemptId) {
            return false;
          }
          world.deliveryLeaseExpiresAt = leaseExpiresAt;
          return true;
        });
      }),
    releaseClaim: (_id, attemptId, outcome) =>
      Effect.sync(() => {
        if (world.followUp?.status !== "delivering" || world.deliveryAttemptId !== attemptId) {
          return null;
        }
        world.deliveryAttemptId = null;
        world.deliveryLeaseExpiresAt = null;
        return updateFollowUp(
          world,
          outcome.status === "pending"
            ? { status: "pending", deliveryError: null, deliveryStartedAt: null }
            : { status: "delivery_failed", deliveryError: outcome.message },
        );
      }),
    reconcileDelivered: (_id, processId, sealantRunId) =>
      Effect.sync(() => {
        world.deliveryAttemptId = null;
        world.deliveryLeaseExpiresAt = null;
        return updateFollowUp(world, {
          status: "delivered",
          deliveryProcessId: processId,
          deliverySealantRunId: sealantRunId,
          deliveryError: null,
          deliveredAt: now(),
        });
      }),
  });

  const commentsLayer = Layer.succeed(ReviewCommentsRepo, {
    create: () => Effect.die("not in test"),
    byId: () => Effect.succeed(world.comment),
    listForChange: (id) => Effect.succeed(id === world.comment.changeId ? [world.comment] : []),
    listReplies: () => Effect.succeed([]),
    createReply: () => Effect.die("not in test"),
    setState: () => Effect.die("not in test"),
    markSent: () => Effect.die("not in test"),
    markSelectedSent: (ids, sessionId) =>
      Effect.sync(() => {
        if (!ids.includes(world.comment.id) || world.comment.sentToSessionId !== null) return 0;
        world.comment = new ReviewComment({
          ...world.comment,
          sentToSessionId: sessionId,
          updatedAt: now(),
        });
        return 1;
      }),
  });

  const slicesLayer = Layer.succeed(ReviewSlicesRepo, {
    create: () => Effect.die("not in test"),
    withChangeLock: (_changeId, effect) => effect,
    byId: (id) => Effect.succeed(id === slice.id ? slice : null),
    byIdempotencyKey: () => Effect.die("not in test"),
    latestForChange: () => Effect.die("not in test"),
  });

  const changesLayer = Layer.succeed(WorktreeChangesRepo, {
    ensureForWorktree: () => Effect.die("not in test"),
    byId: () => Effect.succeed(change),
    byWorktree: (worktreeId) => Effect.succeed(worktreeId === WORKTREE_ID ? change : null),
    acrossWorktree: () =>
      Effect.succeed([
        ...oneChange(change),
        ...oneChange(new Change({ ...change, id: WEB_CHANGE_ID, worktreeId: WEB_WORKTREE_ID })),
      ]),
    bySession: (sessionId: string) => Effect.succeed(sessionId === SESSION_ID ? change : null),
    refreshHead: () => Effect.die("not in test"),
    recordFileCount: () => Effect.die("not in test"),
    annotationsForProject: () => Effect.die("not in test"),
    annotationsForProjects: () => Effect.die("not in test"),
    annotationsForSessions: () => Effect.die("not in test"),
  });

  const conversationLayer = Layer.mergeAll(
    Layer.succeed(ConversationAdmissionsRepo, {
      messageByClientId: () => Effect.succeed(null),
      messageById: () => Effect.die("message read not in this test"),
      admitSteerMessage: () => Effect.die("message admission not in this test"),
      admitTurnMessage: () => Effect.die("message admission not in this test"),
      withdrawMessageTurn: () => Effect.succeed(false),
      submitTurn: () => Effect.die("not in test"),
      queueOpeningTurn: () => Effect.succeed(null),
      takeWaitingTurns: () => Effect.succeed(0),
      endWaitingTurns: () => Effect.succeed(0),
      rekeyWaitingTurn: () => Effect.void,
    }),
    Layer.succeed(ConversationTurnsRepo, {
      byTurnId: () => Effect.succeed(null),
      byLaunchCorrelation: (sessionId, correlationId) =>
        Effect.sync(
          () =>
            world.acceptedTurns.find(
              (accepted) =>
                accepted.correlationId === correlationId && accepted.turn.sessionId === sessionId,
            )?.turn ?? null,
        ),
      byProviderTurnId: () => Effect.succeed(null),
      listTurns: () => Effect.succeed([]),
      turnSentAfter: () => Effect.succeed(false),
      listConversationTurns: () => Effect.succeed([]),
      openTurns: () => Effect.succeed([]),
      openHarnessTurn: () => Effect.succeed({ _tag: "SlotHeld" }),
      setTurnPayer: () => Effect.die("not in test"),
      setTurnMemoryLimit: () => Effect.die("not in test"),
      setTurnIntent: () => Effect.die("not in test"),
      claimTurnLanding: () => Effect.die("not in test"),
      decideTurnLanding: () => Effect.die("not in test"),
      taskActivity: () => Effect.succeed({ running: 0, lastUpdatedAt: null }),
      traceOf: () => Effect.succeed(null),
    }),
    Layer.succeed(ConversationSteersRepo, {
      admitTurnSteer: () => Effect.die("not in test"),
      steerByClientId: () => Effect.succeed(null),
      settleTurnSteer: () => Effect.die("not in test"),
      markTurnSteerTaken: () => Effect.succeed(null),
      queueTurnSteer: () => Effect.die("not in test"),
      withdrawTurnSteer: () => Effect.die("not in test"),
      recoverSendingSteers: () => Effect.void,
    }),
    Layer.succeed(ConversationProtocolStateRepo, {
      recordProtocolControl: () => Effect.void,
      protocolControls: () => Effect.succeed([]),
      protocolCursor: () => Effect.succeed({ nextSequence: 0n }),
      saveProtocolCursor: () => Effect.void,
    }),
    Layer.succeed(ConversationDispatchRepo, {
      claimNextTurn: () => Effect.succeed(null),
      unsentClaim: () => Effect.succeed(null),
      bindOwnSend: () => Effect.succeed(null),
      putBackOwn: () => Effect.succeed(null),
      failOwn: () => Effect.succeed(null),
      failTurn: () => Effect.die("not in test"),
      failUnconfirmedTurn: () => Effect.die("not in test"),
      completeTurn: () => Effect.succeed(null),
      cancelOpenForTurn: () => Effect.void,
      cancelQueuedTurn: () => Effect.succeed(null),
      cancelOpenForProcess: () => Effect.void,
      requeueQueuedTurns: () => Effect.void,
    }),
    Layer.succeed(ConversationItemsRepo, {
      upsertItem: () => Effect.die("not in test"),
      listItems: () => Effect.succeed([]),
      turnMessages: () => Effect.succeed([]),
      turnItems: () => Effect.succeed([]),
      newestItems: () => Effect.die("not in test"),
      inboxTurnFacts: () => Effect.die("not in test"),
      firstMessages: () => Effect.die("not in test"),
      openingMessages: () => Effect.die("not in test"),
      historyWindow: () => Effect.die("not in test"),
      turnsInRange: () => Effect.die("not in test"),
      requestsInRange: () => Effect.die("not in test"),
    }),
    Layer.succeed(ConversationRequestsRepo, {
      openRequest: () => Effect.die("not in test"),
      byRequestId: () => Effect.succeed(null),
      listRequests: () => Effect.succeed([]),
      hasPendingRequests: () => Effect.succeed(false),
      oldestPendingRequests: () => Effect.die("not in test"),
      prepareRequestResponse: () => Effect.die("not in test"),
      completeRequestResponse: () => Effect.die("not in test"),
      failRequestResponse: () => Effect.void,
      resolveRequest: () => Effect.die("not in test"),
      resolveProviderRequest: () => Effect.void,
      resetSendingResponses: () => Effect.void,
    }),
    Layer.succeed(ConversationTerminalTurnsRepo, {
      backfillConversation: () => Effect.succeed(0),
      startTerminalTurn: () => Effect.succeed(null),
      requeueTerminalTurn: () => Effect.void,
      settleTerminalTurns: () => Effect.void,
    }),
  );

  const processesLayer = Layer.mergeAll(
    Layer.succeed(SessionProcessesRepo, {
      create: () => Effect.die("not in test"),
      byId: (id) => Effect.succeed(world.process?.id === id ? world.process : null),
      launchOf: () => Effect.succeed(null),
      byLaunchCorrelation: (correlationId) =>
        Effect.succeed(world.process?.launchCorrelationId === correlationId ? world.process : null),
      listForSession: () => Effect.succeed(world.process === null ? [] : [world.process]),
      listForSessions: () => Effect.succeed(world.process === null ? [] : [world.process]),
      listForService: () => Effect.succeed([]),
      listLiveForWorkspace: () => Effect.die("not in test"),
      existsForWorkspace: () => Effect.die("not in test"),
      listLive: () => Effect.die("not in test"),
      listRecentServices: () => Effect.die("not in test"),
      setStatus: () => Effect.die("not in test"),
      setLabel: () => Effect.die("not in test"),
      markExited: () => Effect.die("not in test"),
      reapLiveForWorkspace: () => Effect.die("not in test"),
    }),
    Layer.succeed(SessionProcessObservationsRepo, {
      setProviderSessionId: () => Effect.die("not in test"),
      markFirstOutput: () => Effect.die("not in test"),
      markReached: () => Effect.die("not in test"),
      reached: () => Effect.die("not in test"),
      setHostPort: () => Effect.die("not in test"),
      setSealantSessionId: () => Effect.die("not in test"),
      claimProviderSessionId: () => Effect.die("not in test"),
      setWaiting: () => Effect.die("not in test"),
    }),
  );

  const sessionsLayer = Layer.mergeAll(
    Layer.succeed(SessionsRepo, {
      create: () => Effect.die("not in test"),
      byId: () => Effect.succeed(world.session),
      viewById: () => Effect.die("not in test"),
      setSharedControl: () => Effect.die("not in test"),
      setLabel: () => Effect.die("not in test"),
      setLabelIfUnset: () => Effect.die("not in test"),
      setRequestedPlacement: () => Effect.die("not in test"),
      remove: () => Effect.die("not in test"),
      requestRemoval: () => Effect.die("not in test"),
      listRemovalRequested: () => Effect.die("not in test"),
    }),
    Layer.succeed(SessionListsRepo, {
      listForProject: () => Effect.die("not in test"),
      listForInbox: () => Effect.die("not in test"),
      listForWorktree: () => Effect.die("not in test"),
      listActive: () => Effect.die("not in test"),
      liveMarkNow: () => Effect.die("not in test"),
      listActiveView: () => Effect.die("not in test"),
      listForProjectView: () => Effect.die("not in test"),
      listUnsettled: () => Effect.die("not in test"),
      listUnsettledForOwner: () => Effect.succeed([]),
      countUnsettledForOrganization: () => Effect.succeed(0),
      recentOwnersForProject: () => Effect.succeed([]),
      listRecentlySettled: () => Effect.die("not in test"),
      listSettledUnclassified: () => Effect.succeed([]),
    }),
    Layer.succeed(SessionLaunchRecordsRepo, {
      ...sessionLaunchLogMemory(),
      setSealantIds: () => Effect.die("not in test"),
      recordWorkspaceTtlRenewal: () => Effect.die("not in test"),
      recordWorkspaceTtlRenewalFailure: () => Effect.die("not in test"),
      setSealantSessionId: () => Effect.die("not in test"),
      setWorkspaceImage: () => Effect.die("not in test"),
      setDotfiles: () => Effect.die("not in test"),
      setBoatKey: () => Effect.die("not in test"),
      setProviderSessionId: () => Effect.die("not in test"),
      setReferenceMounts: () => Effect.die("not in test"),
      setExtraMounts: () => Effect.die("not in test"),
      nativeIngestCursor: () => Effect.succeed(null),
      setNativeIngestCursor: () => Effect.void,
      setMode: () => Effect.void,
      setHarness: () => Effect.die("not in test"),
      setLaunchOptions: () => Effect.die("not in test"),
      setExecutorStartedAt: () => Effect.die("not in test"),
    }),
    Layer.succeed(SessionLifecycleRepo, {
      setHasTranscript: () => Effect.die("not in test"),
      setStatus: () => Effect.die("not in test"),
      saveLastSeenSequence: () => Effect.die("not in test"),
      notifyProgress: () => Effect.die("not in test"),
      settle: () => Effect.die("not in test"),
      reopen: () => Effect.die("not in test"),
      claimIdleStop: () => Effect.die("not in test"),
      releaseIdleStop: () => Effect.die("not in test"),
      setStopSummary: () => Effect.die("not in test"),
      touchTerminal: () => Effect.die("not in test"),
      terminalActivity: () => Effect.die("not in test"),
      setSummary: () => Effect.die("not in test"),
      noteMemoryKills: () => Effect.succeed(false),
      restate: () => Effect.die("not in test"),
    }),
    Layer.succeed(SessionCaptureObservationsRepo, {
      recordCaptureObservation: () => Effect.die("not in test"),
      recordCaptureSaved: () => Effect.void,
      captureSavedOf: () => Effect.succeed(null),
      recordCaptureUnsaved: () => Effect.void,
      captureUnsavedOf: () => Effect.succeed(null),
      captureObservedPositionOf: () => Effect.succeed(null),
      markCaptureNotSaved: () => Effect.die("not in test"),
    }),
    Layer.succeed(SessionCaptureDrainsRepo, {
      beginCaptureDrain: () => Effect.die("not in test"),
      planRelaunch: () => Effect.die("not in test"),
      swapRelaunch: () => Effect.die("not in test"),
      clearRelaunch: () => Effect.void,
      stopCaptureDrain: () => Effect.void,
      relaunchOf: () => Effect.succeed(null),
      markFinalFlush: () => Effect.void,
      finalFlushedWorkspace: () => Effect.succeed(null),
      recordCaptureDrainProgress: () => Effect.die("not in test"),
      endCaptureDrain: () => Effect.die("not in test"),
      listCaptureDrains: () => Effect.die("not in test"),
    }),
    Layer.succeed(SessionExecutorEvidenceRepo, {
      recordExecutorEvidence: () => Effect.succeed(0),
      executorEvidenceOf: () => Effect.succeed(null),
      openEvidenceFence: () => Effect.succeed(0),
      closeEvidenceFence: () => Effect.void,
      evidenceFenced: () => Effect.succeed(false),
      publishExecutorReading: () => Effect.succeed(0),
    }),
    Layer.succeed(SessionExecutorsRepo, {
      recordAcceptedWorkspace: () => Effect.die("not in test"),
      recordExecutorResource: () => Effect.die("not in test"),
      recordExecutorCreate: () => Effect.die("not in test"),
      clearExecutorCreate: () => Effect.die("not in test"),
      clearFencedExecutor: () => Effect.die("not in test"),
      executorCreateOf: () => Effect.succeed(null),
      listExecutorCreates: () => Effect.succeed([]),
      executorResourceOf: () => Effect.succeed(null),
      executorLaunchOf: () => Effect.succeed(null),
      executorSessionOf: () => Effect.succeed(null),
      launchersOf: () => Effect.succeed(new Map()),
      executorAccessOf: () => Effect.succeed(null),
    }),
  );

  const launcherLayer = Layer.succeed(FollowUpLauncher, {
    launch: (sessionId, instruction, correlationId, author) =>
      Effect.suspend(() => {
        world.launchAuthors.push(author);
        world.launchRequests.push({ sessionId, instruction, correlationId, author });
        return launchForWorld(world, sessionId, instruction, correlationId, author);
      }),
  });

  return FollowUpDelivery.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        conversationLayer,
        followUpsLayer,
        commentsLayer,
        slicesLayer,
        changesLayer,
        processesLayer,
        sessionsLayer,
        launcherLayer,
      ),
    ),
  );
};

const deliveryInput = () => ({
  sessionId: SESSION_ID,
  reviewSliceId: SLICE_ID,
  checkpointAId: CHECKPOINT_A_ID,
  checkpointBId: CHECKPOINT_B_ID,
  diffDigest: DIGEST,
  commentIds: [COMMENT_ID],
  instruction: "  Address only the selected comment.\nKeep this spacing.  ",
  idempotencyKey: "delivery-1",
  author: "reviewer-1",
});

const seedFollowUp = (world: TestWorld, startedAt: Date): FollowUp => {
  const input = deliveryInput();
  const followUp = new FollowUp({
    id: FollowUpId.make("follow-up-1"),
    sessionId: input.sessionId,
    changeId: CHANGE_ID,
    reviewSliceId: input.reviewSliceId,
    checkpointAId: input.checkpointAId,
    checkpointBId: input.checkpointBId,
    diffDigest: input.diffDigest,
    commentIds: input.commentIds,
    instruction: input.instruction,
    idempotencyKey: input.idempotencyKey,
    status: "delivering",
    deliveryProcessId: null,
    deliverySealantRunId: null,
    deliveryError: null,
    deliveryStartedAt: startedAt,
    createdAt: now(),
    deliveredAt: null,
  });
  world.followUp = followUp;
  world.deliveryAttemptId = "seeded-attempt";
  world.deliveryLeaseExpiresAt = startedAt;
  return followUp;
};

const seedAcceptedProcess = (world: TestWorld, followUp: FollowUp) => {
  world.process = new SessionProcess({
    id: SessionProcessId.make("process-before-crash"),
    sessionId: SESSION_ID,
    sealantWorkspaceId: SealantWorkspaceId.make("workspace-before-crash"),
    sealantSessionId: "pty-before-crash",
    sealantRunId: SealantRunId.make("run-before-crash"),
    launchCorrelationId: `follow-up:${followUp.id}`,
    serviceId: null,
    attemptOrdinal: null,
    kind: "agent-pty",
    harness: "codex",
    providerSessionId: null,
    protocolOptions: null,
    label: "codex",
    argv: ["codex", followUp.instruction],
    status: "running",
    exitCode: null,
    workspacePort: null,
    protocol: "tcp",
    hostPort: null,
    createdAt: now(),
    exitedAt: null,
    updatedAt: now(),
  });
};

const seedProtocolProcess = (world: TestWorld) => {
  world.session = new Session({ ...world.session, status: "running", settledAt: null });
  world.process = new SessionProcess({
    id: SessionProcessId.make("protocol-process"),
    sessionId: SESSION_ID,
    sealantWorkspaceId: SealantWorkspaceId.make("workspace-1"),
    sealantSessionId: "pipe-1",
    sealantRunId: SealantRunId.make("protocol-run"),
    launchCorrelationId: null,
    serviceId: null,
    attemptOrdinal: null,
    kind: "agent-protocol",
    harness: "codex",
    providerSessionId: "thread-1",
    protocolOptions: null,
    label: "codex",
    argv: ["codex", "app-server"],
    status: "running",
    exitCode: null,
    workspacePort: null,
    protocol: "tcp",
    hostPort: null,
    createdAt: now(),
    exitedAt: null,
    updatedAt: now(),
  });
};

describe("FollowUpDelivery", () => {
  it.effect(
    "commits the claim before a transaction-free launch, then replays by correlation",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const delivery = yield* FollowUpDelivery;
        const result = yield* delivery.deliver(deliveryInput());
        const replay = yield* delivery.deliver(deliveryInput());

        expect(result.status).toBe("delivered");
        expect(result.deliverySealantRunId).toBe("run-1");
        expect(replay.id).toBe(result.id);
        expect(replay.deliverySealantRunId).toBe("run-1");
        expect(world.comment.sentToSessionId).toBe(SESSION_ID);
        expect(world.launches).toBe(1);
        // The turn is the reviewer's: automatic landing checks it against the change's owner.
        expect(world.launchAuthors).toEqual(["reviewer-1"]);
        expect(world.insideSessionLock).toBe(false);
      }).pipe(Effect.provide(testLayer(world)));
    },
  );

  it.effect("carries a comment on another repository of the worktree", () => {
    const world = makeWorld();
    world.comment = new ReviewComment({ ...world.comment, changeId: WEB_CHANGE_ID });
    return Effect.gen(function* () {
      const delivery = yield* FollowUpDelivery;
      const result = yield* delivery.deliver(deliveryInput());
      expect(result.status).toBe("delivered");
      // One send, kept on the worktree's own change.
      expect(result.changeId).toBe(CHANGE_ID);
      expect(world.comment.sentToSessionId).toBe(SESSION_ID);
    }).pipe(Effect.provide(testLayer(world)));
  });

  it.effect("refuses a comment from outside the worktree", () => {
    const world = makeWorld();
    world.comment = new ReviewComment({
      ...world.comment,
      changeId: ChangeId.make("change-elsewhere"),
    });
    return Effect.gen(function* () {
      const refused = yield* (yield* FollowUpDelivery).deliver(deliveryInput()).pipe(Effect.flip);
      expect(refused._tag).toBe("FollowUpDeliveryInputError");
      expect(world.launches).toBe(0);
    }).pipe(Effect.provide(testLayer(world)));
  });

  it.effect("delivers a follow-up as a turn on the live protocol process", () => {
    const world = makeWorld();
    seedProtocolProcess(world);
    return Effect.gen(function* () {
      const delivery = yield* FollowUpDelivery;
      const result = yield* delivery.deliver(deliveryInput());
      const replay = yield* delivery.deliver(deliveryInput());

      expect(result.status).toBe("delivered");
      expect(result.deliveryProcessId).toBe("protocol-process");
      expect(result.deliverySealantRunId).toBe("protocol-run");
      expect(replay.id).toBe(result.id);
      expect(world.launches).toBe(1);
      expect(world.comment.sentToSessionId).toBe(SESSION_ID);
      expect(world.launchRequests).toEqual([
        {
          sessionId: SESSION_ID,
          instruction: "  Address only the selected comment.\nKeep this spacing.  ",
          correlationId: "follow-up:follow-up-1",
          author: "reviewer-1",
        },
      ]);
      expect(world.acceptedTurns).toHaveLength(1);
      expect(world.acceptedTurns[0]).toMatchObject({
        correlationId: "follow-up:follow-up-1",
        turn: {
          sessionId: SESSION_ID,
          processId: "protocol-process",
          author: "reviewer-1",
          input: "  Address only the selected comment.\nKeep this spacing.  ",
          status: "queued",
        },
      });
    }).pipe(Effect.provide(testLayer(world)));
  });

  it.effect(
    "keeps comments unsent when an accepted protocol launch records no turn, then retries the same bundle",
    () => {
      const world = makeWorld("accepted-without-turn");
      seedProtocolProcess(world);
      return Effect.gen(function* () {
        const delivery = yield* FollowUpDelivery;
        const failed = yield* delivery.deliver(deliveryInput());
        expect(failed.status).toBe("delivery_failed");
        expect(failed.deliveryProcessId).toBeNull();
        expect(failed.deliverySealantRunId).toBeNull();
        expect(failed.deliveryError).toBe(
          "The platform accepted the process, but Mend could not recover its membership. Retry with the same key.",
        );
        expect(world.comment.sentToSessionId).toBeNull();
        expect(world.acceptedTurns).toEqual([]);
        expect(world.launches).toBe(1);
        world.launcherMode = "success";
        const retried = yield* delivery.deliver(deliveryInput());
        expect(retried.id).toBe(failed.id);
        expect(retried.status).toBe("delivered");
        expect(retried.deliveryProcessId).toBe("protocol-process");
        expect(retried.deliverySealantRunId).toBe("protocol-run");
        expect(world.comment.sentToSessionId).toBe(SESSION_ID);
        expect(world.acceptedTurns).toHaveLength(1);
        expect(world.launches).toBe(2);
        expect(world.launchRequests.map((request) => request.correlationId)).toEqual([
          "follow-up:follow-up-1",
          "follow-up:follow-up-1",
        ]);
      }).pipe(Effect.provide(testLayer(world)));
    },
  );

  it.effect("persists a launch failure without sending the selected comment", () => {
    const world = makeWorld("failure");
    return Effect.gen(function* () {
      const delivery = yield* FollowUpDelivery;
      const result = yield* delivery.deliver(deliveryInput());

      expect(result.status).toBe("delivery_failed");
      expect(result.deliveryError).toContain("needs a live retained workspace");
      expect(world.comment.sentToSessionId).toBeNull();
      expect(world.session.settledAt).not.toBeNull();
      expect(world.launches).toBe(1);
    }).pipe(Effect.provide(testLayer(world)));
  });

  it.effect(
    "refuses a session with no agent to start in words, recording nothing (verify 2026-10-10)",
    () => {
      const world = makeWorld();
      world.session = new Session({ ...world.session, harness: "run" });
      return Effect.gen(function* () {
        const delivery = yield* FollowUpDelivery;
        const refused = yield* delivery.deliver(deliveryInput()).pipe(Effect.flip);

        expect(refused.message).toBe(
          "This run session has no agent to send the review to. Start an agent in this worktree, then send it.",
        );
        expect(world.followUp).toBeNull();
        expect(world.comment.sentToSessionId).toBeNull();
        expect(world.launches).toBe(0);
      }).pipe(Effect.provide(testLayer(world)));
    },
  );

  it.effect("keeps the bundle pending when the session is already active", () => {
    const world = makeWorld();
    world.session = new Session({ ...world.session, status: "running", settledAt: null });
    return Effect.gen(function* () {
      const delivery = yield* FollowUpDelivery;
      const result = yield* delivery.deliver(deliveryInput());

      expect(result.status).toBe("pending");
      expect(world.comment.sentToSessionId).toBeNull();
      expect(world.launches).toBe(0);
    }).pipe(Effect.provide(testLayer(world)));
  });

  it.effect("renews a slow launch lease after a renewal the database did not take", () => {
    const world = makeWorld("held");
    world.renewalDefectsRemaining = 1;
    return Effect.gen(function* () {
      const delivery = yield* FollowUpDelivery;
      const gate = yield* Deferred.make<void>();
      world.launchGate = gate;
      const first = yield* delivery.deliver(deliveryInput()).pipe(Effect.forkChild);
      while (world.launches === 0) yield* Effect.yieldNow;

      yield* TestClock.adjust("3 minutes");
      const retry = yield* delivery.deliver(deliveryInput());
      expect(retry.status).toBe("delivering");
      expect(world.launches).toBe(1);

      yield* Deferred.succeed(gate, undefined);
      const delivered = yield* Fiber.join(first);
      expect(delivered.status).toBe("delivered");
      expect(world.launches).toBe(1);
    }).pipe(Effect.provide(testLayer(world)));
  });

  it.live("recovers a stale pre-launch claim to a retryable failure before relaunch", () => {
    const world = makeWorld();
    seedFollowUp(world, new Date(0));
    return Effect.gen(function* () {
      const delivery = yield* FollowUpDelivery;
      const recovered = yield* delivery.deliver(deliveryInput());
      expect(recovered.status).toBe("delivery_failed");
      expect(world.launches).toBe(0);
      expect(world.comment.sentToSessionId).toBeNull();

      const retried = yield* delivery.deliver(deliveryInput());
      expect(retried.status).toBe("delivered");
      expect(world.launches).toBe(1);
      expect(world.comment.sentToSessionId).toBe(SESSION_ID);
    }).pipe(Effect.provide(testLayer(world)));
  });

  it.effect("reconciles accepted process membership after a final-write crash", () => {
    const world = makeWorld();
    const followUp = seedFollowUp(world, now());
    seedAcceptedProcess(world, followUp);
    return Effect.gen(function* () {
      const delivery = yield* FollowUpDelivery;
      const recovered = yield* delivery.deliver(deliveryInput());
      const replay = yield* delivery.deliver(deliveryInput());

      expect(recovered.status).toBe("delivered");
      expect(recovered.deliverySealantRunId).toBe("run-before-crash");
      expect(replay.id).toBe(recovered.id);
      expect(world.launches).toBe(0);
      expect(world.comment.sentToSessionId).toBe(SESSION_ID);
    }).pipe(Effect.provide(testLayer(world)));
  });
});
