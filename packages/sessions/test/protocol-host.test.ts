import { CodexAdapter, ITEM_TEXT_GAP, ITEM_TEXT_LIMIT } from "@mend/agent-protocol";
import { applyItemDelta } from "@mend/api-contracts/conversation-events";
import {
  ConversationAdmissionsRepo,
  ConversationDispatchRepo,
  McpAppsRepo,
  AgentControlJournalError,
  AgentTurnNotFoundError,
  StorageUnavailable,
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
  SessionStoppingError,
  ConversationTurnsRepo,
  ConversationSteersRepo,
  ConversationProtocolStateRepo,
  ConversationItemsRepo,
  ConversationRequestsRepo,
  ConversationTerminalTurnsRepo,
  sessionLaunchLogMemory,
} from "@mend/db";
import { ClientMessageId } from "@mend/domain";
import {
  AgentItemId,
  AgentRequestId,
  AgentTurnId,
  SealantWorkspaceId,
  SessionId,
  SessionProcessId,
} from "@mend/domain";
import { EndpointUrl } from "@mend/domain/endpoint-url";
import {
  RollbackRefusedError,
  MessageInput,
  TURN_DELIVERY_UNCONFIRMED,
  turnSelectionOf,
  type AgentTurnSteer,
} from "@mend/domain/workbench";
import {
  AgentItem,
  AgentRequest,
  AgentTurn,
  ConversationSteer,
  isWaitingTurn,
  SessionProcess,
} from "@mend/domain/workbench";
import {
  currentSealantRequestPriority,
  facadeRequestPriority,
  type PlacedLogin,
  withInteractiveSealant,
} from "@mend/sealant";
import { it, TestClock } from "@mend/test-ci/effect-vitest";
import { SealantApiError, type InteractiveSession } from "@sealant/sdk";
import { SessionAttachError, SessionEndedError } from "@sealant/sdk/effect";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  References,
  Result,
  Schema,
  Stream,
} from "effect";
import { SqlError } from "effect/sql";
import { describe, expect, vi } from "vitest";

import { SessionScopeRegistry } from "../src/engine/session-scope-registry.ts";
import { ProtocolHost } from "../src/protocol-host.ts";
import {
  type ProtocolPipe,
  REPLAY_POLL,
  REPLAY_QUIET,
  REPLAY_READY_WAIT,
  STREAMED_ITEM_WRITE_DELAY,
  type MessageSendError,
  type TurnSteerError,
} from "../src/protocol-host/shared.ts";
import { ProtocolTurns } from "../src/protocol-host/turns.ts";
import type { SteerTurnInput } from "../src/protocol-steer.ts";
import type { PipeStatus } from "../src/resumable-attachment.ts";
import type { ConversationRepos } from "./engine/fixture.ts";
import { makePipe, PeerRequest } from "./support/codex-peer.ts";
import { makeDispatchStore } from "./support/dispatch-store.ts";
import { type PipeAttachments, pipeOf } from "./support/protocol-pipe.ts";
import { makeSteerStore } from "./support/steer-store.ts";

/** The host and its turns, driven as one in these tests. */
type HostAndTurns = ProtocolHost["Service"] & ProtocolTurns["Service"];
const hostAndTurns = Effect.all({ host: ProtocolHost, turns: ProtocolTurns }).pipe(
  Effect.map(({ host, turns }): HostAndTurns => ({ ...host, ...turns })),
);

/**
 * A statement storage refused while it was away, as the repos the host waits on fail with it
 * (`failTransientStorage`): what the host retries until it lands.
 */
const storageAway = (message: string): Effect.Effect<never, StorageUnavailable> =>
  Effect.fail(new StorageUnavailable({ operation: "test", message, cause: new Error(message) }));

/**
 * A query that died because storage went away, from a repo method that turns its SQL errors
 * into defects (the claim): never retried as such, only cleaned up after.
 */
const storageDied = (message: string) =>
  Effect.die(
    new SqlError.SqlError({
      reason: new SqlError.ConnectionError({ cause: new Error(message), message }),
    }),
  );

const now = () => new Date();
const sessionId = SessionId.make("session-1");
const processId = SessionProcessId.make("process-1");

const agentProcess = new SessionProcess({
  id: processId,
  sessionId,
  sealantWorkspaceId: SealantWorkspaceId.make("ws-1"),
  sealantSessionId: "sealant-session-1",
  sealantRunId: null,
  launchCorrelationId: null,
  serviceId: null,
  attemptOrdinal: null,
  kind: "agent-protocol",
  harness: "codex",
  providerSessionId: null,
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

/** An item Codex records for a sub-agent of the conversation (`multi_agents_v2`). */
const subAgentActivity = (id: string, kind: string) => ({
  type: "subAgentActivity",
  id,
  kind,
  agentThreadId: "child-1",
  agentPath: "/root/sleeper",
});

/** In-memory turns with the same claim semantics as the real repo: one running per process. */
const makeConversationWorld = () => {
  const turns = new Map<AgentTurnId, AgentTurn>();
  const update = (id: AgentTurnId, patch: Partial<AgentTurn>) => {
    const current = turns.get(id);
    if (current === undefined) throw new Error(`unknown turn ${id}`);
    const next = new AgentTurn({ ...current, ...patch });
    turns.set(id, next);
    return next;
  };
  let ordinal = 0;
  const seed = (input: string): AgentTurn => {
    const turn = new AgentTurn({
      id: AgentTurnId.make(`turn-${ordinal}`),
      sessionId,
      processId,
      ordinal: ordinal++,
      author: "user-1",
      input,
      status: "queued",
      providerTurnId: null,
      error: null,
      usage: null,
      createdAt: now(),
      startedAt: null,
      endedAt: null,
    });
    turns.set(turn.id, turn);
    return turn;
  };
  /**
   * What the repo's admission sees: `stopping` once an idle stop claimed the session (it refuses
   * the turn); `beforeAdmit` runs as the turn is admitted — what happens concurrently.
   */
  const admission: {
    stopping: boolean;
    journalFailure: boolean;
    beforeAdmit: Effect.Effect<void>;
    beforeHarnessTurn: Effect.Effect<void>;
    beforeComplete: Effect.Effect<void, StorageUnavailable>;
    beforeUpsert: Effect.Effect<void, StorageUnavailable>;
    beforeRequest: Effect.Effect<void>;
    afterSteerAdmit: Effect.Effect<void>;
    afterMessageAdmit: Effect.Effect<void>;
    beforeSteerQueue: Effect.Effect<void>;
    afterSteerQueue: Effect.Effect<void>;
    beforeClaim: Effect.Effect<void>;
    afterClaim: Effect.Effect<void>;
    beforeBind: Effect.Effect<void, StorageUnavailable>;
    beforePayer: Effect.Effect<void, StorageUnavailable>;
    beforeRequeue: Effect.Effect<void, StorageUnavailable>;
    beforeFail: Effect.Effect<void>;
    afterUnconfirmed: Effect.Effect<void>;
    beforeCancel: Effect.Effect<void, StorageUnavailable>;
    beforeCancelForProcess: Effect.Effect<void, StorageUnavailable>;
    beforeWithdraw: Effect.Effect<void, StorageUnavailable>;
    beforeTakeWaiting: Effect.Effect<void>;
    beforeRecoverSteers: Effect.Effect<void, StorageUnavailable>;
    beforeListTurns: Effect.Effect<void, StorageUnavailable>;
  } = {
    stopping: false,
    journalFailure: false,
    beforeAdmit: Effect.void,
    beforeHarnessTurn: Effect.void,
    beforeComplete: Effect.void,
    beforeUpsert: Effect.void,
    beforeRequest: Effect.void,
    afterSteerAdmit: Effect.void,
    afterMessageAdmit: Effect.void,
    beforeSteerQueue: Effect.void,
    afterSteerQueue: Effect.void,
    beforeClaim: Effect.void,
    afterClaim: Effect.void,
    beforeBind: Effect.void,
    beforePayer: Effect.void,
    beforeRequeue: Effect.void,
    beforeFail: Effect.void,
    afterUnconfirmed: Effect.void,
    beforeCancel: Effect.void,
    beforeCancelForProcess: Effect.void,
    beforeWithdraw: Effect.void,
    beforeTakeWaiting: Effect.void,
    beforeRecoverSteers: Effect.void,
    beforeListTurns: Effect.void,
  };
  const requeued = Effect.runSync(Deferred.make<void>());
  const items = new Map<string, AgentItem>();
  const requestWrites: Array<Parameters<ConversationRequestsRepo["Service"]["openRequest"]>[0]> =
    [];
  const itemWrites: Array<Parameters<ConversationItemsRepo["Service"]["upsertItem"]>[0]> = [];
  const cancelSweeps: Array<AgentTurnId> = [];
  const steerStore = makeSteerStore(turns, () => admission.stopping);
  const dispatch = makeDispatchStore(turns, () => ordinal++);
  const layer = Layer.mergeAll(
    Layer.succeed(ConversationAdmissionsRepo, {
      ...steerStore.admissions,
      withdrawMessageTurn: (id, onProcess) =>
        Effect.suspend(() => admission.beforeWithdraw).pipe(
          Effect.andThen(steerStore.admissions.withdrawMessageTurn(id, onProcess)),
        ),
      admitSteerMessage: (input, turnId) =>
        admission.beforeAdmit.pipe(
          Effect.andThen(steerStore.admissions.admitSteerMessage(input, turnId)),
          Effect.tap(() => admission.afterMessageAdmit),
          Effect.tap((admitted) =>
            admitted._tag === "Created" ? admission.afterSteerAdmit : Effect.void,
          ),
        ),
      admitTurnMessage: (input, onProcess, reason) =>
        admission.beforeAdmit.pipe(
          Effect.andThen(steerStore.admissions.admitTurnMessage(input, onProcess, reason)),
          Effect.tap(() => admission.afterMessageAdmit),
        ),
      submitTurn: (_session, _process, input) =>
        admission.beforeAdmit.pipe(
          Effect.andThen(
            admission.stopping
              ? Effect.fail(new SessionStoppingError({ sessionId }))
              : Effect.sync(() => seed(input)),
          ),
          Effect.tap(() => admission.afterMessageAdmit),
        ),
      queueOpeningTurn: () => Effect.succeed(null),
      takeWaitingTurns: (session, to) =>
        Effect.suspend(() => admission.beforeTakeWaiting).pipe(
          Effect.andThen(
            Effect.sync(() => {
              let taken = 0;
              for (const turn of [...turns.values()].toSorted((a, b) => a.ordinal - b.ordinal))
                if (isWaitingTurn(turn) && turn.sessionId === session && turn.status === "queued") {
                  update(turn.id, { processId: to });
                  taken++;
                }
              return taken;
            }),
          ),
        ),
      endWaitingTurns: (session, end) =>
        Effect.sync(() => {
          let ended = 0;
          for (const turn of turns.values())
            if (isWaitingTurn(turn) && turn.sessionId === session && turn.status === "queued") {
              update(turn.id, { status: end.status, error: end.error, endedAt: now() });
              ended++;
            }
          return ended;
        }),
      rekeyWaitingTurn: () => Effect.void,
    }),
    Layer.succeed(ConversationDispatchRepo, {
      claimNextTurn: (onProcess, attempt) =>
        Effect.suspend(() => admission.beforeClaim).pipe(
          Effect.andThen(dispatch.dispatch.claimNextTurn(onProcess, attempt)),
          Effect.tap(() => Effect.suspend(() => admission.afterClaim)),
        ),
      unsentClaim: dispatch.dispatch.unsentClaim,
      putBackOwn: (claim, release) =>
        Effect.suspend(() => admission.beforeRequeue).pipe(
          Effect.andThen(dispatch.dispatch.putBackOwn(claim, release)),
          Effect.tap(() => Deferred.succeed(requeued, undefined)),
        ),
      bindOwnSend: (claim, providerTurnId, payer, replacing) =>
        Effect.suspend(() => admission.beforeBind).pipe(
          Effect.andThen(Effect.suspend(() => admission.beforePayer)),
          Effect.andThen(dispatch.dispatch.bindOwnSend(claim, providerTurnId, payer, replacing)),
        ),
      failOwn: (claim, error, release) =>
        Effect.suspend(() => admission.beforeFail).pipe(
          Effect.andThen(dispatch.dispatch.failOwn(claim, error, release)),
          Effect.tap(() =>
            error === TURN_DELIVERY_UNCONFIRMED
              ? Effect.suspend(() => admission.afterUnconfirmed)
              : Effect.void,
          ),
        ),
      failTurn: (id, error) =>
        Effect.suspend(() => admission.beforeFail).pipe(
          Effect.flatMap(() =>
            ["queued", "running", "failed"].includes(turns.get(id)?.status ?? "")
              ? Effect.succeed(update(id, { status: "failed", error, endedAt: now() }))
              : Effect.fail(new AgentTurnNotFoundError({ turnId: id })),
          ),
        ),
      failUnconfirmedTurn: (id) =>
        Effect.suspend(() => admission.beforeFail).pipe(
          Effect.map(() => {
            const turn = turns.get(id);
            return turn?.status === "running" && turn.providerTurnId === null
              ? update(id, { status: "failed", error: TURN_DELIVERY_UNCONFIRMED, endedAt: now() })
              : null;
          }),
          Effect.tap(() => Effect.suspend(() => admission.afterUnconfirmed)),
        ),
      completeTurn: (providerTurnId, _session, status, usage, error, unreachable) =>
        admission.beforeComplete.pipe(
          Effect.andThen(
            Effect.sync(() => {
              // As the repo does: only an open turn ends; one that already ended keeps its end.
              const turn = [...turns.values()].find(
                (candidate) =>
                  candidate.providerTurnId === providerTurnId &&
                  (candidate.status === "queued" || candidate.status === "running"),
              );
              return turn === undefined
                ? null
                : update(turn.id, {
                    status,
                    usage,
                    error,
                    unreachable: unreachable ?? null,
                    endedAt: now(),
                  });
            }),
          ),
        ),
      cancelOpenForTurn: (turnId) =>
        Effect.suspend(() => admission.beforeCancel).pipe(
          Effect.orDie,
          Effect.andThen(
            Effect.sync(() => {
              cancelSweeps.push(turnId);
              const turn = turns.get(turnId);
              if (turn !== undefined && turn.status === "queued") {
                update(turnId, { status: "cancelled", endedAt: now() });
              }
            }),
          ),
        ),
      cancelQueuedTurn: (turnId) =>
        Effect.suspend(() => admission.beforeCancel).pipe(
          Effect.orDie,
          Effect.andThen(
            Effect.sync(() => {
              cancelSweeps.push(turnId);
              const turn = turns.get(turnId);
              if (turn === undefined || turn.status !== "queued") return null;
              update(turnId, { status: "cancelled", endedAt: now() });
              return turns.get(turnId) ?? null;
            }),
          ),
        ),
      cancelOpenForProcess: (onProcess) =>
        Effect.suspend(() => admission.beforeCancelForProcess).pipe(
          Effect.andThen(
            Effect.sync(() => {
              for (const turn of turns.values())
                if (
                  turn.processId === onProcess &&
                  (turn.status === "queued" || turn.status === "running")
                )
                  update(turn.id, { status: "cancelled", endedAt: now() });
            }),
          ),
        ),
      requeueQueuedTurns: (from, to) =>
        Effect.sync(() => {
          for (const turn of turns.values())
            if (turn.processId === from && turn.status === "queued")
              update(turn.id, { processId: to });
        }),
    }),
    Layer.succeed(ConversationSteersRepo, {
      ...steerStore.steers,
      recoverSendingSteers: (onProcess) =>
        Effect.suspend(() => admission.beforeRecoverSteers).pipe(
          Effect.andThen(steerStore.steers.recoverSendingSteers(onProcess)),
        ),
      admitTurnSteer: (input) =>
        steerStore.steers.admitTurnSteer(input).pipe(Effect.tap(() => admission.afterSteerAdmit)),
      queueTurnSteer: (id, onProcess, reason) =>
        Effect.suspend(() => admission.beforeSteerQueue).pipe(
          Effect.andThen(steerStore.steers.queueTurnSteer(id, onProcess, reason)),
          Effect.tap(() => Effect.suspend(() => admission.afterSteerQueue)),
        ),
    }),
    Layer.succeed(ConversationTurnsRepo, {
      ...steerStore.turns,
      listTurns: () =>
        Effect.suspend(() => admission.beforeListTurns).pipe(
          Effect.andThen(Effect.sync(() => [...turns.values()])),
        ),
      turnSentAfter: (session, after) =>
        Effect.succeed(
          [...turns.values()].some(
            (turn) => turn.sessionId === session && turn.ordinal > after && turn.startedAt !== null,
          ),
        ),
      byTurnId: (id) => Effect.succeed(turns.get(id) ?? null),
      byLaunchCorrelation: () => Effect.succeed(null),
      byProviderTurnId: (_session, providerTurnId) =>
        Effect.succeed(
          [...turns.values()].find((turn) => turn.providerTurnId === providerTurnId) ?? null,
        ),
      openTurns: () =>
        Effect.succeed(
          [...turns.values()].filter(
            (turn) => turn.status === "queued" || turn.status === "running",
          ),
        ),
      openHarnessTurn: (session, onProcess, providerTurnId, reason, payer, ended) =>
        admission.beforeHarnessTurn.pipe(
          Effect.andThen(
            dispatch.turns.openHarnessTurn(
              session,
              onProcess,
              providerTurnId,
              reason,
              payer,
              ended,
            ),
          ),
        ),
      setTurnPayer: (id, payer) =>
        Effect.suspend(() => admission.beforePayer).pipe(
          Effect.orDie,
          Effect.map(() =>
            update(id, {
              billedUserId: payer.userId,
              billedAccountId: payer.accountId,
              billedAccountName: payer.accountName,
            }),
          ),
        ),
      setTurnMemoryLimit: () => Effect.die("not in test"),
      setTurnIntent: () => Effect.die("not in test"),
      claimTurnLanding: () => Effect.die("not in test"),
      decideTurnLanding: () => Effect.die("not in test"),
      taskActivity: () => Effect.succeed({ running: 0, lastUpdatedAt: null }),
      traceOf: () => Effect.succeed(null),
    }),
    Layer.succeed(ConversationItemsRepo, {
      upsertItem: (input) =>
        Effect.andThen(
          admission.beforeUpsert,
          Effect.sync(() => {
            const item = new AgentItem({
              id: AgentItemId.make(input.providerItemId),
              sessionId: input.sessionId,
              processId: input.processId,
              turnId: input.turnId,
              seq: items.size,
              providerItemId: input.providerItemId,
              kind: input.kind,
              status: input.status,
              title: input.title,
              text: input.text,
              data: input.data,
              createdAt: now(),
              updatedAt: now(),
            });
            items.set(input.providerItemId, item);
            itemWrites.push(input);
            return item;
          }),
        ),
      listItems: () => Effect.succeed([]),
      turnMessages: () => Effect.succeed([]),
      turnItems: () => Effect.succeed([]),
      newestItems: () => Effect.succeed([]),
      inboxTurnFacts: () => Effect.succeed([]),
      firstMessages: () => Effect.succeed([]),
      openingMessages: () => Effect.succeed([]),
      historyWindow: () => Effect.die("not in test"),
      turnsInRange: () => Effect.die("not in test"),
      requestsInRange: () => Effect.die("not in test"),
    }),
    Layer.succeed(ConversationRequestsRepo, {
      openRequest: (input) =>
        admission.beforeRequest.pipe(
          Effect.tap(() => Effect.sync(() => void requestWrites.push(input))),
          Effect.as(
            new AgentRequest({
              ...input,
              id: AgentRequestId.make(input.providerRequestId),
              status: "pending",
              decision: null,
              decidedBy: null,
              answers: null,
              createdAt: now(),
              decidedAt: null,
            }),
          ),
        ),
      byRequestId: () => Effect.succeed(null),
      listRequests: () => Effect.succeed([]),
      hasPendingRequests: () => Effect.succeed(false),
      oldestPendingRequests: () => Effect.succeed([]),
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
    Layer.succeed(ConversationProtocolStateRepo, {
      ...steerStore.protocolState,
      recordProtocolControl: (id, control) =>
        admission.journalFailure
          ? Effect.fail(
              new AgentControlJournalError({ message: "journal unavailable", cause: null }),
            )
          : steerStore.protocolState.recordProtocolControl(id, control),
      protocolCursor: () => Effect.succeed({ nextSequence: 0n }),
      saveProtocolCursor: () => Effect.void,
    }),
  );
  return {
    layer,
    turns,
    items,
    itemWrites,
    requestWrites,
    seed,
    admission,
    steerStore,
    requeued,
    cancelSweeps,
  };
};

const processesLayer = (rows: ReadonlyArray<SessionProcess> = [agentProcess]) =>
  Layer.mergeAll(
    Layer.succeed(SessionProcessesRepo, {
      create: () => Effect.die("not in test"),
      byId: (id) => Effect.succeed(rows.find((row) => row.id === id) ?? null),
      launchOf: () => Effect.succeed(null),
      byLaunchCorrelation: () => Effect.succeed(null),
      listForSession: () => Effect.succeed(rows),
      listForSessions: () => Effect.succeed(rows),
      listForService: () => Effect.succeed([]),
      listLiveForWorkspace: () => Effect.succeed([]),
      existsForWorkspace: () => Effect.succeed(false),
      listLive: () => Effect.succeed([]),
      listRecentServices: () => Effect.succeed([]),
      setStatus: () => Effect.void,
      setLabel: () => Effect.void,
      markExited: () => Effect.die("not in test"),
      reapLiveForWorkspace: () => Effect.succeed([]),
    }),
    Layer.succeed(SessionProcessObservationsRepo, {
      setProviderSessionId: () => Effect.void,
      markFirstOutput: () => Effect.succeed(false),
      markReached: () => Effect.void,
      reached: () => Effect.succeed(false),
      setHostPort: () => Effect.void,
      setSealantSessionId: () => Effect.void,
      claimProviderSessionId: () => Effect.die("not in test"),
      setWaiting: () => Effect.die("not in test"),
    }),
  );

/** Only setProviderSessionId is reachable from the host; everything else dies loudly. */
const sessionsLayer = Layer.mergeAll(
  Layer.succeed(SessionsRepo, {
    create: () => Effect.die("not in test"),
    byId: () => Effect.die("not in test"),
    viewById: () => Effect.die("not in test"),
    setSharedControl: () => Effect.die("not in test"),
    setLabel: () => Effect.void,
    setLabelIfUnset: () => Effect.succeed(false),
    setRequestedPlacement: () => Effect.void,
    remove: () => Effect.die("not in test"),
    requestRemoval: () => Effect.void,
    listRemovalRequested: () => Effect.succeed([]),
  }),
  Layer.succeed(SessionListsRepo, {
    listForProject: () => Effect.succeed([]),
    listForInbox: () => Effect.succeed([]),
    listForWorktree: () => Effect.succeed([]),
    listActive: () => Effect.succeed([]),
    liveMarkNow: () => Effect.succeed(0),
    listActiveView: () => Effect.succeed([]),
    listForProjectView: () => Effect.die("not in test"),
    listUnsettled: () => Effect.succeed([]),
    listUnsettledForOwner: () => Effect.succeed([]),
    countUnsettledForOrganization: () => Effect.succeed(0),
    recentOwnersForProject: () => Effect.succeed([]),
    listRecentlySettled: () => Effect.succeed([]),
    listSettledUnclassified: () => Effect.succeed([]),
  }),
  Layer.succeed(SessionLaunchRecordsRepo, {
    ...sessionLaunchLogMemory(),
    setSealantIds: () => Effect.die("not in test"),
    recordWorkspaceTtlRenewal: () => Effect.void,
    recordWorkspaceTtlRenewalFailure: () => Effect.void,
    setSealantSessionId: () => Effect.void,
    setWorkspaceImage: () => Effect.void,
    setDotfiles: () => Effect.void,
    setBoatKey: () => Effect.void,
    setProviderSessionId: () => Effect.void,
    setReferenceMounts: () => Effect.void,
    setExtraMounts: () => Effect.void,
    nativeIngestCursor: () => Effect.succeed(null),
    setNativeIngestCursor: () => Effect.void,
    setMode: () => Effect.void,
    setHarness: () => Effect.void,
    setLaunchOptions: () => Effect.void,
    setExecutorStartedAt: () => Effect.void,
  }),
  Layer.succeed(SessionLifecycleRepo, {
    setHasTranscript: () => Effect.die("not in test"),
    setStatus: () => Effect.succeed(true),
    saveLastSeenSequence: () => Effect.void,
    notifyProgress: () => Effect.void,
    settle: () => Effect.die("not in test"),
    reopen: () => Effect.succeed(false),
    claimIdleStop: () => Effect.succeed(false),
    releaseIdleStop: () => Effect.void,
    setStopSummary: () => Effect.void,
    touchTerminal: () => Effect.void,
    terminalActivity: () => Effect.succeed(new Map()),
    setSummary: () => Effect.void,
    noteMemoryKills: () => Effect.succeed(false),
    restate: () => Effect.void,
  }),
  Layer.succeed(SessionCaptureObservationsRepo, {
    recordCaptureObservation: () => Effect.void,
    recordCaptureSaved: () => Effect.void,
    captureSavedOf: () => Effect.succeed(null),
    recordCaptureUnsaved: () => Effect.void,
    captureUnsavedOf: () => Effect.succeed(null),
    captureObservedPositionOf: () => Effect.succeed(null),
    markCaptureNotSaved: () => Effect.succeed(false),
  }),
  Layer.succeed(SessionCaptureDrainsRepo, {
    beginCaptureDrain: () => Effect.void,
    planRelaunch: () => Effect.succeed("written"),
    swapRelaunch: () => Effect.succeed("written"),
    clearRelaunch: () => Effect.void,
    stopCaptureDrain: () => Effect.void,
    relaunchOf: () => Effect.succeed(null),
    markFinalFlush: () => Effect.void,
    finalFlushedWorkspace: () => Effect.succeed(null),
    recordCaptureDrainProgress: () => Effect.void,
    endCaptureDrain: () => Effect.void,
    listCaptureDrains: () => Effect.succeed([]),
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
    recordAcceptedWorkspace: () => Effect.void,
    recordExecutorResource: () => Effect.void,
    recordExecutorCreate: () => Effect.void,
    clearExecutorCreate: () => Effect.void,
    clearFencedExecutor: () => Effect.void,
    executorCreateOf: () => Effect.succeed(null),
    listExecutorCreates: () => Effect.succeed([]),
    executorResourceOf: () => Effect.succeed(null),
    executorLaunchOf: () => Effect.succeed(null),
    executorSessionOf: () => Effect.succeed(null),
    launchersOf: () => Effect.succeed(new Map()),
    executorAccessOf: () => Effect.succeed(null),
  }),
);

/** A Claude Code on the far side of a pipe: records what Mend sends, says what the test pushes. */
const makeClaudePipe = () => {
  const pending: Array<{
    sequence: bigint;
    data: Uint8Array;
    consumed: Deferred.Deferred<void>;
  }> = [];
  let notify: (() => void) | null = null;
  let sequence = 0n;
  const sent: Array<string> = [];
  const outputEnded = Effect.runSync(Deferred.make<void>());
  let refuseNextTurn = false;
  let holdModeReplies = false;
  const modeReplies: Array<unknown> = [];
  const pushRaw = (text: string) => {
    const consumed = Effect.runSync(Deferred.make<void>());
    pending.push({ sequence: sequence++, data: new TextEncoder().encode(text), consumed });
    notify?.();
    return Deferred.await(consumed);
  };
  const push = (value: unknown) => pushRaw(`${JSON.stringify(value)}\n`);
  const pipe: InteractiveSession = {
    id: "sealant-session-1",
    workspaceId: "ws-1",
    runId: "run-1",
    mode: "pipe",
    send: (input) => {
      const text = typeof input === "string" ? input : new TextDecoder().decode(input);
      if (refuseNextTurn && text.includes('"type":"user"')) {
        refuseNextTurn = false;
        return Promise.reject(new Error("pipe write failed"));
      }
      sent.push(text);
      const frame = Schema.decodeUnknownSync(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          request_id: Schema.optional(Schema.String),
          request: Schema.optional(Schema.Struct({ subtype: Schema.String })),
        }),
      )(JSON.parse(text));
      if (frame.type === "control_request" && frame.request?.subtype === "set_permission_mode") {
        const reply = {
          type: "control_response",
          response: { subtype: "success", request_id: frame.request_id },
        };
        if (holdModeReplies) modeReplies.push(reply);
        else push(reply);
      }
      return Promise.resolve();
    },
    output: (options) => {
      const signal = options?.signal;
      return (async function* () {
        try {
          for (;;) {
            if (signal?.aborted === true) return;
            const next = pending.shift();
            if (next !== undefined) {
              yield next;
              Effect.runSync(Deferred.succeed(next.consumed, undefined));
              continue;
            }
            await new Promise<void>((resolve) => {
              notify = resolve;
              if (pending.length > 0) resolve();
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            notify = null;
          }
        } finally {
          Effect.runSync(Deferred.succeed(outputEnded, undefined));
        }
      })();
    },
    resize: () => Promise.reject(new Error("pipe sessions have no terminal")),
    signal: () => Promise.resolve(),
    status: () => Promise.reject(new Error("not in test")),
    close: () => Promise.resolve(),
    attach: () => Promise.reject(new Error("not in test")),
  };
  return {
    pipe,
    push,
    pushRaw,
    sent,
    outputEnded: Deferred.await(outputEnded),
    holdModeReplies: () => {
      holdModeReplies = true;
    },
    releaseModeReplies: () => {
      holdModeReplies = false;
      for (const reply of modeReplies.splice(0)) push(reply);
    },
    refuseNextTurn: () => {
      refuseNextTurn = true;
    },
    /** The journal no longer holds the next `count` records: output resumes past them. */
    skipRecords: (count: bigint) => {
      sequence += count;
    },
  };
};

/** A turn of the process as stored before the restart. */
const storedTurn = (
  world: ReturnType<typeof makeConversationWorld>,
  providerTurnId: string,
  status: "running" | "completed",
) => {
  const row = world.seed(providerTurnId);
  const startedAt = new Date(Date.now() - 60_000 + row.ordinal * 1_000);
  const turn = new AgentTurn({
    ...row,
    status,
    providerTurnId,
    startedAt,
    endedAt: status === "completed" ? startedAt : null,
  });
  world.turns.set(row.id, turn);
  return turn;
};

/** One Claude text delta, as the line it prints. */
const claudeTextDelta = (text: string) =>
  JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  });

const hostLayer = (
  conversation: Layer.Layer<ConversationRepos>,
  rows?: ReadonlyArray<SessionProcess>,
) =>
  // The open host, so a test that reads the session scope registry holds the host's own.
  Layer.mergeAll(ProtocolHost.layerNoDeps, ProtocolTurns.layerNoDeps).pipe(
    Layer.provide(
      Layer.mock(McpAppsRepo, {
        contextForSession: () => Effect.succeed([]),
        byItem: () => Effect.succeed(null),
      }),
    ),
    Layer.provideMerge(conversation),
    Layer.provideMerge(SessionScopeRegistry.layer),
    Layer.provide(processesLayer(rows)),
    Layer.provide(sessionsLayer),
  );

const nativeCompleted = (status: string) => ({
  method: "turn/completed",
  params: { threadId: "thread-1", turn: { id: "native", status } },
});

/** Codex's record of two turns it ran and answered before a restart: six output records. */
const earlierTurns = (peer: ReturnType<typeof makePipe>) => {
  for (const id of ["turn-a", "turn-b"]) {
    peer.push({ method: "turn/started", params: { threadId: "thread-1", turn: { id } } });
    peer.push({
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: id,
        item: { id: `msg-${id}`, type: "agentMessage", text: "done" },
      },
    });
    peer.push({
      method: "turn/completed",
      params: { threadId: "thread-1", turn: { id, status: "completed" } },
    });
  }
};
/**
 * One turn of Node's event loop: the microtasks, Effect's scheduler and the fake peer's promises
 * all run, and no time is waited for.
 */
const eventLoopTurn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
/**
 * Runs everything the test set going until it waits on the test clock, a `Deferred` or the peer.
 * The host, the peer and storage are all in memory here, so a bounded run of event-loop turns gets
 * there without waiting on wall-clock time. It stands where a test asserts that something did not
 * happen, or lets the host's fibers reach their sleep before the test clock moves.
 */
const settled = Effect.gen(function* () {
  for (let turn = 0; turn < 64; turn += 1) yield* eventLoopTurn;
});
/** Waits, an event-loop turn at a time, until `predicate` holds; fails after 5 seconds. */
const waitUntil = (predicate: () => boolean) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 5_000;
    while (!predicate()) {
      if (Date.now() > deadline) return expect.fail("condition never became true");
      yield* eventLoopTurn;
    }
  });

const codexTurnError = (message: string, willRetry: boolean, info: object) => ({
  method: "error",
  params: {
    threadId: "thread-1",
    turnId: "native",
    willRetry,
    error: { message, codexErrorInfo: info, additionalDetails: null, misalignment: null },
  },
});
const turnWith = (world: ReturnType<typeof makeConversationWorld>, words: string) =>
  [...world.turns.values()].find((turn) => turn.input === words);
const turnStarts = (peer: ReturnType<typeof makePipe>) =>
  peer.written.filter((frame) => frame.method === "turn/start").length;
/** The words of each turn/start Mend wrote, in order. */
const startedTexts = (peer: ReturnType<typeof makePipe>) =>
  peer.written
    .filter((frame) => frame.method === "turn/start")
    .map((frame) => frame.params?.input?.[0]?.text);
const startsWith = (peer: ReturnType<typeof makePipe>, words: string) =>
  peer.written.filter(
    (frame) => frame.method === "turn/start" && frame.params?.input?.[0]?.text === words,
  ).length;
const userFrames = (peer: ReturnType<typeof makeClaudePipe>) =>
  peer.sent.filter((line) => line.includes('"type":"user"'));
/** `effect` the first time it runs, nothing after: one failed database call. */
const once = <E>(effect: Effect.Effect<void, E>): Effect.Effect<void, E> => {
  let ran = false;
  return Effect.suspend(() => {
    if (ran) return Effect.void;
    ran = true;
    return effect;
  });
};

const attachCodexOn = (host: HostAndTurns, pipe: ProtocolPipe) =>
  host.attach({
    process: agentProcess,
    pipe,
    cwd: "/workspace/repo",
    permissionMode: "bypass",
    launchedWithLoginOf: "owner-1",
    hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
  });

const attachCodex = (host: HostAndTurns, pipe: InteractiveSession) =>
  attachCodexOn(host, pipeOf(pipe));

/**
 * The peer's pipe whose first attachment fails with `failure` once `cut` is done. Each later
 * attach succeeds, or, with `refused`, fails as sealant refusing it would.
 */

const cutPipe = (
  peer: ReturnType<typeof makePipe>,
  failure: SessionAttachError,
  options: { readonly refused?: boolean; readonly status?: Effect.Effect<PipeStatus> } = {},
) => {
  const cut = Deferred.makeUnsafe<void>();
  const attachments: PipeAttachments = { opened: 0, released: 0, from: [] };
  const hungUp = { count: 0 };
  const base = pipeOf(peer.pipe, attachments, undefined, options.status);
  const pipe: ProtocolPipe = {
    ...base,
    close: Effect.sync(() => {
      hungUp.count += 1;
    }),
    attach: (from) =>
      Effect.suspend(() =>
        attachments.opened === 0
          ? Effect.map(base.attach(from), (attached) => ({
              ...attached,
              output: attached.output.pipe(
                Stream.merge(
                  Stream.fromEffect(Deferred.await(cut)).pipe(
                    Stream.flatMap(() => Stream.fail(failure)),
                  ),
                ),
              ),
            }))
          : options.refused === true
            ? Effect.fail(
                new SessionAttachError({
                  sessionId: peer.pipe.id,
                  message: `Could not attach to session ${peer.pipe.id}.`,
                }),
              )
            : base.attach(from),
      ),
  };
  return { pipe, cut, attachments, hungUp };
};

const autonomousStarted = {
  method: "turn/started",
  params: { threadId: "thread-1", turn: { id: "autonomous" } },
};
const autonomousCompleted = {
  method: "turn/completed",
  params: { threadId: "thread-1", turn: { id: "autonomous", status: "completed" } },
};
const autonomousEnded = (world: ReturnType<typeof makeConversationWorld>) => () =>
  [...world.turns.values()].some(
    (turn) => turn.providerTurnId === "autonomous" && turn.status === "completed",
  );

const historyCandidate = {
  operationId: "rollback",
  key: "revision",
  actorId: "user-1",
  sourceProviderSessionId: "source-thread",
};
const publication = {
  ...historyCandidate,
  sessionId: agentProcess.sessionId,
  providerSessionId: "thread-1",
};

it.effect("holds a rollback candidate without publishing readiness or dispatching a prompt", () => {
  const world = makeConversationWorld();
  const queued = world.seed("must stay unsent");
  const peer = makePipe(["native-turn"]);
  let readiness = 0;
  return Effect.gen(function* () {
    const host = yield* hostAndTurns;
    yield* host.attach({
      process: agentProcess,
      pipe: pipeOf(peer.pipe),
      cwd: "/workspace/repo",
      permissionMode: "bypass",
      launchedWithLoginOf: "user-1",
      historyCandidate,
      hooks: {
        onRequestChanged: () => Effect.void,
        onTurnCompleted: () => Effect.void,
        onSessionReady: () =>
          Effect.sync(() => {
            readiness++;
          }),
      },
    });
    expect(turnStarts(peer)).toBe(0);
    expect(world.turns.get(queued.id)?.status).toBe("queued");
    expect(readiness).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
});

it.effect("refuses a native replacement that reuses its source identity without dispatch", () => {
  const world = makeConversationWorld();
  const peer = makePipe(["must-not-send"]);
  return Effect.gen(function* () {
    const host = yield* hostAndTurns;
    const result = yield* (
      host
        .prepareHistoryReplacement?.({
          process: agentProcess,
          pipe: pipeOf(peer.pipe),
          cwd: "/workspace/repo",
          permissionMode: "bypass",
          launchedWithLoginOf: "user-1",
          historyCandidate: { ...historyCandidate, sourceProviderSessionId: "thread-1" },
          hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
        })
        .pipe(Effect.result) ?? Effect.die("Missing history host")
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { message: expect.stringContaining("distinct") },
    });
    expect(turnStarts(peer)).toBe(0);
    expect(yield* host.has(agentProcess.id)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
});

it.effect("refuses a different candidate identity before committing rollback publication", () => {
  const world = makeConversationWorld();
  const peer = makePipe(["native-turn"]);
  let committed = false;
  return Effect.gen(function* () {
    const host = yield* hostAndTurns;
    yield* host.attach({
      process: agentProcess,
      pipe: pipeOf(peer.pipe),
      cwd: "/workspace/repo",
      permissionMode: "bypass",
      launchedWithLoginOf: "user-1",
      historyCandidate,
      hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
    });
    if (host.publishHistoryReplacement === undefined) return expect.fail("history host missing");
    const result = yield* host
      .publishHistoryReplacement(
        agentProcess.id,
        { ...publication, providerSessionId: "wrong-native" },
        Effect.sync(() => {
          committed = true;
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new RollbackRefusedError({
                code: "recovery_required",
                message: "test commit failure",
              }),
            ),
          ),
        ),
      )
      .pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect(committed).toBe(false);
    expect(turnStarts(peer)).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
});

it.effect("retains a stopped verified candidate without reopening its dispatch gate", () => {
  const world = makeConversationWorld();
  const peer = makePipe(["native-turn"]);
  return Effect.gen(function* () {
    const host = yield* hostAndTurns;
    yield* host.attach({
      process: agentProcess,
      pipe: pipeOf(peer.pipe),
      cwd: "/workspace/repo",
      permissionMode: "bypass",
      launchedWithLoginOf: "user-1",
      historyCandidate,
      hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
    });
    yield* (
      host.stopHistoryReplacement?.(agentProcess.id, Effect.succeed(true)) ??
        host.detach(agentProcess.id)
    );
    expect(yield* host.has(agentProcess.id)).toBe(false);
    let commitObserved = false;
    for (const wrong of [
      { ...publication, operationId: "another-operation" },
      { ...publication, key: "another-revision" },
      { ...publication, actorId: "another-person" },
      { ...publication, sessionId: SessionId.make("another-session") },
    ]) {
      const refused = yield* (
        host
          .publishHistoryReplacement?.(
            agentProcess.id,
            wrong,
            Effect.sync(() => {
              commitObserved = true;
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new RollbackRefusedError({
                    code: "recovery_required",
                    message: "must not commit",
                  }),
                ),
              ),
            ),
          )
          .pipe(Effect.result) ?? Effect.succeed(null)
      );
      expect(refused?._tag).toBe("Failure");
      expect(commitObserved).toBe(false);
    }
    const result = yield* (
      host
        .publishHistoryReplacement?.(
          agentProcess.id,
          publication,
          Effect.sync(() => {
            commitObserved = true;
          }).pipe(
            Effect.andThen(
              Effect.fail(
                new RollbackRefusedError({
                  code: "recovery_required",
                  message: "publication held by test",
                }),
              ),
            ),
          ),
        )
        .pipe(Effect.result) ?? Effect.succeed(null)
    );
    expect(result?._tag).toBe("Failure");
    expect(commitObserved).toBe(true);
    expect(turnStarts(peer)).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
});

it.effect(
  "keeps a candidate hosted while its Stop runs, and after a Stop that did not end it",
  () => {
    const world = makeConversationWorld();
    const peer = makePipe(["native-turn"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* host.attach({
        process: agentProcess,
        pipe: pipeOf(peer.pipe),
        cwd: "/workspace/repo",
        permissionMode: "bypass",
        launchedWithLoginOf: "user-1",
        historyCandidate,
        hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
      });
      // The platform would not close it: the candidate still runs, and the host still manages it.
      let hostedDuringStop: boolean | null = null;
      const refused = yield* (
        host
          .stopHistoryReplacement?.(
            agentProcess.id,
            host.has(agentProcess.id).pipe(
              Effect.tap((hosted) =>
                Effect.sync(() => {
                  hostedDuringStop = hosted;
                }),
              ),
              Effect.as(false),
            ),
          )
          .pipe(Effect.result) ?? Effect.succeed(null)
      );
      expect(refused?._tag).toBe("Failure");
      expect(hostedDuringStop).toBe(true);
      expect(yield* host.has(agentProcess.id)).toBe(true);
      // A Stop that observed it end detaches it.
      yield* host.stopHistoryReplacement?.(agentProcess.id, Effect.succeed(true)) ?? Effect.void;
      expect(yield* host.has(agentProcess.id)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  },
);

it.effect("detaches a process only once the stop it is given ended it", () => {
  const world = makeConversationWorld();
  const peer = makePipe(["native-turn"]);
  return Effect.gen(function* () {
    const host = yield* hostAndTurns;
    yield* host.attach({
      process: agentProcess,
      pipe: pipeOf(peer.pipe),
      cwd: "/workspace/repo",
      permissionMode: "bypass",
      launchedWithLoginOf: "user-1",
      hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
    });
    const refusedClose = yield* host.detachAfter(
      agentProcess.id,
      Effect.succeed(false),
      (closed) => closed,
    );
    expect(refusedClose).toBe(false);
    expect(yield* host.has(agentProcess.id)).toBe(true);
    const failedClose = yield* Effect.exit(
      host.detachAfter(agentProcess.id, Effect.fail("unreachable"), () => true),
    );
    expect(failedClose._tag).toBe("Failure");
    expect(yield* host.has(agentProcess.id)).toBe(true);
    yield* host.detachAfter(agentProcess.id, Effect.succeed(true), (closed) => closed);
    expect(yield* host.has(agentProcess.id)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
});

it.effect("seals the origin before dispatching the first queued prompt", () => {
  const world = makeConversationWorld();
  world.seed("first prompt");
  const peer = makePipe(["first-native"]);
  let sealed = false;
  return Effect.gen(function* () {
    const host = yield* hostAndTurns;
    yield* host.attach({
      process: agentProcess,
      pipe: pipeOf(peer.pipe),
      cwd: "/workspace/repo",
      permissionMode: "bypass",
      launchedWithLoginOf: "user-1",
      hooks: {
        onRequestChanged: () => Effect.void,
        onTurnCompleted: () => Effect.void,
        beforeDispatch: () =>
          Effect.sync(() => {
            expect(turnStarts(peer)).toBe(0);
            sealed = true;
          }),
      },
    });
    expect(sealed).toBe(true);
    expect(turnStarts(peer)).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
});

/** The turn end Codex 0.160.1 sends when its provider's endpoint does not answer. */
const connectionFailed = (id: string) => ({
  method: "turn/completed",
  params: {
    threadId: "thread-1",
    turn: {
      id,
      status: "failed",
      error: {
        message: "Connection failed: error sending request",
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } },
      },
    },
  },
});

describe("a turn on a login with an endpoint that could not connect", () => {
  const endpointKey: PlacedLogin = {
    kind: "api-key",
    suffix: "a1b2",
    baseUrl: Schema.decodeSync(EndpointUrl)("http://gateway.internal:8080/v1"),
  };

  for (const [login, recorded] of [
    [endpointKey, "connection-failed"],
    [{ kind: "api-key", suffix: "a1b2" }, null],
    [{ kind: "subscription" }, null],
    [undefined, null],
  ] as const)
    it.effect(
      `records ${recorded ?? "no cause"} for ${login === undefined ? "an unknown login" : login.kind === "subscription" ? "a subscription" : "baseUrl" in login ? "a key with an endpoint" : "a key without one"}`,
      () => {
        const world = makeConversationWorld();
        world.seed("say pong");
        const peer = makePipe(["native"]);
        return Effect.gen(function* () {
          const host = yield* hostAndTurns;
          yield* host.attach({
            process: agentProcess,
            pipe: pipeOf(peer.pipe),
            cwd: "/workspace/repo",
            permissionMode: "bypass",
            launchedWithLoginOf: "user-1",
            hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
            login,
          });
          peer.push(connectionFailed("native"));
          yield* waitUntil(() => turnWith(world, "say pong")?.status === "failed");
          expect(turnWith(world, "say pong")).toMatchObject({
            error: "Connection failed: error sending request",
            unreachable: recorded,
          });
          yield* host.detach(processId);
        }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
      },
    );

  it.effect("records a refused turn's error without its endpoint's URL or host", () => {
    const world = makeConversationWorld();
    world.seed("say pong");
    const peer = makePipe(["native"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* host.attach({
        process: agentProcess,
        pipe: pipeOf(peer.pipe),
        cwd: "/workspace/repo",
        permissionMode: "bypass",
        launchedWithLoginOf: "user-1",
        hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
        login: endpointKey,
      });
      peer.push({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "native",
            status: "failed",
            error: {
              message:
                "unexpected status 403 Forbidden: denied, url: http://gateway.internal:8080/v1/responses",
            },
          },
        },
      });
      yield* waitUntil(() => turnWith(world, "say pong")?.status === "failed");
      const error = turnWith(world, "say pong")?.error ?? "";
      expect(error).toContain("unexpected status 403 Forbidden");
      expect(error).not.toContain("gateway.internal");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  // Ordinary use: Codex starts a sub-agent and ends its turn; the agent finishes a minute later.
  it.effect(
    "records a Codex sub-agent's end after its parent's turn, and no other late item",
    () => {
      const world = makeConversationWorld();
      world.seed("start one agent");
      const peer = makePipe(["native"]);
      const completed = (item: Readonly<Record<string, unknown>>) =>
        peer.push({
          method: "item/completed",
          params: { threadId: "thread-1", turnId: "native", item },
        });
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* host.attach({
          process: agentProcess,
          pipe: pipeOf(peer.pipe),
          cwd: "/workspace/repo",
          permissionMode: "bypass",
          launchedWithLoginOf: "user-1",
          hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
        });
        completed(subAgentActivity("call-spawn", "started"));
        peer.push({
          method: "turn/completed",
          params: { threadId: "thread-1", turn: { id: "native", status: "completed" } },
        });
        yield* waitUntil(() => turnWith(world, "start one agent")?.status === "completed");
        completed({ type: "agentMessage", id: "late-message", text: "late" });
        completed(subAgentActivity("subagent-completed-1", "completed"));
        yield* waitUntil(() => world.itemWrites.length === 2);
        expect(world.itemWrites.map((write) => write.providerItemId)).toEqual([
          "call-spawn",
          "subagent-completed-1",
        ]);
        expect(turnWith(world, "start one agent")?.status).toBe("completed");
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.effect("fails a Codex turn that could not reach its endpoint, and says why", () => {
    const world = makeConversationWorld();
    world.seed("say pong");
    const peer = makePipe(["native"]);
    const refused = { httpConnectionFailed: { httpStatusCode: null } };
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* host.attach({
        process: agentProcess,
        pipe: pipeOf(peer.pipe),
        cwd: "/workspace/repo",
        permissionMode: "bypass",
        launchedWithLoginOf: "user-1",
        hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
        login: endpointKey,
      });
      for (const attempt of [1, 2, 3, 4, 5]) {
        peer.push(
          codexTurnError(`Reconnecting... ${attempt}/5`, true, {
            responseStreamDisconnected: { httpStatusCode: null },
          }),
        );
      }
      peer.push(codexTurnError("Connection failed: error sending request", false, refused));
      peer.push({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "native",
            items: [],
            status: "failed",
            error: {
              message: "Connection failed: error sending request",
              codexErrorInfo: refused,
              additionalDetails: null,
            },
          },
        },
      });
      yield* waitUntil(() =>
        ["failed", "completed", "cancelled"].includes(turnWith(world, "say pong")?.status ?? ""),
      );
      expect(turnWith(world, "say pong")).toMatchObject({
        status: "failed",
        error: "Connection failed: error sending request",
        unreachable: "connection-failed",
      });
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });
});

describe.each(["turn", "message"] as const)("ProtocolHost through %s", (via) => {
  /** Through a message, a retry reads its key first, as the engine does. */
  const sendSteer = (
    host: HostAndTurns,
    input: SteerTurnInput,
  ): Effect.Effect<
    AgentTurnSteer,
    MessageSendError | TurnSteerError,
    ConversationAdmissionsRepo | ConversationDispatchRepo
  > =>
    via === "turn"
      ? host.steerTurn(input)
      : Effect.gen(function* () {
          const message = {
            sessionId,
            sender: input.sender,
            input: MessageInput.make(input.input),
            clientMessageId:
              input.clientSteerId == null
                ? null
                : ClientMessageId.make(input.clientSteerId.toLowerCase()),
            intent: "default" as const,
          };
          const result =
            (yield* (yield* ConversationAdmissionsRepo).messageByClientId(message)) ??
            (yield* host.sendMessage(message, { _tag: "Steer", turnId: input.turnId }));
          if (result._tag !== "Steer") return yield* Effect.die("expected steer");
          return result.steer;
        });
  for (const runsAs of [null, "user-1"])
    it.effect(
      `automatically restores Claude defaults in a ${runsAs === null ? "shared" : "person"} workspace on the same login and conversation`,
      () => {
        const world = makeConversationWorld();
        const queued = world.seed("restore defaults");
        const selection = {
          harness: "claude",
          model: "chosen",
          effort: null,
          interactionMode: "default",
        } as const;
        world.turns.set(queued.id, new AgentTurn({ ...queued, selection }));
        const peer = makeClaudePipe();
        const next = makeClaudePipe();
        const replaced = Effect.runSync(Deferred.make<void>());
        const previous = new SessionProcess({
          ...agentProcess,
          harness: "claude",
          providerSessionId: "native",
          runsAs,
        });
        const successor = new SessionProcess({
          ...previous,
          id: SessionProcessId.make("process-2"),
        });
        return Effect.gen(function* () {
          const host = yield* hostAndTurns;
          yield* host.attach({
            process: previous,
            pipe: pipeOf(peer.pipe),
            cwd: "/repo",
            permissionMode: "ask",
            model: "chosen",
            effort: "high",
            runsAs,
            launchedWithLoginOf: "user-1",
            hooks: {
              onRequestChanged: () => Effect.void,
              onTurnCompleted: () => Effect.void,
              replaceSelection: (sender, _turn, check) =>
                Effect.gen(function* () {
                  expect(sender).toBe("user-1");
                  expect(check.selection).toEqual(selection);
                  expect(yield* check.stillQuiescent).toBe(true);
                  yield* host.detachForHandOver(previous.id);
                  yield* host.attach({
                    process: successor,
                    pipe: pipeOf(next.pipe),
                    cwd: "/repo",
                    permissionMode: "ask",
                    model: "chosen",
                    runsAs,
                    launchedWithLoginOf: "user-1",
                    hooks: {
                      onRequestChanged: () => Effect.void,
                      onTurnCompleted: () => Effect.void,
                    },
                  });
                  yield* Deferred.succeed(replaced, undefined);
                }),
            },
          });
          yield* TestClock.adjust("50 millis");
          yield* Deferred.await(replaced);
          expect(userFrames(peer)).toHaveLength(0);
          expect(userFrames(next)).toHaveLength(1);
          expect(world.turns.get(queued.id)).toMatchObject({
            status: "running",
            selection,
            billedUserId: "user-1",
          });
        }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer, [previous, successor])));
      },
    );

  it.effect("keeps dispatching queued turns past a rejected one", () => {
    const world = makeConversationWorld();
    const first = world.seed("first");
    const second = world.seed("second");
    const { pipe } = makePipe([{ error: "model unavailable" }, "turn-accepted"]);
    const completed: string[] = [];
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* host.attach({
        process: agentProcess,
        pipe: pipeOf(pipe),
        cwd: "/workspace/repo",
        permissionMode: "bypass",
        launchedWithLoginOf: "owner-1",
        hooks: {
          onRequestChanged: () => Effect.void,
          onTurnCompleted: (turn) => Effect.sync(() => void completed.push(turn.id)),
        },
      });
      yield* waitUntil(() => world.turns.get(second.id)?.providerTurnId === "turn-accepted");
      expect(world.turns.get(first.id)?.status).toBe("failed");
      expect(world.turns.get(first.id)?.error).toContain("model unavailable");
      expect(world.turns.get(second.id)?.status).toBe("running");
      expect(completed).toEqual([first.id]);
      expect(world.turns.get(second.id)).toMatchObject({
        author: "user-1",
        billedUserId: "owner-1",
        billedAccountId: null,
        billedAccountName: null,
      });
      expect(world.turns.get(first.id)?.billedUserId).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  /** A new turn with these words, through a turn or a message: a message's explanation. */
  const submit = (host: HostAndTurns, words: string) =>
    via === "turn"
      ? host.submitTurn(sessionId, words, "user-1").pipe(Effect.as(null))
      : host
          .sendMessage(
            {
              sessionId,
              sender: "user-1",
              input: MessageInput.make(words),
              clientMessageId: null,
              intent: "queue",
            },
            { _tag: "Turn", reason: "queue-requested" },
          )
          .pipe(Effect.map((receipt) => receipt.explanation));

  /** Attaches Codex with a turn's end that takes as long as `sealed` stays open (its checkpoint). */
  const attachSealing = (
    host: HostAndTurns,
    pipe: InteractiveSession,
    ended: Array<string>,
    sealed: Deferred.Deferred<void>,
  ) =>
    host.attach({
      process: agentProcess,
      pipe: pipeOf(pipe),
      cwd: "/workspace/repo",
      permissionMode: "bypass",
      launchedWithLoginOf: "owner-1",
      hooks: {
        onRequestChanged: () => Effect.void,
        onTurnCompleted: (turn) =>
          Effect.sync(() => void ended.push(turn.id)).pipe(Effect.andThen(Deferred.await(sealed))),
      },
    });

  it.effect(
    "sends a message that comes as a turn ends once that turn's checkpoint is taken",
    () => {
      const world = makeConversationWorld();
      const first = world.seed("first");
      const peer = makePipe(["native", "next"]);
      const sealed = Effect.runSync(Deferred.make<void>());
      const ended: Array<string> = [];
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachSealing(host, peer.pipe, ended, sealed);
        yield* waitUntil(() => world.turns.get(first.id)?.providerTurnId === "native");
        peer.push(nativeCompleted("completed"));
        yield* waitUntil(() => ended.length === 1);
        expect(world.turns.get(first.id)?.status).toBe("completed");
        // The turn reads ended while its checkpoint is still being taken: the person sends again.
        const second = yield* submit(host, "second").pipe(Effect.exit, Effect.forkChild);
        yield* waitUntil(() => turnWith(world, "second") !== undefined);
        yield* settled;
        expect(turnWith(world, "second")?.status).toBe("queued");
        expect(startedTexts(peer)).toEqual(["first"]);
        yield* Deferred.succeed(sealed, undefined);
        yield* waitUntil(() => turnStarts(peer) === 2);
        expect(startedTexts(peer)).toEqual(["first", "second"]);
        yield* Fiber.join(second);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.effect("sends the next message anyway once a turn's checkpoint takes too long", () => {
    const world = makeConversationWorld();
    const first = world.seed("first");
    const peer = makePipe(["native", "next"]);
    const sealed = Effect.runSync(Deferred.make<void>());
    const ended: Array<string> = [];
    const second = () => turnWith(world, "second");
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachSealing(host, peer.pipe, ended, sealed);
      yield* waitUntil(() => world.turns.get(first.id)?.providerTurnId === "native");
      peer.push(nativeCompleted("completed"));
      yield* waitUntil(() => ended.length === 1);
      const sending = yield* submit(host, "second").pipe(Effect.exit, Effect.forkChild);
      yield* waitUntil(() => second() !== undefined);
      yield* TestClock.adjust("9 seconds");
      yield* settled;
      expect(second()?.status).toBe("queued");
      // Past the bound the send goes ahead while the checkpoint is still being taken. (The
      // clock moves on its own fiber: what it frees runs in real time.)
      yield* TestClock.adjust("1 second").pipe(Effect.forkChild);
      yield* waitUntil(() => second()?.status === "running");
      expect(second()?.startedAt).not.toBeNull();
      // Codex's answers are read once the turn's end is through.
      yield* Deferred.succeed(sealed, undefined);
      yield* waitUntil(() => turnStarts(peer) === 2);
      expect(startedTexts(peer)).toEqual(["first", "second"]);
      yield* Fiber.join(sending);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("sends turns over the one attachment it holds, and lets it go on detach", () => {
    const world = makeConversationWorld();
    const peer = makePipe(["turn-a", "turn-b"]);
    const attachments = { opened: 0, released: 0 };
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodexOn(host, pipeOf(peer.pipe, attachments));
      yield* submit(host, "first");
      peer.push({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-a", status: "completed" } },
      });
      yield* waitUntil(() => turnWith(world, "first")?.status === "completed");
      yield* submit(host, "second");
      expect(turnWith(world, "second")).toMatchObject({
        status: "running",
        providerTurnId: "turn-b",
      });
      // Every turn, and the handshake before them, went over the attachment the host opened.
      expect(attachments).toEqual({ opened: 1, released: 0 });
      yield* host.detach(processId);
      expect(attachments).toEqual({ opened: 1, released: 1 });
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("fails a turn the platform refused because the agent's session had ended", () => {
    const world = makeConversationWorld();
    const peer = makePipe([]);
    const ended = new SessionEndedError({
      sessionId: peer.pipe.id,
      ended: { status: "exited", exitCode: 0 },
    });
    let refused = 0;
    const pipe: InteractiveSession = {
      ...peer.pipe,
      send: (bytes) => {
        const text = typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes);
        if (text.includes('"method":"turn/start"')) {
          refused += 1;
          return Promise.reject(ended);
        }
        return peer.pipe.send(bytes);
      },
    };
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, pipe);
      yield* submit(host, "first").pipe(Effect.exit);
      // Refused once, and said so: nothing reached the agent, so nothing is unconfirmed.
      expect(refused).toBe(1);
      expect(turnWith(world, "first")).toMatchObject({
        status: "failed",
        error: `The platform refused this turn before it reached the agent: ${ended.message}`,
      });
      expect(turnStarts(peer)).toBe(0);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  // SLNT-1478: sealant away for longer than the SDK reconnects for (or Mend's reader behind a long
  // replay) ended the output, and the host cancelled the turn and left the agent with nobody
  // hosting it.
  for (const [label, message] of [
    [
      "sealant is away longer than the SDK reconnects",
      "The attach socket was cut 8 times in a row without output.",
    ],
    [
      "the reader falls behind a long replay",
      "The reader of the session's output fell more than 8192 records behind.",
    ],
  ] as const) {
    it.effect(`attaches again from the next record, keeping the turn, when ${label}`, () => {
      const world = makeConversationWorld();
      const peer = makePipe(["turn-a"]);
      const { pipe, cut, attachments, hungUp } = cutPipe(
        peer,
        new SessionAttachError({ sessionId: peer.pipe.id, message }),
      );
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodexOn(host, pipe);
        yield* submit(host, "first");
        const taken = attachments.from?.length ?? 0;
        yield* Deferred.succeed(cut, undefined);
        yield* settled;
        yield* TestClock.adjust("1 second");
        yield* waitUntil(() => attachments.opened === 2);
        // The second attachment starts after the last record the first one delivered.
        expect(attachments.from?.[0]).toBe(0n);
        expect(attachments.from?.[taken]).toBeGreaterThan(0n);
        expect(turnWith(world, "first")).toMatchObject({ status: "running" });
        peer.push({
          method: "turn/completed",
          params: { threadId: "thread-1", turn: { id: "turn-a", status: "completed" } },
        });
        yield* waitUntil(() => turnWith(world, "first")?.status === "completed");
        expect(yield* host.has(processId)).toBe(true);
        expect(attachments.released).toBe(1);
        expect(hungUp.count).toBe(0);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    });
  }

  for (const [label, failure, options] of [
    [
      "sealant says the session ended while its output could not be attached",
      new SessionAttachError({ sessionId: "sealant-session-1", message: "cut 8 times" }),
      { refused: true, status: Effect.succeed<PipeStatus>("ended") },
    ],
    [
      "sealant revoked the attachment's credential",
      new SessionAttachError({
        sessionId: "sealant-session-1",
        message: "its credential no longer admits it",
        closeCode: 1008,
      }),
      {},
    ],
    [
      "the SDK says the attachment's credential was revoked",
      new SessionAttachError({
        sessionId: "sealant-session-1",
        message: "its credential no longer admits it",
        reason: "revoked",
      }),
      {},
    ],
  ] as const) {
    it.effect(`ends the process, and its running turn, when ${label}`, () => {
      const world = makeConversationWorld();
      const peer = makePipe(["turn-a"]);
      const { pipe, cut, attachments, hungUp } = cutPipe(peer, failure, options);
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodexOn(host, pipe);
        yield* submit(host, "first");
        expect(turnWith(world, "first")).toMatchObject({ status: "running" });
        yield* Deferred.succeed(cut, undefined);
        yield* settled;
        yield* TestClock.adjust("1 second");
        yield* waitUntil(() => turnWith(world, "first")?.status === "cancelled");
        // Not hosted and deaf: the process is gone, its socket let go and its session hung up.
        expect(yield* host.has(processId)).toBe(false);
        expect(attachments.released).toBe(1);
        expect(hungUp.count).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    });
  }

  for (const [label, error] of [
    ["an I/O failure", new Error("socket lost")],
    ["a 5xx", new SealantApiError("input failed", { status: 503 })],
    ["an untyped 429", new SealantApiError("rate limited", { status: 429 })],
  ] as const) {
    it.effect(`never retries input after ${label}`, () => {
      const world = makeConversationWorld();
      const peer = makePipe(["turn-a"]);
      let attempts = 0;
      const pipe: InteractiveSession = {
        ...peer.pipe,
        send: (bytes) => {
          const text = typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes);
          if (text.includes('"method":"turn/start"')) {
            attempts += 1;
            // The write may have landed even though its acknowledgement was lost.
            return peer.pipe.send(bytes).then(() => {
              throw error;
            });
          }
          return peer.pipe.send(bytes);
        },
      };
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, pipe);
        yield* submit(host, "first").pipe(Effect.exit);
        yield* TestClock.adjust("60 seconds");
        expect(attempts).toBe(1);
        expect(turnStarts(peer)).toBe(1);
        expect(turnWith(world, "first")).toMatchObject({
          status: "failed",
          error: TURN_DELIVERY_UNCONFIRMED,
        });
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    });
  }

  it.live("sends a message once when Codex runs a turn of its own between claim and answer", () => {
    const world = makeConversationWorld();
    const peer = makePipe(["turn-a", "turn-b", "turn-c"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      world.admission.afterClaim = once(
        Effect.sync(() => {
          peer.push(autonomousStarted);
          peer.push(autonomousCompleted);
        }).pipe(Effect.andThen(waitUntil(autonomousEnded(world)))),
      );
      yield* submit(host, "healthy storage words");
      yield* settled;
      expect(startsWith(peer, "healthy storage words")).toBe(1);
      expect(turnWith(world, "healthy storage words")).toMatchObject({
        status: "running",
        providerTurnId: "turn-a",
      });
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.live("never puts back a claim when Codex's own turn is recorded after the claim", () => {
    const world = makeConversationWorld();
    const peer = makePipe(["human-a", "human-b"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const eventEntered = yield* Deferred.make<void>();
      const releaseEvent = yield* Deferred.make<void>();
      world.admission.beforeHarnessTurn = Deferred.succeed(eventEntered, undefined).pipe(
        Effect.andThen(Deferred.await(releaseEvent)),
      );
      world.admission.afterMessageAdmit = once(
        Effect.sync(() => peer.push(autonomousStarted)).pipe(
          Effect.andThen(Deferred.await(eventEntered)),
        ),
      );
      world.admission.afterClaim = once(
        Deferred.succeed(releaseEvent, undefined).pipe(
          Effect.andThen(Effect.sync(() => peer.push(autonomousCompleted))),
          Effect.andThen(waitUntil(autonomousEnded(world))),
        ),
      );
      yield* submit(host, "healthy words");
      yield* settled;
      expect(startsWith(peer, "healthy words")).toBe(1);
      expect(turnWith(world, "healthy words")).toMatchObject({
        status: "running",
        providerTurnId: "human-a",
      });
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.live("fails a message Codex rejected after its own turn ended during the send", () => {
    const world = makeConversationWorld();
    let attempts = 0;
    const peer = makePipe([], {
      start: (request, push) => {
        attempts += 1;
        if (attempts === 1) {
          push(autonomousCompleted);
          push({ id: request.id, error: { message: "model unavailable" } });
        } else push({ id: request.id, result: { turn: { id: "human-a" } } });
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const eventEntered = yield* Deferred.make<void>();
      world.admission.beforeHarnessTurn = Deferred.succeed(eventEntered, undefined).pipe(
        Effect.asVoid,
      );
      world.admission.afterClaim = once(
        Effect.sync(() => peer.push(autonomousStarted)).pipe(
          Effect.andThen(Deferred.await(eventEntered)),
          Effect.andThen(settled),
        ),
      );
      yield* submit(host, "healthy words");
      yield* settled;
      expect(attempts).toBe(1);
      expect(turnWith(world, "healthy words")).toMatchObject({
        status: "failed",
        providerTurnId: null,
        error: expect.stringContaining("model unavailable"),
      });
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.live("never completes a rejected message with another turn's end seen during the send", () => {
    const world = makeConversationWorld();
    const peer = makePipe([], {
      start: (request, push) => {
        push(autonomousCompleted);
        push({ id: request.id, error: { message: "model unavailable" } });
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      yield* submit(host, "healthy words");
      yield* settled;
      expect(turnWith(world, "healthy words")).toMatchObject({
        status: "failed",
        providerTurnId: null,
        error: expect.stringContaining("model unavailable"),
      });
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.live("fails a message Codex rejected while a turn of its own started during the send", () => {
    const world = makeConversationWorld();
    const peer = makePipe([], {
      start: (request, push) => {
        push(autonomousStarted);
        push({ id: request.id, error: { message: "model unavailable" } });
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      yield* submit(host, "healthy words");
      peer.push(autonomousCompleted);
      yield* settled;
      expect(startsWith(peer, "healthy words")).toBe(1);
      expect(turnWith(world, "healthy words")).toMatchObject({
        status: "failed",
        providerTurnId: null,
        error: expect.stringContaining("model unavailable"),
      });
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.live("binds a turn to the id Codex answered, not one that started during the send", () => {
    const world = makeConversationWorld();
    const peer = makePipe([], {
      start: (request, push) => {
        push(autonomousStarted);
        push({ id: request.id, result: { turn: { id: "human-a" } } });
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      yield* submit(host, "healthy words");
      yield* waitUntil(() => turnWith(world, "healthy words")?.providerTurnId === "human-a");
      peer.push(autonomousCompleted);
      yield* settled;
      expect(turnWith(world, "healthy words")).toMatchObject({ status: "running" });
      peer.push({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "human-a", status: "completed" } },
      });
      yield* waitUntil(() => turnWith(world, "healthy words")?.status === "completed");
      yield* waitUntil(() => host.requestPriority(processId) === "normal");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.live("completes a fast turn whose end arrives before Codex's answer to the send", () => {
    const world = makeConversationWorld();
    const peer = makePipe([], {
      start: (request, push) => {
        push({
          method: "turn/completed",
          params: { threadId: "thread-1", turn: { id: "turn-a", status: "completed" } },
        });
        push({ id: request.id, result: { turn: { id: "turn-a" } } });
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      yield* submit(host, "quick words");
      yield* waitUntil(() => turnWith(world, "quick words")?.status === "completed");
      expect(turnWith(world, "quick words")).toMatchObject({
        providerTurnId: "turn-a",
        error: null,
      });
      expect(startsWith(peer, "quick words")).toBe(1);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.live(
    "puts a claim no dispatch holds back when Codex opens its own turn on an idle host",
    () => {
      const world = makeConversationWorld();
      const peer = makePipe([]);
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, peer.pipe);
        const orphan = world.seed("orphaned");
        world.turns.set(
          orphan.id,
          new AgentTurn({ ...orphan, status: "running", providerTurnId: null, startedAt: now() }),
        );
        peer.push(autonomousStarted);
        yield* waitUntil(() =>
          [...world.turns.values()].some(
            (turn) => turn.providerTurnId === "autonomous" && turn.status === "running",
          ),
        );
        expect(turnWith(world, "orphaned")).toMatchObject({ status: "queued", startedAt: null });
        expect(turnStarts(peer)).toBe(0);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.live("interrupts and never resends a turn a Stop ended while Codex had not answered", () => {
    const world = makeConversationWorld();
    const answers: Array<() => void> = [];
    const peer = makePipe([], {
      start: (request, push) => {
        answers.push(() => push({ id: request.id, result: { turn: { id: "turn-a" } } }));
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const caller = yield* submit(host, "stopped words").pipe(Effect.forkChild);
      yield* waitUntil(() => turnStarts(peer) === 1);
      const sending = turnWith(world, "stopped words");
      if (sending === undefined) return expect.fail("the turn was not admitted");
      world.turns.set(
        sending.id,
        new AgentTurn({ ...sending, status: "cancelled", endedAt: now() }),
      );
      for (const answer of answers) answer();
      yield* Fiber.join(caller);
      yield* waitUntil(() => peer.interrupted.length === 1);
      expect(peer.interrupted).toEqual(["turn-a"]);
      expect(turnWith(world, "stopped words")).toMatchObject({
        status: "cancelled",
        providerTurnId: null,
      });
      yield* settled;
      expect(startsWith(peer, "stopped words")).toBe(1);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("withdraws a turn whose claim failed before writing it, and sends the next", () => {
    const world = makeConversationWorld();
    const peer = makePipe(["turn-a", "turn-b"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      world.admission.afterClaim = once(Effect.die("the claim's notification failed"));
      const first = yield* submit(host, "first").pipe(Effect.exit);
      expect(turnStarts(peer)).toBe(0);
      expect(turnWith(world, "first")).toMatchObject({ status: "cancelled", providerTurnId: null });
      if (via === "turn") expect(Exit.isFailure(first) && Cause.hasDies(first.cause)).toBe(true);
      else
        expect(first).toEqual(Exit.succeed("not sent · the turn was cancelled before it started"));
      yield* submit(host, "second");
      expect(turnWith(world, "second")).toMatchObject({
        status: "running",
        providerTurnId: "turn-a",
      });
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("puts back a lost claim once storage answers again, and sends what follows", () => {
    const world = makeConversationWorld();
    const peer = makePipe(["turn-a", "turn-b"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      world.admission.afterClaim = once(storageDied("lost commit acknowledgement"));
      world.admission.beforeRequeue = once(storageAway("storage still down during recovery"));
      const first = yield* submit(host, "first").pipe(Effect.exit, Effect.forkChild);
      for (let attempt = 0; attempt < 200 && first.pollUnsafe() === undefined; attempt += 1) {
        yield* TestClock.adjust("1 second");
        yield* settled;
      }
      yield* Fiber.join(first);
      // The caller heard its turn was not sent, so the turn put back is withdrawn, never sent later.
      expect(turnWith(world, "first")).toMatchObject({ status: "cancelled", providerTurnId: null });
      yield* submit(host, "second");
      expect(startsWith(peer, "first")).toBe(0);
      expect(turnWith(world, "second")).toMatchObject({
        status: "running",
        providerTurnId: "turn-a",
      });
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("answers with the turn another dispatch sent, so a resend never sends it twice", () => {
    const world = makeConversationWorld();
    const peer = makePipe(["turn-a", "turn-b", "turn-c"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const slowWithdrawal = once(settled);
      world.admission.beforeCancel = slowWithdrawal;
      world.admission.beforeWithdraw = slowWithdrawal;
      const release = yield* Deferred.make<void>();
      world.admission.afterClaim = once(
        Deferred.await(release).pipe(Effect.andThen(Effect.die("lost claim acknowledgement"))),
      );
      const first = yield* submit(host, "first").pipe(Effect.exit, Effect.forkChild);
      yield* waitUntil(() => turnWith(world, "first")?.status === "running");
      const second = yield* submit(host, "second").pipe(Effect.exit, Effect.forkChild);
      yield* waitUntil(() => turnWith(world, "second") !== undefined);
      yield* Deferred.succeed(release, undefined);
      const answered = yield* Fiber.join(first);
      yield* Fiber.join(second);
      // The waiting dispatch sent the turn put back: the caller hears so, and has no reason to
      // send these words again.
      expect(startsWith(peer, "first")).toBe(1);
      expect(Exit.isSuccess(answered)).toBe(true);
      if (via === "message")
        expect(answered).toEqual(
          Exit.succeed(
            "sent as your next turn · you asked for a new turn · turn running · observed",
          ),
        );
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("answers with the turn another dispatch sent when its withdrawal also failed", () => {
    const world = makeConversationWorld();
    const peer = makePipe(["turn-a", "turn-b", "turn-c"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const failingWithdrawal = once(
        settled.pipe(Effect.andThen(storageAway("withdrawal query connection dropped"))),
      );
      world.admission.beforeCancel = failingWithdrawal;
      world.admission.beforeWithdraw = failingWithdrawal;
      const release = yield* Deferred.make<void>();
      world.admission.afterClaim = once(
        Deferred.await(release).pipe(Effect.andThen(storageDied("lost claim acknowledgement"))),
      );
      const first = yield* submit(host, "first").pipe(Effect.exit, Effect.forkChild);
      yield* waitUntil(() => turnWith(world, "first")?.status === "running");
      const second = yield* submit(host, "second").pipe(Effect.exit, Effect.forkChild);
      yield* waitUntil(() => turnWith(world, "second") !== undefined);
      yield* Deferred.succeed(release, undefined);
      for (let attempt = 0; attempt < 200 && first.pollUnsafe() === undefined; attempt += 1) {
        yield* TestClock.adjust("1 second");
        yield* settled;
      }
      const answered = yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect(startsWith(peer, "first")).toBe(1);
      expect(Exit.isSuccess(answered)).toBe(true);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("sends the next turn when settling an unconfirmed one lost its answer", () => {
    const world = makeConversationWorld();
    const peer = makePipe([], {
      start: (request, push) => {
        if (turnStarts(peer) > 1) push({ id: request.id, result: { turn: { id: "turn-b" } } });
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const first = yield* submit(host, "first").pipe(Effect.exit, Effect.forkChild);
      yield* waitUntil(() => turnStarts(peer) === 1);
      world.seed("second");
      world.admission.afterUnconfirmed = once(Effect.die("lost settlement acknowledgement"));
      yield* TestClock.adjust("60 seconds");
      yield* Fiber.join(first);
      for (
        let attempt = 0;
        attempt < 50 && turnWith(world, "second")?.providerTurnId !== "turn-b";
        attempt += 1
      ) {
        yield* TestClock.adjust("1 second");
        yield* settled;
      }
      expect(turnWith(world, "first")).toMatchObject({
        status: "failed",
        error: TURN_DELIVERY_UNCONFIRMED,
      });
      expect(startsWith(peer, "first")).toBe(1);
      expect(turnWith(world, "second")).toMatchObject({
        status: "running",
        providerTurnId: "turn-b",
      });
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("sends a turn on the successor when its process handed over before dispatch", () => {
    const world = makeConversationWorld();
    const successor = new SessionProcess({
      ...agentProcess,
      id: SessionProcessId.make("process-2"),
    });
    const peer = makePipe([]);
    const next = makePipe(["on-successor"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      world.admission.beforeAdmit = Effect.suspend(() => {
        world.admission.beforeAdmit = Effect.void;
        return Effect.gen(function* () {
          yield* host
            .attach({
              process: successor,
              pipe: pipeOf(next.pipe),
              cwd: "/workspace/repo",
              permissionMode: "bypass",
              launchedWithLoginOf: "owner-1",
              hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
            })
            .pipe(Effect.orDie);
          yield* host.detach(processId);
        });
      });
      yield* submit(host, "handed over");
      expect(turnWith(world, "handed over")).toMatchObject({
        processId: successor.id,
        status: "running",
        providerTurnId: "on-successor",
      });
      expect(turnStarts(peer)).toBe(0);
      yield* host.detach(successor.id);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer, [agentProcess, successor])));
  });

  it.effect("leaves a turn to the successor that took it when its dispatch failed", () => {
    const world = makeConversationWorld();
    const successor = new SessionProcess({
      ...agentProcess,
      id: SessionProcessId.make("process-2"),
    });
    const busy = world.seed("the successor's own turn");
    world.turns.set(
      busy.id,
      new AgentTurn({
        ...busy,
        processId: successor.id,
        status: "running",
        providerTurnId: "busy",
        startedAt: now(),
      }),
    );
    const peer = makePipe([]);
    const next = makePipe([]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      // The process the turn was placed on hands over before the turn is stored, and the
      // successor's own claim fails after it took the turn.
      world.admission.beforeAdmit = Effect.suspend(() => {
        world.admission.beforeAdmit = Effect.void;
        return Effect.gen(function* () {
          yield* host
            .attach({
              process: successor,
              pipe: pipeOf(next.pipe),
              cwd: "/workspace/repo",
              permissionMode: "bypass",
              launchedWithLoginOf: "owner-1",
              hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
            })
            .pipe(Effect.orDie);
          yield* host.detach(processId);
          world.admission.beforeClaim = once(Effect.die("the successor's claim failed"));
        });
      });
      yield* submit(host, "handed over").pipe(Effect.exit);
      expect(turnWith(world, "handed over")).toMatchObject({
        processId: successor.id,
        status: "queued",
      });
      yield* host.detach(successor.id);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer, [agentProcess, successor])));
  });

  it.effect("puts back only the turn a failed claim took", () => {
    const world = makeConversationWorld();
    const earlier = world.seed("earlier");
    world.turns.set(
      earlier.id,
      new AgentTurn({ ...earlier, status: "running", startedAt: new Date(0) }),
    );
    const peer = makePipe(["turn-a"]);
    return Effect.gen(function* () {
      yield* TestClock.adjust("1 second");
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      world.admission.afterClaim = once(Effect.die("the claim's notification failed"));
      yield* submit(host, "first").pipe(Effect.exit);
      expect(turnWith(world, "earlier")).toMatchObject({ status: "running", providerTurnId: null });
      expect(turnStarts(peer)).toBe(0);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect(
    "never sends a written turn again when recording it failed and a later claim failed",
    () => {
      const world = makeConversationWorld();
      const peer = makePipe(["turn-a", "turn-b"]);
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, peer.pipe);
        world.admission.beforePayer = once(storageAway("the payer's save failed"));
        const first = yield* submit(host, "first").pipe(Effect.exit, Effect.forkChild);
        for (let attempt = 0; attempt < 200 && first.pollUnsafe() === undefined; attempt += 1) {
          yield* TestClock.adjust("1 second");
          yield* settled;
        }
        yield* Fiber.join(first);
        world.admission.afterClaim = once(storageDied("the claim's notification failed"));
        yield* submit(host, "second").pipe(Effect.exit);
        yield* submit(host, "third").pipe(Effect.exit);
        expect(startsWith(peer, "first")).toBe(1);
        expect(turnWith(world, "first")).toMatchObject({
          status: "running",
          providerTurnId: "turn-a",
          billedUserId: "owner-1",
        });
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.effect("keeps a turn Codex said it started while its answer was lost, and its replies", () => {
    const world = makeConversationWorld();
    const peer = makePipe([], { start: () => Promise.resolve() });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      // Codex says the turn started; its bind is still on its way when the send's answer is lost.
      const bind = yield* Deferred.make<void>();
      let binding = false;
      world.admission.beforeBind = once(
        Effect.sync(() => {
          binding = true;
        }).pipe(Effect.andThen(Deferred.await(bind))),
      );
      world.admission.beforePayer = once(Deferred.succeed(bind, undefined).pipe(Effect.asVoid));
      const first = yield* submit(host, "first").pipe(Effect.forkChild);
      yield* waitUntil(() => turnStarts(peer) === 1);
      peer.push({
        method: "turn/started",
        params: { threadId: "thread-1", turn: { id: "turn-a" } },
      });
      yield* waitUntil(() => binding);
      yield* TestClock.adjust("60 seconds");
      yield* Fiber.join(first);
      expect(turnWith(world, "first")).toMatchObject({
        status: "running",
        providerTurnId: "turn-a",
        error: null,
      });
      peer.push({
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-a",
          item: { id: "msg-1", type: "agentMessage", text: "the reply" },
        },
      });
      yield* waitUntil(() => world.items.get("msg-1")?.text === "the reply");
      peer.push({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-a", status: "completed" } },
      });
      yield* waitUntil(() => turnWith(world, "first")?.status === "completed");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("fails, and never queues again, a turn being sent when its process stops", () => {
    const world = makeConversationWorld();
    const peer = makePipe([], { start: () => Promise.resolve() });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const caller = yield* submit(host, "first").pipe(Effect.exit, Effect.forkChild);
      yield* waitUntil(() => turnStarts(peer) === 1);
      yield* host.detachForHandOver(processId);
      yield* Fiber.join(caller);
      expect(turnWith(world, "first")).toMatchObject({
        status: "failed",
        error: TURN_DELIVERY_UNCONFIRMED,
      });
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect(
    "ends a running turn whose output ended while storage was away, once it is back",
    () => {
      // A Postgres restart takes sealant's reads with it, so the agent's output ends, and the
      // sweep that ends its turns failed too: nobody owned them after, and they read "running" for
      // good. The sweep now lands once storage answers again.
      const world = makeConversationWorld();
      const peer = makePipe(["turn-a"]);
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, peer.pipe);
        yield* submit(host, "first");
        expect(turnWith(world, "first")).toMatchObject({ status: "running" });
        const failed = yield* Deferred.make<void>();
        let sweeps = 0;
        world.admission.beforeCancelForProcess = Effect.suspend(() => {
          sweeps += 1;
          return sweeps === 1
            ? Deferred.succeed(failed, undefined).pipe(
                Effect.andThen(storageAway("connect ECONNREFUSED")),
              )
            : Effect.void;
        });
        peer.end();
        yield* Deferred.await(failed);
        expect(turnWith(world, "first")).toMatchObject({ status: "running" });
        for (let tries = 0; tries < 5 && turnWith(world, "first")?.status === "running"; tries += 1)
          yield* TestClock.adjust("1 second");
        expect(turnWith(world, "first")).toMatchObject({ status: "cancelled" });
        expect(sweeps).toBe(2);
        expect(yield* host.has(processId)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.effect("cancels a claimed turn without sending it when Codex's output already ended", () => {
    const world = makeConversationWorld();
    const peer = makePipe(["turn-a"]);
    let claims = 0;
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      world.admission.afterClaim = Effect.gen(function* () {
        claims += 1;
        if (claims > 1) return;
        peer.end();
        while (yield* host.has(processId)) yield* settled;
      });
      yield* submit(host, "first");
      expect(turnWith(world, "first")).toMatchObject({
        status: "cancelled",
        providerTurnId: null,
        error: null,
      });
      expect(claims).toBe(1);
      expect(turnStarts(peer)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("fails a turn Codex never confirmed with fixed words, and sends the next once", () => {
    const world = makeConversationWorld();
    const peer = makePipe([], {
      start: (request, push) => {
        if (turnStarts(peer) > 1) push({ id: request.id, result: { turn: { id: "turn-b" } } });
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const first = yield* submit(host, "first").pipe(Effect.forkChild);
      yield* waitUntil(() => turnStarts(peer) === 1);
      const second = yield* submit(host, "second").pipe(Effect.forkChild);
      yield* waitUntil(() => turnWith(world, "second") !== undefined);
      yield* TestClock.adjust("60 seconds");
      expect(yield* Fiber.join(first)).toBe(
        via === "turn" ? null : "delivery not confirmed · Mend will not resend",
      );
      yield* Fiber.join(second);
      expect(turnWith(world, "first")).toMatchObject({
        status: "failed",
        providerTurnId: null,
        error: TURN_DELIVERY_UNCONFIRMED,
      });
      expect(turnWith(world, "second")).toMatchObject({
        status: "running",
        providerTurnId: "turn-b",
      });
      expect(turnStarts(peer)).toBe(2);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("leaves an unconfirmed turn running once Codex said it started", () => {
    const world = makeConversationWorld();
    const peer = makePipe([], {
      start: (_request, push) => {
        push({ method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-a" } } });
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const first = yield* submit(host, "first").pipe(Effect.forkChild);
      yield* waitUntil(() => turnWith(world, "first")?.providerTurnId === "turn-a");
      yield* TestClock.adjust("60 seconds");
      expect(yield* Fiber.join(first)).toBe(
        via === "turn"
          ? null
          : "sent as your next turn · you asked for a new turn · turn running · observed",
      );
      expect(turnWith(world, "first")).toMatchObject({ status: "running", error: null });
      peer.push({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-a", status: "completed" } },
      });
      yield* waitUntil(() => turnWith(world, "first")?.status === "completed");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("finishes sending a turn whose caller went away mid-send", () => {
    const world = makeConversationWorld();
    const held: Array<() => void> = [];
    const peer = makePipe([], {
      start: (request, push) => {
        held.push(() => push({ id: request.id, result: { turn: { id: "turn-a" } } }));
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const caller = yield* submit(host, "first").pipe(Effect.forkChild);
      yield* waitUntil(() => turnStarts(peer) === 1);
      yield* Fiber.interrupt(caller);
      for (const answer of held) answer();
      yield* waitUntil(() => turnWith(world, "first")?.providerTurnId === "turn-a");
      expect(turnWith(world, "first")?.status).toBe("running");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("keeps a turn a Stop cancelled while Codex had not answered", () => {
    const world = makeConversationWorld();
    const peer = makePipe([], { start: () => Promise.resolve() });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const caller = yield* submit(host, "first").pipe(Effect.forkChild);
      yield* waitUntil(() => turnStarts(peer) === 1);
      const sending = turnWith(world, "first");
      if (sending === undefined) return expect.fail("the turn was not admitted");
      world.turns.set(
        sending.id,
        new AgentTurn({ ...sending, status: "cancelled", endedAt: now() }),
      );
      yield* TestClock.adjust("60 seconds");
      yield* Fiber.join(caller);
      expect(turnWith(world, "first")).toMatchObject({ status: "cancelled", error: null });
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  // Live clock: the rehydrate gate watcher sleeps between catch-up polls.
  it.live(
    "rehydrates a surviving pipe: orphans fail, the gate opens, queued turns dispatch",
    () => {
      const world = makeConversationWorld();
      const done = world.seed("earlier");
      world.turns.set(
        done.id,
        new AgentTurn({ ...done, status: "completed", providerTurnId: "turn-a" }),
      );
      const orphan = world.seed("orphan");
      world.turns.set(orphan.id, new AgentTurn({ ...orphan, status: "running" }));
      const queued = world.seed("queued");
      const { pipe } = makePipe(["turn-b"]);
      const completed: string[] = [];
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        const input = {
          // Rehydrate addresses the surviving thread by its durable id.
          process: new SessionProcess({ ...agentProcess, providerSessionId: "thread-1" }),
          pipe: pipeOf(pipe, undefined, 0n),
          cwd: "/workspace/repo",
          permissionMode: "bypass" as const,
          // Mend cannot say whose workspace it is: the turns it sends say no payer.
          launchedWithLoginOf: null,
          hooks: {
            onRequestChanged: () => Effect.void,
            onTurnCompleted: (turn: AgentTurn) => Effect.sync(() => void completed.push(turn.id)),
          },
        };
        yield* host.rehydrate(input);
        // A turn dispatched but never acknowledged cannot be correlated with the
        // replay — failed honestly, and the completion hook heard about it.
        expect(world.turns.get(orphan.id)).toMatchObject({
          status: "failed",
          error: TURN_DELIVERY_UNCONFIRMED,
        });
        expect(completed).toEqual([orphan.id]);
        // Replay is already at the high water (nothing recorded): the gate opens
        // and the queued turn reaches the surviving harness.
        yield* waitUntil(() => world.turns.get(queued.id)?.providerTurnId === "turn-b");
        expect(world.turns.get(queued.id)?.status).toBe("running");
        expect(world.turns.get(queued.id)).toMatchObject({
          billedUserId: null,
          billedAccountName: null,
        });
        // A second rehydrate of a hosted process is a no-op.
        yield* host.rehydrate(input);
        expect(yield* host.has(processId)).toBe(true);
        // Release the pipe generator before scope close: the live-clock teardown
        // otherwise waits on its never-resolving next().
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  // SLNT-1478: a storage blip while the rehydrate recovered steers caught mid-send ended the
  // rehydrate, and the agent ran on with nothing hosting it.
  it.live("rehydrates once storage answers again after a blip while recovering steers", () => {
    const world = makeConversationWorld();
    let lost = 0;
    world.admission.beforeRecoverSteers = Effect.suspend(() =>
      lost < 1
        ? Effect.sync(() => {
            lost += 1;
          }).pipe(Effect.andThen(storageAway("connection lost")))
        : Effect.void,
    );
    const queued = world.seed("queued");
    const { pipe } = makePipe(["turn-b"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* host.rehydrate({
        process: new SessionProcess({ ...agentProcess, providerSessionId: "thread-1" }),
        pipe: pipeOf(pipe, undefined, 0n),
        cwd: "/workspace/repo",
        permissionMode: "bypass",
        launchedWithLoginOf: null,
        hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
      });
      expect(lost).toBe(1);
      expect(yield* host.has(processId)).toBe(true);
      yield* waitUntil(() => world.turns.get(queued.id)?.providerTurnId === "turn-b");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  // A storage blip on the rehydrate's read of the conversation was a defect: it skipped the
  // relaunch behind a failed rehydrate, and the surviving agent ran on with nothing hosting it.
  it.live("rehydrates once storage answers again after a blip reading the conversation", () => {
    const world = makeConversationWorld();
    let lost = 0;
    world.admission.beforeListTurns = Effect.suspend(() =>
      lost < 2
        ? Effect.sync(() => {
            lost += 1;
          }).pipe(Effect.andThen(storageAway("connection terminated unexpectedly")))
        : Effect.void,
    );
    const seeded = world.seed("orphan");
    const orphan = new AgentTurn({ ...seeded, status: "running", startedAt: now() });
    world.turns.set(orphan.id, orphan);
    const queued = world.seed("queued");
    const { pipe } = makePipe(["turn-b"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* host.rehydrate({
        process: new SessionProcess({ ...agentProcess, providerSessionId: "thread-1" }),
        pipe: pipeOf(pipe, undefined, 0n),
        cwd: "/workspace/repo",
        permissionMode: "bypass",
        launchedWithLoginOf: null,
        hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
      });
      expect(lost).toBe(2);
      expect(yield* host.has(processId)).toBe(true);
      // The read that landed still did the rehydrate's work: the orphan failed, the queue moves.
      expect(world.turns.get(orphan.id)?.status).toBe("failed");
      yield* waitUntil(() => world.turns.get(queued.id)?.providerTurnId === "turn-b");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.live("rehydrates past an orphan a Stop cancelled while Mend failed it", () => {
    const world = makeConversationWorld();
    const seeded = world.seed("orphan");
    const orphan = new AgentTurn({ ...seeded, status: "running", startedAt: now() });
    world.turns.set(orphan.id, orphan);
    world.admission.beforeFail = once(
      Effect.sync(() =>
        world.turns.set(
          orphan.id,
          new AgentTurn({ ...orphan, status: "cancelled", endedAt: now() }),
        ),
      ),
    );
    const queued = world.seed("queued");
    const { pipe } = makePipe(["turn-b"]);
    const completed: string[] = [];
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* host.rehydrate({
        process: new SessionProcess({ ...agentProcess, providerSessionId: "thread-1" }),
        pipe: pipeOf(pipe, undefined, 0n),
        cwd: "/workspace/repo",
        permissionMode: "bypass",
        launchedWithLoginOf: null,
        hooks: {
          onRequestChanged: () => Effect.void,
          onTurnCompleted: (turn) => Effect.sync(() => void completed.push(turn.id)),
        },
      });
      expect(world.turns.get(orphan.id)).toMatchObject({ status: "cancelled", error: null });
      expect(completed).toEqual([]);
      yield* waitUntil(() => world.turns.get(queued.id)?.providerTurnId === "turn-b");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect(
    "never acknowledges a turn once stopping began: a claimed idle stop refuses it, and a host detached meanwhile cancels it",
    () => {
      const world = makeConversationWorld();
      const { pipe } = makePipe([]);
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* host.attach({
          process: agentProcess,
          pipe: pipeOf(pipe),
          cwd: "/workspace/repo",
          permissionMode: "bypass",
          launchedWithLoginOf: "owner-1",
          hooks: {
            onRequestChanged: () => Effect.void,
            onTurnCompleted: () => Effect.void,
          },
        });
        // The host was live when the submission read it; the idle stop claimed the session
        // before the turn was admitted.
        world.admission.stopping = true;
        const refused = yield* host
          .submitTurn(sessionId, "one more thing", "user-1")
          .pipe(Effect.flip);
        expect(refused._tag).toBe("ProtocolHostNotLiveError");
        expect(world.turns.size).toBe(0);
        // A stop that detaches the host while the turn is being admitted: the turn is cancelled
        // and the submission refused, never left queued against a stopped process.
        world.admission.stopping = false;
        world.admission.beforeAdmit = host.detach(processId);
        const detached = yield* host.submitTurn(sessionId, "and this", "user-1").pipe(Effect.flip);
        expect(detached._tag).toBe("ProtocolHostNotLiveError");
        expect([...world.turns.values()].map((turn) => turn.status)).toEqual(["cancelled"]);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.live(
    "records a workflow after its turn ended, and the turn Claude opens when it finishes",
    () => {
      const world = makeConversationWorld();
      const asked = world.seed("run the workflow");
      const claude = makeClaudePipe();
      const gate = Effect.runSync(Deferred.make<void>());
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* host.attach({
          process: new SessionProcess({ ...agentProcess, harness: "claude", label: "claude" }),
          pipe: pipeOf(claude.pipe),
          cwd: "/workspace/repo",
          permissionMode: "bypass",
          launchedWithLoginOf: "owner-1",
          hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
        });
        yield* waitUntil(() => world.turns.get(asked.id)?.providerTurnId !== null);
        claude.push({ type: "system", subtype: "init", uuid: "init-1" });
        claude.push({
          type: "system",
          subtype: "task_started",
          task_id: "wf1",
          task_type: "local_workflow",
          workflow_name: "tiny",
          description: "two tiny agents",
        });
        claude.push({ type: "result", subtype: "success" });
        yield* waitUntil(() => world.turns.get(asked.id)?.status === "completed");

        // The workflow ends after its turn did: the task still reports on that turn.
        claude.push({
          type: "system",
          subtype: "task_notification",
          task_id: "wf1",
          status: "completed",
          summary: 'Dynamic workflow "two tiny agents" completed',
        });
        yield* waitUntil(() => world.items.get("task:wf1")?.status === "completed");
        expect(world.items.get("task:wf1")?.turnId).toBe(asked.id);

        // Claude opens a turn of its own; a message sent in the same moment is claimed before
        // the record holds that turn, refused by the adapter, and queued again.
        world.admission.beforeHarnessTurn = Deferred.await(gate);
        claude.push({ type: "system", subtype: "init", uuid: "init-2" });
        yield* settled;
        const userLines = () => claude.sent.filter((line) => line.includes('"type":"user"'));
        const next = yield* host.submitTurn(sessionId, "and now this", "user-1");
        // Dispatch ran inside the submission: claimed, refused, and back in the queue unsent.
        expect(world.turns.get(next.id)).toMatchObject({ status: "queued", startedAt: null });
        expect(userLines()).toHaveLength(1);
        yield* Deferred.succeed(gate, undefined);
        const harness = () =>
          [...world.turns.values()].find((turn) => turn.providerTurnId === "harness:init-2");
        yield* waitUntil(() => harness()?.status === "running");
        expect(harness()).toMatchObject({
          origin: "harness",
          author: null,
          input: 'Dynamic workflow "two tiny agents" completed',
          // Nobody sent it; it ran on the login the workspace holds.
          billedUserId: "owner-1",
          billedAccountName: null,
        });
        claude.push({
          type: "assistant",
          message: { id: "msg_3", content: [{ type: "text", text: "Results: pelican" }] },
        });
        claude.push({ type: "result", subtype: "success" });

        // The harness turn ended: the queued message goes out, once.
        yield* waitUntil(() => world.turns.get(next.id)?.providerTurnId !== null);
        expect(harness()?.status).toBe("completed");
        expect(world.items.get("msg_3:block:0")?.turnId).toBe(harness()?.id);
        expect(userLines()).toHaveLength(2);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.effect("interrupts only the turn it was asked to interrupt", () => {
    const world = makeConversationWorld();
    const running = world.seed("running");
    const { pipe, interrupted } = makePipe(["turn-running"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* host.attach({
        process: agentProcess,
        pipe: pipeOf(pipe),
        cwd: "/workspace/repo",
        permissionMode: "bypass",
        launchedWithLoginOf: "owner-1",
        hooks: {
          onRequestChanged: () => Effect.void,
          onTurnCompleted: () => Effect.void,
        },
      });
      yield* waitUntil(() => world.turns.get(running.id)?.providerTurnId === "turn-running");
      const queued = world.seed("queued behind");

      // A queued turn cancels its row; the harness never hears about it.
      yield* host.interruptTurn(queued.id);
      expect(world.turns.get(queued.id)?.status).toBe("cancelled");
      expect(interrupted).toEqual([]);

      // The running turn reaches the harness.
      yield* host.interruptTurn(running.id);
      yield* waitUntil(() => interrupted.length === 1);
      expect(interrupted).toEqual(["turn-running"]);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  // SLNT-1021: a Stop that lands as dispatch claims the message found it running but not yet sent,
  // and interrupted the harness's current turn, which was none: the stopped message ran on.
  it.effect("interrupts a message stopped as dispatch claimed it, once Codex takes it", () => {
    const world = makeConversationWorld();
    const peer = makePipe(["turn-a"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const claimed = yield* Deferred.make<void>();
      const go = yield* Deferred.make<void>();
      world.admission.afterClaim = once(
        Deferred.succeed(claimed, undefined).pipe(Effect.andThen(Deferred.await(go))),
      );
      const first = yield* submit(host, "first").pipe(Effect.forkChild);
      yield* Deferred.await(claimed);
      const stopped = turnWith(world, "first");
      expect(stopped?.status).toBe("running");
      if (stopped === undefined) return;
      yield* host.interruptTurn(stopped.id);
      // Nothing the harness runs now is this message.
      expect(peer.interrupted).toEqual([]);
      yield* Deferred.succeed(go, undefined);
      yield* waitUntil(() => peer.interrupted.length === 1);
      expect(peer.interrupted).toEqual(["turn-a"]);
      yield* Fiber.join(first);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });
  const rehydrateCodex = (host: HostAndTurns, pipe: InteractiveSession, replayTarget?: bigint) =>
    host.rehydrate({
      process: new SessionProcess({ ...agentProcess, providerSessionId: "thread-1" }),
      pipe: pipeOf(pipe, undefined, replayTarget),
      cwd: "/workspace/repo",
      permissionMode: "bypass",
      model: "gpt-test",
      effort: "medium",
      launchedWithLoginOf: "owner-1",
      hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
    });

  it.live("dispatches a rehydrated session that never steers behind a partial final record", () => {
    const world = makeConversationWorld();
    const queued = world.seed("queued");
    const peer = makePipe([], {
      start: (request, push, pushRaw) => {
        pushRaw('ore-restart","result":{}}\n');
        push({ id: request.id, result: { turn: { id: "turn-b" } } });
        return Promise.resolve();
      },
    });
    peer.push({ id: "earlier", result: {} });
    peer.pushRaw('{"id":"bef');
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* rehydrateCodex(host, peer.pipe);
      yield* waitUntil(() => world.turns.get(queued.id)?.providerTurnId === "turn-b");
      expect(world.turns.get(queued.id)?.status).toBe("running");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  // SLNT-1469: the gate waited for the run's telemetry sequence, which counts every event of the
  // run and never matches the records an attachment replays. An idle session's replay stops
  // below it, so after `mend server restart` every message sat queued.
  for (const replay of [
    { name: "six records", push: earlierTurns, target: undefined },
    { name: "no records", push: () => undefined, target: 0n },
  ]) {
    it.live(
      `runs a message sent to an idle Codex after a restart, replaying ${replay.name}`,
      () => {
        const world = makeConversationWorld();
        for (const id of ["turn-a", "turn-b"]) {
          const row = world.seed(id);
          world.turns.set(
            row.id,
            new AgentTurn({ ...row, status: "completed", providerTurnId: id }),
          );
        }
        const peer = makePipe(["turn-c"]);
        replay.push(peer);
        return Effect.gen(function* () {
          const host = yield* hostAndTurns;
          yield* rehydrateCodex(host, peer.pipe, replay.target);
          const sent = yield* host.submitTurn(sessionId, "after the restart", "user-1");
          yield* waitUntil(() => world.turns.get(sent.id)?.providerTurnId === "turn-c");
          peer.push({
            method: "turn/completed",
            params: { threadId: "thread-1", turn: { id: "turn-c", status: "completed" } },
          });
          yield* waitUntil(() => world.turns.get(sent.id)?.status === "completed");
          yield* host.detach(processId);
        }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
      },
    );
  }

  it.effect(
    "runs a message sent to an idle Codex after a restart on a sealant that sends no boundary",
    () => {
      const world = makeConversationWorld();
      const queued = world.seed("queued before the restart");
      const peer = makePipe(["turn-c"]);
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* rehydrateCodex(host, peer.pipe);
        yield* settled;
        // No frame came: an older sealant's idle session, or a current one slow to say `ready`.
        yield* TestClock.adjust(Duration.subtract(REPLAY_READY_WAIT, Duration.millis(100)));
        expect(world.turns.get(queued.id)?.status).toBe("queued");
        yield* TestClock.adjust("200 millis");
        yield* waitUntil(() => world.turns.get(queued.id)?.providerTurnId === "turn-c");
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  // SLNT-1478: the replay reads every recorded `turn.completed` again. Each re-ended a turn that
  // had ended before the restart, moved its end to the restart and sealed a checkpoint under it.
  it.live(
    "ends only the turn that finished while Mend was down when a restart replays its output",
    () => {
      const world = makeConversationWorld();
      const endedBefore = new Date("2026-12-01T10:00:00Z");
      const earlier = world.seed("turn-a");
      world.turns.set(
        earlier.id,
        new AgentTurn({
          ...earlier,
          status: "completed",
          providerTurnId: "turn-a",
          startedAt: endedBefore,
          endedAt: endedBefore,
        }),
      );
      const running = world.seed("turn-b");
      world.turns.set(
        running.id,
        new AgentTurn({
          ...running,
          status: "running",
          providerTurnId: "turn-b",
          startedAt: now(),
        }),
      );
      const peer = makePipe([]);
      earlierTurns(peer);
      const completed: Array<AgentTurnId> = [];
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* host.rehydrate({
          process: new SessionProcess({ ...agentProcess, providerSessionId: "thread-1" }),
          pipe: pipeOf(peer.pipe, undefined, 6n),
          cwd: "/workspace/repo",
          permissionMode: "bypass",
          launchedWithLoginOf: "owner-1",
          hooks: {
            onRequestChanged: () => Effect.void,
            onTurnCompleted: (turn) => Effect.sync(() => void completed.push(turn.id)),
          },
        });
        yield* waitUntil(() => world.turns.get(running.id)?.status === "completed");
        // Two of the replay watcher's live-clock polls: long enough for anything the replay would
        // still do to the earlier turn.
        yield* Effect.sleep(Duration.times(REPLAY_POLL, 2));
        expect(completed).toEqual([running.id]);
        expect(world.turns.get(earlier.id)).toMatchObject({
          status: "completed",
          endedAt: endedBefore,
        });
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  const replayedDelta = {
    method: "item/agentMessage/delta",
    params: { threadId: "thread-1", turnId: "turn-b", itemId: "msg-turn-b", delta: "replayed" },
  };

  it.effect(
    "holds a rehydrate's turns until its replay goes quiet, then streams only what follows",
    () => {
      const world = makeConversationWorld();
      for (const id of ["turn-a", "turn-b"]) {
        const row = world.seed(id);
        world.turns.set(row.id, new AgentTurn({ ...row, status: "completed", providerTurnId: id }));
      }
      const peer = makePipe(["turn-c"]);
      earlierTurns(peer);
      peer.push(replayedDelta);
      const starts = () => peer.written.filter((request) => request.method === "turn/start");
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        const scopes = yield* SessionScopeRegistry;
        yield* rehydrateCodex(host, peer.pipe);
        yield* settled;
        // A send waits for the replay itself: it returns once the turn reached the agent.
        const sending = yield* host
          .submitTurn(sessionId, "after the restart", "user-1")
          .pipe(Effect.forkChild);
        yield* settled;
        // The replay has not been quiet long enough to be over: nothing reaches the agent.
        yield* TestClock.adjust("100 millis");
        yield* settled;
        expect(starts()).toEqual([]);
        yield* TestClock.adjust(REPLAY_QUIET);
        const sent = yield* Fiber.join(sending);
        yield* waitUntil(() => world.turns.get(sent.id)?.providerTurnId === "turn-c");
        peer.push({
          method: "item/agentMessage/delta",
          params: { threadId: "thread-1", turnId: "turn-c", itemId: "msg-c", delta: "live" },
        });
        const epoch = yield* scopes.conversation(sessionId, null).pipe(
          Stream.runHead,
          Effect.map((frame) => Option.getOrThrow(frame).cursor.epoch),
        );
        const [first] = yield* scopes.conversation(sessionId, { epoch, seq: 0 }).pipe(
          Stream.filterMap((frame) =>
            frame.event.type === "item.delta" ? Result.succeed(frame.event) : Result.failVoid,
          ),
          Stream.take(1),
          Stream.runCollect,
        );
        expect(first?.delta).toBe("live");
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  // SLNT-1478: once its replay was over, a re-attached process still wrote every streaming item
  // whole on every record, and a long command's output grew one item past what a conversation
  // stream's frame holds.
  it.effect(
    "writes a re-attached session's streaming output a few times, and keeps a long output within its limit",
    () => {
      const world = makeConversationWorld();
      const running = world.seed("run the build");
      world.turns.set(
        running.id,
        new AgentTurn({
          ...running,
          status: "running",
          providerTurnId: "turn-a",
          startedAt: now(),
        }),
      );
      const peer = makePipe([]);
      const chunk = "y".repeat(32 * 1024);
      const stored = () => world.items.get("cmd-1")?.text ?? null;
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* rehydrateCodex(host, peer.pipe, 0n);
        yield* settled;
        // About 1 MiB of output, in 32 KiB records: twice what an item keeps.
        for (let i = 0; i < 32; i += 1)
          peer.push({
            method: "item/commandExecution/outputDelta",
            params: { threadId: "thread-1", turnId: "turn-a", itemId: "cmd-1", delta: chunk },
          });
        yield* waitUntil(() => stored() !== null);
        yield* settled;
        // The clock has not moved: the first snapshot is written, the rest wait to be batched.
        expect(world.itemWrites.length).toBeLessThanOrEqual(2);
        yield* TestClock.adjust(STREAMED_ITEM_WRITE_DELAY);
        yield* waitUntil(() => (stored()?.length ?? 0) === ITEM_TEXT_LIMIT);
        expect(world.itemWrites.length).toBeLessThanOrEqual(3);
        expect(stored()).toContain(ITEM_TEXT_GAP);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  // SLNT-1478: a current sealant whose `ready` took longer than 300 ms (a cold journal) was read
  // as an older one with an idle session, and the queued turn went out before the replay ran.
  it.effect("waits for a slow ready frame before it lets a rehydrated session's turns out", () => {
    const world = makeConversationWorld();
    for (const id of ["turn-a", "turn-b"]) {
      const row = world.seed(id);
      world.turns.set(row.id, new AgentTurn({ ...row, status: "completed", providerTurnId: id }));
    }
    const queued = world.seed("queued before the restart");
    const peer = makePipe(["turn-c"]);
    earlierTurns(peer);
    const replayStarts = Deferred.makeUnsafe<void>();
    const base = pipeOf(peer.pipe);
    const pipe: ProtocolPipe = {
      ...base,
      attach: (from) =>
        Effect.map(base.attach(from), (attached) => ({
          ...attached,
          // `ready` after a second, then the replay of what the journal holds.
          replayTarget: Effect.sleep("1 second").pipe(Effect.as(Option.some(6n))),
          output: Stream.fromEffect(Deferred.await(replayStarts)).pipe(
            Stream.flatMap(() => attached.output),
          ),
        })),
    };
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* host.rehydrate({
        process: new SessionProcess({ ...agentProcess, providerSessionId: "thread-1" }),
        pipe,
        cwd: "/workspace/repo",
        permissionMode: "bypass",
        launchedWithLoginOf: "owner-1",
        hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
      });
      yield* settled;
      yield* TestClock.adjust("600 millis");
      yield* settled;
      expect(world.turns.get(queued.id)?.status).toBe("queued");
      yield* TestClock.adjust("600 millis");
      yield* settled;
      // The boundary is known and the replay has not run: the turn still waits.
      expect(world.turns.get(queued.id)?.status).toBe("queued");
      yield* Deferred.succeed(replayStarts, undefined);
      yield* settled;
      yield* TestClock.adjust("100 millis");
      yield* waitUntil(() => world.turns.get(queued.id)?.providerTurnId === "turn-c");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("dispatches once a rehydrate has handled every record before the journal's end", () => {
    const world = makeConversationWorld();
    for (const id of ["turn-a", "turn-b"]) {
      const row = world.seed(id);
      world.turns.set(row.id, new AgentTurn({ ...row, status: "completed", providerTurnId: id }));
    }
    const peer = makePipe(["turn-c"]);
    earlierTurns(peer);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* rehydrateCodex(host, peer.pipe, 6n);
      yield* settled;
      const sending = yield* host
        .submitTurn(sessionId, "after the restart", "user-1")
        .pipe(Effect.forkChild);
      yield* settled;
      // Well inside the quiet window: the platform said where the replay ends.
      yield* TestClock.adjust("100 millis");
      const sent = yield* Fiber.join(sending);
      yield* waitUntil(() => world.turns.get(sent.id)?.providerTurnId === "turn-c");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  const startedA = JSON.stringify({
    method: "turn/started",
    params: { threadId: "thread-1", turn: { id: "turn-a" } },
  });
  const completedA = JSON.stringify({
    method: "turn/completed",
    params: { threadId: "thread-1", turn: { id: "turn-a", status: "completed" } },
  });
  const half = Math.floor(completedA.length / 2);
  const replays = [
    {
      name: "a record split across chunks",
      recorded: completedA.slice(0, half),
      rest: `${completedA.slice(half)}\n`,
    },
    {
      name: "a partial tail",
      recorded: `${startedA}\n${completedA.slice(0, half)}`,
      rest: `${completedA.slice(half)}\n`,
    },
    { name: "a delayed projection", recorded: `${startedA}\n${completedA}\n`, rest: null },
  ];
  for (const replay of replays) {
    it.live(`admits a rehydrated steer only after ${replay.name} is projected`, () => {
      const world = makeConversationWorld();
      const target = world.seed("target");
      world.turns.set(
        target.id,
        new AgentTurn({ ...target, status: "running", providerTurnId: "turn-a", startedAt: now() }),
      );
      const projected = Effect.runSync(Deferred.make<void>());
      if (replay.rest === null) world.admission.beforeComplete = Deferred.await(projected);
      const peer = makePipe(["fallback"]);
      const steerFrames = () => peer.written.filter((request) => request.method === "turn/steer");
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* rehydrateCodex(host, peer.pipe);
        peer.pushRaw(replay.recorded);
        const steering = yield* sendSteer(host, {
          turnId: target.id,
          sender: "user-1",
          input: "after replay",
        }).pipe(Effect.forkChild);
        // The replay gate watches on the live clock: a quiet spell of the replay passes, and still
        // nothing is sent.
        yield* Effect.sleep(REPLAY_QUIET);
        expect(steerFrames()).toEqual([]);
        const saved = (yield* world.steerStore.turns.listConversationTurns(sessionId)).flatMap(
          (turn) => turn.steers,
        );
        expect(saved.map((steer) => steer.delivery)).toEqual([{ _tag: "Sending" }]);
        if (replay.rest === null) yield* Deferred.succeed(projected, undefined);
        else peer.pushRaw(replay.rest);
        const receipt = yield* Fiber.join(steering);
        expect(receipt.delivery).toEqual({
          _tag: "Queued",
          turnId: receipt.queuedTurnId,
          reason: "turn-ended",
        });
        expect(world.turns.get(target.id)?.status).toBe("completed");
        expect(steerFrames()).toEqual([]);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    });
  }

  it.live("carries words for an ended turn at once while a partial tail holds steers", () => {
    const world = makeConversationWorld();
    const ended = world.seed("ended");
    world.turns.set(
      ended.id,
      new AgentTurn({ ...ended, status: "completed", providerTurnId: "turn-a", endedAt: now() }),
    );
    const queued = world.seed("queued");
    const peer = makePipe([], { start: () => Promise.resolve() });
    peer.push({ id: "earlier", result: {} });
    peer.pushRaw('{"id":"bef');
    const starts = () => peer.written.filter((request) => request.method === "turn/start");
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* rehydrateCodex(host, peer.pipe);
      const steering = yield* sendSteer(host, {
        turnId: ended.id,
        sender: "user-1",
        input: "after it ended",
      }).pipe(Effect.forkChild);
      yield* waitUntil(() => starts().length === 1);
      expect(world.turns.get(queued.id)?.status).toBe("running");
      const receipt = yield* Fiber.join(steering).pipe(Effect.timeout("1 second"));
      expect(receipt.delivery).toEqual({
        _tag: "Queued",
        turnId: receipt.queuedTurnId,
        reason: "turn-ended",
      });
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("queues a steer whose rehydrated process never finishes its last record", () => {
    const world = makeConversationWorld();
    const target = world.seed("target");
    world.turns.set(
      target.id,
      new AgentTurn({ ...target, status: "running", providerTurnId: "turn-a", startedAt: now() }),
    );
    const peer = makePipe([]);
    peer.push({ id: "earlier", result: {} });
    peer.pushRaw('{"id":"bef');
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* rehydrateCodex(host, peer.pipe);
      const steering = yield* sendSteer(host, {
        turnId: target.id,
        sender: "user-1",
        input: "while replaying",
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      const receipt = yield* Fiber.join(steering);
      expect(receipt.delivery).toEqual({
        _tag: "Queued",
        turnId: receipt.queuedTurnId,
        reason: "replaying",
      });
      expect(peer.written.filter((request) => request.method === "turn/steer")).toEqual([]);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect(
    "saves exact steer text, acknowledges the expected turn, and deduplicates retries",
    () => {
      const world = makeConversationWorld();
      const turn = world.seed("start");
      const peer = makePipe(["native"]);
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, peer.pipe);
        const input = {
          turnId: turn.id,
          sender: "user-1",
          input: "  keep this\n",
          clientSteerId: crypto.randomUUID(),
        };
        const receipt = yield* sendSteer(host, input);
        expect(receipt.delivery).toEqual({ _tag: "Accepted", evidence: "provider-acknowledged" });
        expect(receipt.input).toBe(input.input);
        expect(yield* sendSteer(host, { ...input })).toEqual(receipt);
        const steers = peer.written.filter((frame) => frame.method === "turn/steer");
        expect(steers).toHaveLength(1);
        expect(steers[0]?.params).toEqual({
          threadId: "thread-1",
          clientUserMessageId: receipt.id,
          expectedTurnId: "native",
          input: [{ type: "text", text: input.input }],
        });
        expect(peer.written.filter((frame) => frame.method === "turn/start")).toHaveLength(1);
        expect(world.turns.get(turn.id)).toMatchObject({
          status: "running",
          billedUserId: "owner-1",
          input: "start",
        });
        // Codex takes the words at its next step, recording them under the steer's id.
        expect(receipt.takenAt).toBeNull();
        const saved = () =>
          world.steerStore.turns
            .listConversationTurns(sessionId)
            .pipe(Effect.map((all) => all.flatMap((each) => each.steers)[0]));
        peer.push({
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "native",
            item: {
              type: "userMessage",
              id: "user-steer",
              clientId: receipt.id,
              content: [{ type: "text", text: input.input }],
            },
          },
        });
        let taken = yield* saved();
        for (let tries = 0; taken?.takenAt == null && tries < 1000; tries += 1) {
          yield* Effect.yieldNow;
          taken = yield* saved();
        }
        expect(taken?.takenAt).toBeInstanceOf(Date);
        expect(taken?.delivery).toEqual(receipt.delivery);
        yield* host.detach(processId);
        expect((yield* sendSteer(host, input)).id).toEqual(receipt.id);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  for (const [message, code, reason] of [
    ["no active turn to steer", -32600, "no-active-turn"],
    ["expected active turn id `native` but found `new`", -32600, "target-changed"],
    ["cannot steer a review turn", -32600, "review-turn"],
    ["cannot steer a compact turn", -32600, "compact-turn"],
    ["active turn uses a different output schema", -32600, "output-schema"],
    ["input must not be empty", -32600, "invalid-input"],
    ["Server is draining; retry after reconnecting", -32600, "server-draining"],
    ["Method not found", -32601, "unsupported"],
  ] as const)
    it.effect(`queues a definite ${reason} refusal exactly once`, () => {
      const world = makeConversationWorld();
      const turn = world.seed("start");
      const peer = makePipe(["native"], {
        steer: (request, push) => {
          push({ id: request.id, error: { code, message } });
          return Promise.resolve();
        },
      });
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, peer.pipe);
        const input = {
          turnId: turn.id,
          sender: "user-1",
          input: "next words",
          clientSteerId: crypto.randomUUID(),
        };
        const receipt = yield* sendSteer(host, input);
        expect(receipt.delivery).toEqual({ _tag: "Queued", turnId: receipt.queuedTurnId, reason });
        expect(world.turns.get(receipt.queuedTurnId ?? turn.id)).toMatchObject({
          input: input.input,
          author: input.sender,
          status: "queued",
        });
        expect(yield* sendSteer(host, input)).toEqual(receipt);
        expect(world.turns.size).toBe(2);
        expect(peer.written.filter((frame) => frame.method === "turn/steer")).toHaveLength(1);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    });

  for (const status of ["queued", "completed", "interrupted", "failed", "cancelled"] as const)
    it.effect(`carries words targeting a ${status} turn without steering another turn`, () => {
      const world = makeConversationWorld();
      world.seed("running");
      const target = world.seed("older");
      world.turns.set(target.id, new AgentTurn({ ...target, status }));
      const peer = makePipe(["native"]);
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, peer.pipe);
        const receipt = yield* sendSteer(host, {
          turnId: target.id,
          input: "keep me",
          sender: "user-1",
        });
        expect(receipt.delivery).toEqual({
          _tag: "Queued",
          turnId: receipt.queuedTurnId,
          reason: status === "queued" ? "not-running" : "turn-ended",
        });
        expect(peer.written.filter((frame) => frame.method === "turn/steer")).toHaveLength(0);
        expect(world.turns.get(receipt.queuedTurnId ?? target.id)?.input).toBe("keep me");
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    });

  if (via === "turn") {
    it.effect(
      "refuses unknown turns, non-senders, no sender, blank input and no live process before admission",
      () => {
        const world = makeConversationWorld();
        const turn = world.seed("start");
        return Effect.gen(function* () {
          const host = yield* hostAndTurns;
          const base = { turnId: turn.id, input: "words", sender: "user-1" };
          expect(
            (yield* sendSteer(host, { ...base, turnId: AgentTurnId.make("missing") }).pipe(
              Effect.flip,
            ))._tag,
          ).toBe("AgentTurnNotFoundError");
          expect((yield* sendSteer(host, { ...base, input: " \n\t" }).pipe(Effect.flip))._tag).toBe(
            "InvalidTurnSteerError",
          );
          expect(
            yield* sendSteer(host, { ...base, sender: "owner-1" }).pipe(Effect.flip),
          ).toMatchObject({ _tag: "TurnSteerForbiddenError", reason: "not-sender" });
          expect((yield* sendSteer(host, base).pipe(Effect.flip))._tag).toBe(
            "ProtocolHostNotLiveError",
          );
          world.turns.set(turn.id, new AgentTurn({ ...turn, author: null }));
          expect(yield* sendSteer(host, base).pipe(Effect.flip)).toMatchObject({
            _tag: "TurnSteerForbiddenError",
            reason: "no-sender",
          });
          expect(
            (yield* world.steerStore.turns.listConversationTurns(sessionId))[0]?.steers,
          ).toEqual([]);
        }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
      },
    );
  }
  it.effect("keeps words as NotSent when a Stop detaches the process as they are queued", () => {
    const world = makeConversationWorld();
    const ended = world.seed("ended");
    world.turns.set(ended.id, new AgentTurn({ ...ended, status: "completed", endedAt: now() }));
    const peer = makePipe([]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      world.admission.beforeSteerQueue = host.detach(processId);
      const receipt = yield* sendSteer(host, {
        turnId: ended.id,
        sender: "user-1",
        input: "after the stop",
      });
      expect(yield* host.has(processId)).toBe(false);
      expect(receipt).toMatchObject({
        input: "after the stop",
        delivery: { _tag: "NotSent", reason: "turn-ended" },
        queuedTurnId: null,
      });
      expect(
        [...world.turns.values()].filter((turn) => turn.status === "queued").map((t) => t.input),
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("leaves a carried steer's turn to the successor that took it", () => {
    const world = makeConversationWorld();
    const ended = world.seed("ended");
    world.turns.set(ended.id, new AgentTurn({ ...ended, status: "completed", endedAt: now() }));
    const successor = new SessionProcess({
      ...agentProcess,
      id: SessionProcessId.make("process-2"),
    });
    const busy = world.seed("the successor's own turn");
    world.turns.set(
      busy.id,
      new AgentTurn({
        ...busy,
        processId: successor.id,
        status: "running",
        providerTurnId: "busy",
        startedAt: now(),
      }),
    );
    const peer = makePipe([]);
    const next = makePipe([]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      world.admission.afterSteerQueue = Effect.gen(function* () {
        world.admission.afterSteerQueue = Effect.void;
        yield* host.detach(processId);
        yield* host
          .attach({
            process: successor,
            pipe: pipeOf(next.pipe),
            cwd: "/workspace/repo",
            permissionMode: "bypass",
            launchedWithLoginOf: "owner-1",
            hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
          })
          .pipe(Effect.orDie);
      });
      const receipt = yield* sendSteer(host, {
        turnId: ended.id,
        sender: "user-1",
        input: "carried",
      });
      expect(receipt.delivery).toEqual({
        _tag: "Queued",
        turnId: receipt.queuedTurnId,
        reason: "turn-ended",
      });
      expect(world.turns.get(receipt.queuedTurnId ?? ended.id)).toMatchObject({
        input: "carried",
        processId: successor.id,
        status: "queued",
      });
      yield* host.detach(successor.id);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer, [agentProcess, successor])));
  });

  it.effect("leaves another Mend's Sending steer alone when the host starts", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const { steer } = Effect.runSync(
      world.steerStore.steers.admitTurnSteer({
        turnId: turn.id,
        author: "user-1",
        input: "in flight elsewhere",
        clientSteerId: null,
      }),
    );
    return Effect.gen(function* () {
      yield* hostAndTurns;
      const steers = (yield* world.steerStore.turns.listConversationTurns(sessionId)).flatMap(
        (row) => row.steers,
      );
      expect(steers.map((row) => [row.id, row.delivery])).toEqual([
        [steer.id, { _tag: "Sending" }],
      ]);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect(
    "settles a delivery that dies as Unknown, never leaving it Sending, and fails the send",
    () => {
      const world = makeConversationWorld();
      const ended = world.seed("ended");
      world.turns.set(ended.id, new AgentTurn({ ...ended, status: "completed", endedAt: now() }));
      world.admission.beforeSteerQueue = Effect.die("database went away");
      const peer = makePipe([]);
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, peer.pipe);
        const attempt = yield* sendSteer(host, {
          turnId: ended.id,
          sender: "user-1",
          input: "lost in delivery",
        }).pipe(Effect.exit);
        // A defect is a bug, not storage away: a message's send fails on it as a steer's does.
        expect(attempt._tag).toBe("Failure");
        const steers = (yield* world.steerStore.turns.listConversationTurns(sessionId)).flatMap(
          (row) => row.steers,
        );
        expect(steers.map((row) => [row.input, row.delivery])).toEqual([
          ["lost in delivery", { _tag: "Unknown", reason: "failed" }],
        ]);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.effect("refuses a reused steer key that names another turn or other words", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const other = world.seed("other");
    world.turns.set(other.id, new AgentTurn({ ...other, status: "completed", endedAt: now() }));
    const peer = makePipe(["native"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const input = {
        turnId: turn.id,
        sender: "user-1",
        input: "first words",
        clientSteerId: crypto.randomUUID(),
      };
      const receipt = yield* sendSteer(host, input);
      for (const reuse of [
        ...(via === "turn" ? [{ ...input, turnId: other.id }] : []),
        { ...input, input: "other words" },
        { ...input, clientSteerId: input.clientSteerId.toUpperCase(), input: "other words" },
      ]) {
        expect(yield* sendSteer(host, reuse).pipe(Effect.flip)).toMatchObject({
          _tag: via === "turn" ? "TurnSteerKeyConflictError" : "MessageKeyConflictError",
        });
      }
      expect(
        yield* sendSteer(host, { ...input, clientSteerId: input.clientSteerId.toUpperCase() }),
      ).toEqual(receipt);
      expect(peer.written.filter((frame) => frame.method === "turn/steer")).toHaveLength(1);
      expect(
        (yield* world.steerStore.turns.listConversationTurns(sessionId)).flatMap(
          (each) => each.steers,
        ),
      ).toEqual([new ConversationSteer({ ...receipt, clientMessageId: null })]);
      expect(world.turns.size).toBe(2);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("keeps an uncertain delivery and never queues or resends it", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const peer = makePipe(["native"], {
      steer: () => Promise.reject(new Error("pipe write failed")),
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const input = {
        turnId: turn.id,
        input: "keep uncertain words",
        sender: "user-1",
        clientSteerId: crypto.randomUUID(),
      };
      const receipt = yield* sendSteer(host, input);
      expect(receipt.delivery).toEqual({ _tag: "Unknown", reason: "uncertain" });
      expect(yield* sendSteer(host, input)).toEqual(receipt);
      expect(world.turns.size).toBe(1);
      expect(
        (yield* world.steerStore.turns.listConversationTurns(sessionId))[0]?.steers[0]?.input,
      ).toBe(input.input);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("keeps words as NotSent when definite non-delivery cannot be queued", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const peer = makePipe(["native"], {
      steer: (request, push) => {
        world.admission.stopping = true;
        push({ id: request.id, error: { code: -32600, message: "no active turn to steer" } });
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const receipt = yield* sendSteer(host, {
        turnId: turn.id,
        input: "still readable",
        sender: "user-1",
      });
      expect(receipt).toMatchObject({
        input: "still readable",
        delivery: { _tag: "NotSent", reason: "no-active-turn" },
        queuedTurnId: null,
      });
      expect(world.turns.size).toBe(1);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("waits for the provider bind while dispatch holds its permit", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const starts: Array<PeerRequest> = [];
    const peer = makePipe([], {
      start: (request) => {
        starts.push(request);
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      const attaching = yield* attachCodex(host, peer.pipe).pipe(Effect.forkChild);
      yield* waitUntil(() => starts.length === 1);
      const steering = yield* sendSteer(host, {
        turnId: turn.id,
        sender: "user-1",
        input: "during dispatch",
      }).pipe(Effect.forkChild);
      yield* waitUntil(() => world.turns.get(turn.id)?.status === "running");
      peer.push({ id: starts[0]?.id, result: { turn: { id: "native" } } });
      yield* Fiber.join(attaching);
      yield* TestClock.adjust("100 millis");
      expect((yield* Fiber.join(steering)).delivery._tag).toBe("Accepted");
      expect(
        peer.written.filter((frame) => frame.method === "turn/steer")[0]?.params?.expectedTurnId,
      ).toBe("native");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("queues after the bounded bind wait without waiting on the dispatch permit", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const starts: Array<PeerRequest> = [];
    const peer = makePipe([], {
      start: (request) => {
        starts.push(request);
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const admitted = yield* Deferred.make<void>();
      world.admission.afterSteerAdmit = Deferred.succeed(admitted, undefined).pipe(Effect.asVoid);
      const host = yield* hostAndTurns;
      const attaching = yield* attachCodex(host, peer.pipe).pipe(Effect.forkChild);
      yield* waitUntil(() => starts.length === 1);
      const steering = yield* sendSteer(host, {
        turnId: turn.id,
        sender: "user-1",
        input: "after bind timeout",
      }).pipe(Effect.forkChild);
      yield* Deferred.await(admitted);
      yield* TestClock.adjust("4 seconds");
      const receipt = yield* Fiber.join(steering);
      expect(receipt.delivery).toEqual({
        _tag: "Queued",
        turnId: receipt.queuedTurnId,
        reason: "not-acknowledged",
      });
      expect(peer.written.filter((frame) => frame.method === "turn/steer")).toHaveLength(0);
      peer.push({ id: starts[0]?.id, result: { turn: { id: "native" } } });
      yield* Fiber.join(attaching);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect(
    "finishes delivery after the caller disconnects and completion wins before the RPC reply",
    () => {
      const world = makeConversationWorld();
      const turn = world.seed("start");
      const next = world.seed("next");
      const requests: Array<PeerRequest> = [];
      const peer = makePipe(["native", "next-native"], {
        steer: (request) => {
          requests.push(request);
          return Promise.resolve();
        },
      });
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, peer.pipe);
        const input = {
          turnId: turn.id,
          sender: "user-1",
          input: "persist after disconnect",
          clientSteerId: crypto.randomUUID(),
        };
        const caller = yield* sendSteer(host, input).pipe(Effect.forkChild);
        yield* waitUntil(() => requests.length === 1);
        yield* host.interruptTurn(turn.id);
        expect(peer.interrupted).toEqual(["native"]);
        yield* Fiber.interrupt(caller);
        const sending = yield* sendSteer(host, input);
        expect(sending.delivery._tag).toBe("Sending");
        peer.push({
          method: "turn/completed",
          params: { threadId: "thread-1", turn: { id: "native", status: "completed" } },
        });
        yield* waitUntil(() => world.turns.get(turn.id)?.status === "completed");
        expect(world.turns.get(next.id)?.status).toBe("queued");
        peer.push({ id: requests[0]?.id, result: { turnId: "native" } });
        yield* waitUntil(() => world.turns.get(next.id)?.providerTurnId === "next-native");
        const receipt = yield* sendSteer(host, input);
        expect(receipt.id).toBe(sending.id);
        expect(receipt.delivery).toEqual({ _tag: "Accepted", evidence: "provider-acknowledged" });
        expect(world.turns.get(turn.id)?.status).toBe("completed");
        expect(requests).toHaveLength(1);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.effect("orders concurrent steer attempts and their saved ordinals", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const requests: Array<PeerRequest> = [];
    const peer = makePipe(["native"], {
      steer: (request) => {
        requests.push(request);
        return Promise.resolve();
      },
    });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const first = yield* sendSteer(host, {
        turnId: turn.id,
        sender: "user-1",
        input: "first",
      }).pipe(Effect.forkChild);
      yield* waitUntil(() => requests.length === 1);
      const second = yield* sendSteer(host, {
        turnId: turn.id,
        sender: "user-1",
        input: "second",
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("100 millis");
      expect(requests).toHaveLength(1);
      peer.push({ id: requests[0]?.id, result: { turnId: "native" } });
      yield* waitUntil(() => requests.length === 2);
      peer.push({ id: requests[1]?.id, result: { turnId: "native" } });
      const receipts = yield* Effect.all([Fiber.join(first), Fiber.join(second)]);
      expect(
        receipts.map((receipt) => [receipt.ordinal, receipt.input, receipt.delivery._tag]),
      ).toEqual([
        [0, "first", "Accepted"],
        [1, "second", "Accepted"],
      ]);
      expect(requests.map((request) => request.params?.input)).toEqual([
        [{ type: "text", text: "first" }],
        [{ type: "text", text: "second" }],
      ]);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  if (via === "message")
    it.effect("refuses words still waiting for admission when the last process stops", () => {
      const world = makeConversationWorld();
      const turn = world.seed("start");
      const requests: Array<PeerRequest> = [];
      const peer = makePipe(["native"], {
        steer: (request) => {
          requests.push(request);
          return Promise.resolve();
        },
      });
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, peer.pipe);
        const first = yield* sendSteer(host, {
          turnId: turn.id,
          sender: "user-1",
          input: "already admitted",
        }).pipe(Effect.forkChild);
        yield* waitUntil(() => requests.length === 1);
        const pending = yield* sendSteer(host, {
          turnId: turn.id,
          sender: "user-1",
          input: "still waiting",
          clientSteerId: crypto.randomUUID(),
        }).pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        yield* host.detach(processId);
        yield* Fiber.join(first);
        expect(yield* Fiber.join(pending)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ProtocolHostNotLiveError" },
        });
        expect(
          (yield* world.steerStore.turns.listConversationTurns(sessionId)).flatMap((row) =>
            row.steers.map((steer) => steer.input),
          ),
        ).toEqual(["already admitted"]);
        expect(requests).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    });

  it.live("delivers a delayed first admission before a second caller is admitted", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const peer = makePipe(["native"]);
    const steerFrames = () => peer.written.filter((request) => request.method === "turn/steer");
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const released = yield* Deferred.make<void>();
      let admissions = 0;
      world.admission.afterSteerAdmit = Effect.suspend(() =>
        admissions++ === 0 ? Deferred.await(released) : Effect.void,
      );
      const first = yield* sendSteer(host, {
        turnId: turn.id,
        sender: "user-1",
        input: "first",
      }).pipe(Effect.forkChild);
      yield* waitUntil(() => admissions === 1);
      const second = yield* sendSteer(host, {
        turnId: turn.id,
        sender: "user-1",
        input: "second",
      }).pipe(Effect.forkChild);
      yield* settled;
      expect(admissions).toBe(1);
      expect(steerFrames()).toEqual([]);
      yield* Deferred.succeed(released, undefined);
      const receipts = yield* Effect.all([Fiber.join(first), Fiber.join(second)]);
      expect(
        receipts.map((receipt) => [receipt.ordinal, receipt.input, receipt.delivery._tag]),
      ).toEqual([
        [0, "first", "Accepted"],
        [1, "second", "Accepted"],
      ]);
      expect(steerFrames().map((request) => request.params?.input)).toEqual([
        [{ type: "text", text: "first" }],
        [{ type: "text", text: "second" }],
      ]);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("steers the turn's own process when a newer live process exists", () => {
    const world = makeConversationWorld();
    const target = world.seed("target");
    const other = new SessionProcess({ ...agentProcess, id: SessionProcessId.make("process-2") });
    const newerTurn = world.seed("newer");
    world.turns.set(newerTurn.id, new AgentTurn({ ...newerTurn, processId: other.id }));
    const original = makePipe(["original-native"]);
    const newer = makePipe(["newer-native"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, original.pipe);
      yield* host.attach({
        process: other,
        pipe: pipeOf(newer.pipe),
        cwd: "/workspace/repo",
        permissionMode: "bypass",
        launchedWithLoginOf: "owner-1",
        hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
      });
      const receipt = yield* sendSteer(host, {
        turnId: target.id,
        sender: "user-1",
        input: "only the original",
      });
      expect(receipt.delivery._tag).toBe("Accepted");
      expect(
        original.written
          .filter((frame) => frame.method === "turn/steer")
          .map((frame) => frame.params?.expectedTurnId),
      ).toEqual(["original-native"]);
      expect(newer.written.filter((frame) => frame.method === "turn/steer")).toEqual([]);
      expect(world.turns.get(newerTurn.id)?.providerTurnId).toBe("newer-native");
      yield* host.detach(processId);
      yield* host.detach(other.id);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer, [agentProcess, other])));
  });

  it.effect(
    "queues without a wire attempt when the adapter has no active steering capability",
    () => {
      const world = makeConversationWorld();
      const turn = world.seed("start");
      const peer = makePipe(["native"]);
      const start = CodexAdapter.start;
      const adapter = vi.spyOn(CodexAdapter, "start").mockImplementation((transport, options) =>
        start(transport, options).pipe(
          Effect.map((session) => ({
            ...session,
            activeSteering: { supported: false, interruptsTools: false },
          })),
        ),
      );
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, peer.pipe);
        const receipt = yield* sendSteer(host, {
          turnId: turn.id,
          sender: "user-1",
          input: "for an unsupported harness",
        });
        expect(receipt.delivery).toEqual({
          _tag: "Queued",
          turnId: receipt.queuedTurnId,
          reason: "unsupported",
        });
        expect(peer.written.filter((frame) => frame.method === "turn/steer")).toEqual([]);
        expect(
          [...world.turns.values()].find((row) => row.id === receipt.queuedTurnId)?.input,
        ).toBe("for an unsupported harness");
        yield* host.detach(processId);
      }).pipe(
        Effect.scoped,
        Effect.provide(hostLayer(world.layer)),
        Effect.ensuring(Effect.sync(() => adapter.mockRestore())),
      );
    },
  );

  it.effect("ends a turn once: a later completion of the ended turn reports nothing again", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const peer = makePipe(["native"]);
    const completions: Array<AgentTurn> = [];
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* host.attach({
        process: agentProcess,
        pipe: pipeOf(peer.pipe),
        cwd: "/workspace/repo",
        permissionMode: "bypass",
        launchedWithLoginOf: "owner-1",
        hooks: {
          onRequestChanged: () => Effect.void,
          onTurnCompleted: (ended) =>
            Effect.sync(() => {
              completions.push(ended);
            }),
        },
      });
      peer.push(nativeCompleted("interrupted"));
      yield* waitUntil(() => completions.length === 1);
      peer.push(nativeCompleted("completed"));
      // A record after it shows the second completion was read.
      peer.push({ method: "idle/notification", params: {} });
      yield* settled;
      expect(completions.map((ended) => ended.status)).toEqual(["interrupted"]);
      expect(world.cancelSweeps).toEqual([turn.id]);
      expect(world.turns.get(turn.id)?.status).toBe("interrupted");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  const claudeProcess = new SessionProcess({ ...agentProcess, harness: "claude", label: "claude" });
  const attachClaude = (
    host: HostAndTurns,
    peer: ReturnType<typeof makeClaudePipe>,
    onTurnCompleted: (turn: AgentTurn) => Effect.Effect<void> = () => Effect.void,
  ) =>
    host.attach({
      process: claudeProcess,
      pipe: pipeOf(peer.pipe),
      cwd: "/workspace/repo",
      permissionMode: "bypass",
      launchedWithLoginOf: "owner-1",
      hooks: { onRequestChanged: () => Effect.void, onTurnCompleted },
    });
  const aborted = {
    type: "result",
    subtype: "error_during_execution",
    uuid: "abort",
    terminal_reason: "aborted_tools",
    errors: ["tools aborted"],
    usage: { input_tokens: 10, output_tokens: 2 },
  };
  const continued = { type: "system", subtype: "init", uuid: "continued" };
  const finished = {
    type: "result",
    subtype: "success",
    uuid: "finished",
    usage: { input_tokens: 20, output_tokens: 3 },
  };
  const marker = {
    type: "system",
    subtype: "task_started",
    task_id: "marker",
    task_type: "local_workflow",
    description: "marker task",
  };

  it.effect("detaching Claude leaves its open turns for the caller to cancel", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const queued = world.seed("next");
    const peer = makeClaudePipe();
    const completions: Array<AgentTurn> = [];
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachClaude(host, peer, (ended) =>
          Effect.sync(() => {
            completions.push(ended);
          }),
        );
        expect(world.turns.get(turn.id)?.status).toBe("running");
        yield* host.detach(processId);
        yield* peer.outputEnded;
        yield* Effect.yieldNow;
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
      expect(completions).toEqual([]);
      expect(world.turns.get(turn.id)).toMatchObject({ status: "running", error: null });
      yield* Effect.gen(function* () {
        const conversations = yield* ConversationDispatchRepo;
        yield* conversations.cancelOpenForProcess(processId);
      }).pipe(Effect.provide(world.layer));
      expect(world.turns.get(turn.id)).toMatchObject({ status: "cancelled", error: null });
      expect(world.turns.get(queued.id)).toMatchObject({ status: "cancelled", error: null });
    });
  });

  it.effect("projects a steered answer without waiting behind every superseded text delta", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const peer = makeClaudePipe();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      const completed = yield* Deferred.make<void>();
      yield* attachClaude(host, peer, (ended) =>
        ended.status === "completed"
          ? Effect.asVoid(Deferred.succeed(completed, undefined))
          : Effect.void,
      );
      // A blocked first write must not block decoding the remaining 550 snapshots.
      // Await the pipe's consumption acknowledgement, independent of wall/virtual time.
      const release = yield* Deferred.make<void>();
      world.admission.beforeUpsert = Deferred.await(release);
      yield* sendSteer(host, { turnId: turn.id, sender: "user-1", input: "Only PINEAPPLE" });
      const push = (event: unknown) => peer.push({ type: "stream_event", event });
      push({ type: "message_start" });
      push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      for (let i = 0; i < 550; i += 1)
        push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } });
      yield* push({ type: "content_block_stop", index: 0 });
      peer.push(aborted);
      peer.push(continued);
      push({ type: "message_start" });
      push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      push({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "PINEAPPLE" },
      });
      push({ type: "content_block_stop", index: 0 });
      peer.push(finished);
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(completed);
      expect(world.itemWrites.length).toBeLessThan(14);
      expect([...world.items.values()].some((item) => item.text === "PINEAPPLE")).toBe(true);
      expect(world.turns.get(turn.id)?.status).toBe("completed");
      expect([...world.items.values()].some((item) => item.text === "x".repeat(550))).toBe(true);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("saves a streamed reply whose first write failed, and completes its turn", () => {
    // A database blip while an agent streams (a restart, a failover, a statement timeout) used
    // to be kept and replayed to every later item: the reader died without a word, and the turn
    // read "running" with nothing new until someone pressed Stop.
    const logs: Array<string> = [];
    const logLayer = Logger.layer([
      Logger.make((options) => {
        logs.push(String(options.message));
      }),
    ]);
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const peer = makeClaudePipe();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      const completed = yield* Deferred.make<void>();
      yield* attachClaude(host, peer, (ended) =>
        ended.status === "completed"
          ? Effect.asVoid(Deferred.succeed(completed, undefined))
          : Effect.void,
      );
      const failed = yield* Deferred.make<void>();
      let writes = 0;
      world.admission.beforeUpsert = Effect.suspend(() => {
        writes += 1;
        return writes === 1
          ? Deferred.succeed(failed, undefined).pipe(
              Effect.andThen(storageAway("connection terminated unexpectedly")),
            )
          : Effect.void;
      });
      const push = (event: unknown) => peer.push({ type: "stream_event", event });
      push({ type: "message_start" });
      push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "back " } });
      yield* Deferred.await(failed);
      // Storage answers again by the next attempt, a second later.
      yield* TestClock.adjust("1 second");
      push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "again" } });
      yield* push({ type: "content_block_stop", index: 0 });
      peer.push(finished);
      yield* Deferred.await(completed);
      expect([...world.items.values()].map((item) => item.text)).toEqual(["back again"]);
      expect(world.turns.get(turn.id)?.status).toBe("completed");
      expect(logs.filter((line) => line.includes("not saved · retrying"))).toHaveLength(1);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)), Effect.provide(logLayer));
  });

  it.effect("saves a streamed reply once storage takes writes again after a typed failure", () => {
    const logs: Array<string> = [];
    const logLayer = Logger.layer([
      Logger.make((options) => {
        logs.push(String(options.message));
      }),
    ]);
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const peer = makeClaudePipe();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      const completed = yield* Deferred.make<void>();
      yield* attachClaude(host, peer, (ended) =>
        ended.status === "completed"
          ? Effect.asVoid(Deferred.succeed(completed, undefined))
          : Effect.void,
      );
      const failed = yield* Deferred.make<void>();
      let writes = 0;
      world.admission.beforeUpsert = Effect.suspend(() => {
        writes += 1;
        return writes <= 2
          ? Deferred.succeed(failed, undefined).pipe(
              Effect.andThen(
                Effect.fail(
                  new StorageUnavailable({
                    operation: "upsertItem",
                    message: "the database is restarting",
                    cause: null,
                  }),
                ),
              ),
            )
          : Effect.void;
      });
      const push = (event: unknown) => peer.push({ type: "stream_event", event });
      push({ type: "message_start" });
      push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "kept" } });
      yield* Deferred.await(failed);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("1 second");
      yield* push({ type: "content_block_stop", index: 0 });
      peer.push(finished);
      yield* Deferred.await(completed);
      expect([...world.items.values()].map((item) => item.text)).toEqual(["kept"]);
      expect(world.turns.get(turn.id)?.status).toBe("completed");
      expect(logs.filter((line) => line.includes("not saved · retrying"))).toHaveLength(2);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)), Effect.provide(logLayer));
  });

  it.effect(
    "drops a streamed item whose save hits a bug, once, and saves the items after it",
    () => {
      // A bug in projecting or saving an item fails it the same way every time. Retried a second
      // apart, it held every later item of the turn behind it for as long as the process ran.
      const logs: Array<string> = [];
      const logLayer = Logger.layer([
        Logger.make((options) => {
          logs.push(String(options.message));
        }),
      ]);
      const world = makeConversationWorld();
      const turn = world.seed("start");
      const peer = makeClaudePipe();
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        const completed = yield* Deferred.make<void>();
        yield* attachClaude(host, peer, (ended) =>
          ended.status === "completed"
            ? Effect.asVoid(Deferred.succeed(completed, undefined))
            : Effect.void,
        );
        const failed = yield* Deferred.make<void>();
        let writes = 0;
        world.admission.beforeUpsert = Effect.suspend(() => {
          writes += 1;
          return writes === 1
            ? Deferred.succeed(failed, undefined).pipe(
                Effect.andThen(Effect.die(new TypeError("Cannot read properties of undefined"))),
              )
            : Effect.void;
        });
        const push = (event: unknown) => peer.push({ type: "stream_event", event });
        push({ type: "message_start" });
        push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        push({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "first" },
        });
        yield* Deferred.await(failed);
        // However long it waits, the failed write is never tried again: it is dropped at once.
        yield* TestClock.adjust("30 seconds");
        expect(logs.filter((line) => line.includes("a streamed item was dropped"))).toHaveLength(1);
        push({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: " part" },
        });
        yield* push({ type: "content_block_stop", index: 0 });
        peer.push(finished);
        yield* Deferred.await(completed);
        expect([...world.items.values()].map((item) => item.text)).toEqual(["first part"]);
        expect(world.turns.get(turn.id)?.status).toBe("completed");
        expect(logs.filter((line) => line.includes("not saved · retrying"))).toHaveLength(0);
        expect(logs.filter((line) => line.includes("a streamed item was dropped"))).toHaveLength(1);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)), Effect.provide(logLayer));
    },
  );

  it.effect("marks item writes after a gap in the output, and none before it", () => {
    // The journal dropped a cold stretch of output: an item rebuilt from what follows holds only
    // its tail, and its write says so, so the fuller text stored is kept.
    const world = makeConversationWorld();
    world.seed("start");
    const peer = makeClaudePipe();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      const completed = yield* Deferred.make<void>();
      yield* attachClaude(host, peer, (ended) =>
        ended.status === "completed"
          ? Effect.asVoid(Deferred.succeed(completed, undefined))
          : Effect.void,
      );
      const push = (event: unknown) => peer.push({ type: "stream_event", event });
      push({ type: "message_start" });
      yield* push({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      yield* waitUntil(() => world.itemWrites.length > 0);
      const beforeGap = world.itemWrites.length;
      peer.skipRecords(5n);
      push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "tail" } });
      yield* push({ type: "content_block_stop", index: 0 });
      peer.push(finished);
      yield* Deferred.await(completed);
      const writes = world.itemWrites.map((write) => write.afterSkippedOutput);
      expect(writes.slice(0, beforeGap).every((skipped) => skipped === false)).toBe(true);
      expect(writes.length).toBeGreaterThan(beforeGap);
      expect(writes.slice(beforeGap).every((skipped) => skipped === true)).toBe(true);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect(
    "never joins the half line before a gap in the output to the half line after it",
    () => {
      const world = makeConversationWorld();
      world.seed("start");
      const peer = makeClaudePipe();
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        const completed = yield* Deferred.make<void>();
        yield* attachClaude(host, peer, (ended) =>
          ended.status === "completed"
            ? Effect.asVoid(Deferred.succeed(completed, undefined))
            : Effect.void,
        );
        const push = (event: unknown) => peer.push({ type: "stream_event", event });
        push({ type: "message_start" });
        push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        // A record ends inside one delta and the journal lost the records after it; the record
        // after the gap starts inside another. Joined, the halves parse as a delta neither sent.
        const cut = claudeTextDelta("lost|words");
        const at = cut.indexOf("|");
        peer.pushRaw(cut.slice(0, at));
        peer.skipRecords(3n);
        peer.pushRaw(`${cut.slice(at + 1)}\n${claudeTextDelta("kept")}\n`);
        yield* push({ type: "content_block_stop", index: 0 });
        peer.push(finished);
        yield* Deferred.await(completed);
        const reply = [...world.items.values()].find((item) => item.kind === "assistant-message");
        expect(reply?.text).toBe("kept");
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  const rehydrateClaude = (
    host: HostAndTurns,
    replay: ReturnType<typeof makeClaudePipe>,
    attachments?: PipeAttachments,
  ) =>
    host.rehydrate({
      process: new SessionProcess({ ...claudeProcess, providerSessionId: "claude-session" }),
      pipe: pipeOf(replay.pipe, attachments),
      cwd: "/workspace/repo",
      permissionMode: "bypass",
      launchedWithLoginOf: "owner-1",
      hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
    });

  it.live(
    "writes a replayed reply a few times on a rehydrate, and whole before its turn ends",
    () => {
      const world = makeConversationWorld();
      const running = storedTurn(world, "claude-running", "running");
      const replay = makeClaudePipe();
      const parts = Array.from({ length: 200 }, (_, i) => `${i} `);
      const push = (event: unknown) => replay.push({ type: "stream_event", event });
      push({ type: "message_start" });
      push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      for (const text of parts)
        push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
      push({ type: "content_block_stop", index: 0 });
      // The turn ended while Mend was down: its end is replayed with the rest.
      replay.push(finished);
      let wholeAtItsEnd = false;
      world.admission.beforeComplete = Effect.sync(() => {
        const reply = [...world.items.values()].find((item) => item.kind === "assistant-message");
        wholeAtItsEnd = reply?.text === parts.join("") && reply.status === "completed";
      });
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* rehydrateClaude(host, replay);
        yield* waitUntil(() => world.turns.get(running.id)?.status === "completed");
        expect(wholeAtItsEnd).toBe(true);
        // A locked write per replayed record took tens of seconds to restart a long session.
        expect(world.itemWrites.length).toBeLessThan(10);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.live("takes the next message after a restart whose replay lost a completed turn's end", () => {
    const world = makeConversationWorld();
    storedTurn(world, "claude-earlier", "completed");
    const replay = makeClaudePipe();
    // The journal kept only the end of the output: the earlier turn's result went with its start.
    replay.skipRecords(40n);
    replay.push({ type: "system", subtype: "session_state_changed", state: "idle" });
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* rehydrateClaude(host, replay);
      const sent = yield* host.submitTurn(sessionId, "after the restart", "user-1");
      yield* waitUntil(() => replay.sent.some((line) => line.includes("after the restart")));
      expect(world.turns.get(sent.id)?.status).toBe("running");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.live(
    "fails the rehydrate when its replay lost a completed turn's end ahead of an open turn",
    () => {
      const world = makeConversationWorld();
      storedTurn(world, "claude-earlier", "completed");
      storedTurn(world, "claude-running", "running");
      const replay = makeClaudePipe();
      replay.skipRecords(40n);
      // Whose words these are, the earlier turn's or the open one's, nothing left can say.
      replay.push({
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "?" } },
      });
      replay.push(finished);
      const attachments: PipeAttachments = { opened: 0, released: 0 };
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        // The engine relaunches by provider session id on this failure.
        const failure = yield* rehydrateClaude(host, replay, attachments).pipe(Effect.flip);
        expect(failure.message).toContain("cannot be lined up");
        expect(yield* host.has(processId)).toBe(false);
        expect(attachments.released).toBe(attachments.opened);
        expect(world.itemWrites).toEqual([]);
        expect([...world.turns.values()].map((turn) => turn.status)).toEqual([
          "completed",
          "running",
        ]);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.effect("keeps a long coalesced reply byte-exact before completing its turn", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const peer = makeClaudePipe();
    const parts = Array.from({ length: 550 }, (_, i) => `${i}: Ελληνικά 👩🏽‍💻 e\u0301 \r\n`);
    const expected = parts.join("");
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      const completed = yield* Deferred.make<void>();
      yield* attachClaude(host, peer, (ended) =>
        ended.status === "completed"
          ? Effect.asVoid(Deferred.succeed(completed, undefined))
          : Effect.void,
      );
      const release = yield* Deferred.make<void>();
      world.admission.beforeUpsert = Deferred.await(release);
      const push = (event: unknown) => peer.push({ type: "stream_event", event });
      push({ type: "message_start" });
      push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      for (const text of parts)
        push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
      yield* push({ type: "content_block_stop", index: 0 });
      let completedAfterFinalSnapshot = false;
      world.admission.beforeComplete = Effect.sync(() => {
        const final = [...world.items.values()].find((item) => item.kind === "assistant-message");
        expect(new TextEncoder().encode(final?.text ?? "")).toEqual(
          new TextEncoder().encode(expected),
        );
        expect(final?.status).toBe("completed");
        expect(world.itemWrites.at(-1)?.providerOutputSeq).toBe(553n);
        expect(world.itemWrites.at(-1)?.providerEventIndex).toBe(0);
        expect(world.itemWrites.length).toBeLessThan(parts.length);
        completedAfterFinalSnapshot = true;
      });
      peer.push(finished);
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(completed);
      expect(completedAfterFinalSnapshot).toBe(true);
      expect(world.turns.get(turn.id)?.status).toBe("completed");
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect(
    "hands each delta to watchers at once, and writes a streaming reply a few times",
    () => {
      const world = makeConversationWorld();
      world.seed("start");
      const peer = makeClaudePipe();
      const parts = Array.from({ length: 50 }, (_, i) => `${i} `);
      const stored = () =>
        [...world.items.values()].find((item) => item.kind === "assistant-message")?.text;
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        const scopes = yield* SessionScopeRegistry;
        const completed = yield* Deferred.make<void>();
        yield* attachClaude(host, peer, (ended) =>
          ended.status === "completed"
            ? Effect.asVoid(Deferred.succeed(completed, undefined))
            : Effect.void,
        );
        const push = (event: unknown) => peer.push({ type: "stream_event", event });
        const say = (text: string) =>
          push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
        push({ type: "message_start" });
        push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        for (const part of parts.slice(0, 24)) say(part);
        yield* say(parts[24] ?? "");
        // The clock has not moved: only the item's first snapshot is written yet.
        expect(world.itemWrites.length).toBeLessThanOrEqual(1);
        yield* TestClock.adjust(STREAMED_ITEM_WRITE_DELAY);
        yield* waitUntil(() => stored() === parts.slice(0, 25).join(""));
        expect(world.itemWrites).toHaveLength(2);

        for (const part of parts.slice(25)) say(part);
        yield* push({ type: "content_block_stop", index: 0 });
        peer.push(finished);
        // Finishing writes at once, with the clock still where it was.
        yield* Deferred.await(completed);
        expect(stored()).toBe(parts.join(""));
        expect(world.itemWrites.length).toBeLessThanOrEqual(3);

        // Every delta reached the conversation's feed, in order, and they rebuild the text.
        const epoch = yield* scopes.conversation(sessionId, null).pipe(
          Stream.runHead,
          Effect.map((frame) => Option.getOrThrow(frame).cursor.epoch),
        );
        const deltas = yield* scopes.conversation(sessionId, { epoch, seq: 0 }).pipe(
          Stream.filterMap((frame) =>
            frame.event.type === "item.delta" ? Result.succeed(frame.event) : Result.failVoid,
          ),
          Stream.take(parts.length),
          Stream.runCollect,
        );
        expect(deltas.map((event) => event.delta)).toEqual(parts);
        expect(deltas.reduce<string | null>((text, event) => applyItemDelta(text, event), "")).toBe(
          parts.join(""),
        );
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.effect("flushes a pending final snapshot when detaching during a long reply", () => {
    const world = makeConversationWorld();
    world.seed("start");
    const peer = makeClaudePipe();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachClaude(host, peer);
      const release = yield* Deferred.make<void>();
      world.admission.beforeUpsert = Deferred.await(release);
      const push = (event: unknown) => peer.push({ type: "stream_event", event });
      push({ type: "message_start" });
      push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      for (let i = 0; i < 550; i += 1)
        push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } });
      yield* push({ type: "content_block_stop", index: 0 });
      const detaching = yield* host.detachForHandOver(processId).pipe(Effect.forkChild);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(detaching);
      expect([...world.items.values()].map((item) => item.text)).toEqual(["x".repeat(550)]);
      expect(world.itemWrites.at(-1)?.providerOutputSeq).toBe(553n);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("keeps queued words when hand-over closes output before its final item flush", () => {
    const world = makeConversationWorld();
    world.seed("start");
    const peer = makeClaudePipe();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachClaude(host, peer);
      const queued = world.seed("restore default effort and answer this");
      const release = yield* Deferred.make<void>();
      const writing = yield* Deferred.make<void>();
      world.admission.beforeUpsert = Deferred.succeed(writing, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      peer.push({
        type: "assistant",
        message: { id: "last-answer", content: [{ type: "text", text: "previous answer" }] },
      });
      yield* Deferred.await(writing);
      const detaching = yield* host.detachForHandOver(processId).pipe(Effect.forkChild);
      yield* peer.outputEnded;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(detaching);
      expect(world.turns.get(queued.id)).toMatchObject({
        status: "queued",
        input: "restore default effort and answer this",
      });
      expect([...world.items.values()].map((item) => item.text)).toEqual(["previous answer"]);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("flushes the preceding item's final snapshot before an interleaved request", () => {
    const world = makeConversationWorld();
    world.seed("start");
    const peer = makeClaudePipe();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachClaude(host, peer);
      const release = yield* Deferred.make<void>();
      world.admission.beforeUpsert = Deferred.await(release);
      const push = (event: unknown) => peer.push({ type: "stream_event", event });
      push({ type: "message_start" });
      push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      for (let i = 0; i < 550; i += 1)
        push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } });
      yield* push({ type: "content_block_stop", index: 0 });
      const opened = yield* Deferred.make<void>();
      let openedAfterFinalSnapshot = false;
      world.admission.beforeRequest = Effect.sync(() => {
        expect(
          [...world.items.values()].map((item) => ({ text: item.text, status: item.status })),
        ).toEqual([{ text: "x".repeat(550), status: "completed" }]);
        openedAfterFinalSnapshot = true;
      }).pipe(Effect.andThen(Deferred.succeed(opened, undefined)));
      peer.push({
        type: "control_request",
        request_id: "permission-after-text",
        request: {
          subtype: "can_use_tool",
          tool_name: "Edit",
          input: { file_path: "/workspace/repo/a.ts" },
        },
      });
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(opened);
      expect(openedAfterFinalSnapshot).toBe(true);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("sends the next Claude turn after one whose start could not be recorded", () => {
    const world = makeConversationWorld();
    const peer = makeClaudePipe();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachClaude(host, peer);
      world.admission.beforeBind = once(
        Effect.sync(() => void world.seed("second")).pipe(
          Effect.andThen(Effect.die("the bind failed")),
        ),
      );
      yield* submit(host, "first").pipe(Effect.exit);
      expect(turnWith(world, "first")).toMatchObject({
        status: "failed",
        error: TURN_DELIVERY_UNCONFIRMED,
      });
      yield* waitUntil(() => Deferred.isDoneUnsafe(world.requeued));
      peer.push(finished);
      yield* waitUntil(() => (turnWith(world, "second")?.providerTurnId ?? null) !== null);
      expect(turnWith(world, "second")?.status).toBe("running");
      expect(userFrames(peer)).toHaveLength(2);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("never ends a turn it has not sent when Claude ends one Mend failed", () => {
    const world = makeConversationWorld();
    const peer = makeClaudePipe();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachClaude(host, peer);
      world.admission.beforeBind = once(Effect.die("the bind failed"));
      yield* submit(host, "first").pipe(Effect.exit);
      world.admission.afterClaim = once(
        Effect.sync(() => peer.push(finished)).pipe(Effect.andThen(settled)),
      );
      yield* submit(host, "second");
      expect(turnWith(world, "second")?.status).toBe("running");
      expect(turnWith(world, "second")?.providerTurnId).not.toBeNull();
      expect(userFrames(peer)).toHaveLength(2);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.live("never fails a turn Claude refused when putting it back failed once", () => {
    const world = makeConversationWorld();
    const peer = makeClaudePipe();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachClaude(host, peer);
      const gate = yield* Deferred.make<void>();
      world.admission.beforeHarnessTurn = Deferred.await(gate);
      peer.push({ type: "system", subtype: "init", uuid: "init-1" });
      yield* settled;
      world.admission.beforeRequeue = once(Effect.die("the requeue failed"));
      const second = yield* submit(host, "second").pipe(Effect.exit);
      expect(turnWith(world, "second")).toMatchObject({ status: "cancelled", error: null });
      if (via === "turn") expect(Exit.isFailure(second)).toBe(true);
      else
        expect(second).toEqual(Exit.succeed("not sent · the turn was cancelled before it started"));
      expect(userFrames(peer)).toEqual([]);
      yield* Deferred.succeed(gate, undefined);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("fails a Claude turn whose write failed with fixed words, and sends the next", () => {
    const world = makeConversationWorld();
    const peer = makeClaudePipe();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachClaude(host, peer);
      peer.refuseNextTurn();
      expect(yield* submit(host, "first")).toBe(
        via === "turn" ? null : "delivery not confirmed · Mend will not resend",
      );
      expect(turnWith(world, "first")).toMatchObject({
        status: "failed",
        providerTurnId: null,
        error: TURN_DELIVERY_UNCONFIRMED,
      });
      yield* submit(host, "second");
      expect(turnWith(world, "second")?.status).toBe("running");
      expect(turnWith(world, "second")?.providerTurnId).not.toBeNull();
      expect(peer.sent.filter((line) => line.includes('"type":"user"'))).toHaveLength(1);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect(
    "journals Claude steering, folds its continuation and queues a second steer in the gap",
    () => {
      const world = makeConversationWorld();
      const turn = world.seed("start");
      const peer = makeClaudePipe();
      const completed: Array<AgentTurn> = [];
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachClaude(host, peer, (ended) => Effect.sync(() => void completed.push(ended)));
        const receipt = yield* sendSteer(host, {
          turnId: turn.id,
          sender: "user-1",
          input: "Keep the shape",
        });
        expect(receipt.delivery).toEqual({ _tag: "Accepted", evidence: "transport-written" });
        const journal = yield* world.steerStore.protocolState.protocolControls(processId);
        expect(journal).toEqual([
          {
            ordinal: 0,
            controlId: receipt.id,
            providerTurnId: world.turns.get(turn.id)?.providerTurnId,
            afterOutputLine: 1,
            action: "steer-now",
          },
        ]);
        expect(peer.sent.map((line) => JSON.parse(line))).toContainEqual(
          expect.objectContaining({ type: "user", priority: "now", uuid: receipt.id }),
        );
        peer.push(aborted);
        peer.push(marker);
        yield* waitUntil(() => world.items.has("task:marker"));
        expect(world.turns.get(turn.id)?.status).toBe("running");
        expect(completed).toEqual([]);
        const gap = yield* sendSteer(host, {
          turnId: turn.id,
          sender: "user-1",
          input: "one more",
        });
        expect(gap.delivery).toEqual({
          _tag: "Queued",
          turnId: gap.queuedTurnId,
          reason: "in-continuation",
        });
        peer.push(continued);
        peer.push(finished);
        yield* waitUntil(() => completed.length === 1);
        expect(completed[0]).toMatchObject({
          id: turn.id,
          status: "completed",
          error: null,
          usage: { inputTokens: 30, outputTokens: 5 },
        });
        expect([...world.turns.values()].filter((row) => row.origin === "harness")).toEqual([]);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.effect(
    "a failed Claude journal queues the unsent steer and fails Stop without writing it",
    () => {
      const world = makeConversationWorld();
      const turn = world.seed("start");
      const peer = makeClaudePipe();
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachClaude(host, peer);
        world.admission.journalFailure = true;
        const receipt = yield* sendSteer(host, {
          turnId: turn.id,
          sender: "user-1",
          input: "keep unsent words",
        });
        expect(receipt.delivery).toEqual({
          _tag: "Queued",
          turnId: receipt.queuedTurnId,
          reason: "not-written",
        });
        expect((yield* host.interruptTurn(turn.id).pipe(Effect.result))._tag).toBe("Failure");
        expect(peer.sent).toHaveLength(2);
        expect(world.turns.get(turn.id)?.status).toBe("running");
        expect(
          (yield* world.steerStore.turns.listConversationTurns(sessionId))[0]?.steers[0]?.input,
        ).toBe("keep unsent words");
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.effect("dispatches again when Claude reports idle after Stop drains a steer", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const next = world.seed("next");
    const peer = makeClaudePipe();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachClaude(host, peer);
      yield* sendSteer(host, { turnId: turn.id, sender: "user-1", input: "now" });
      peer.push(aborted);
      peer.push(marker);
      yield* waitUntil(() => world.items.has("task:marker"));
      yield* host.interruptTurn(turn.id);
      yield* Deferred.await(world.requeued);
      expect(world.turns.get(turn.id)?.status).toBe("interrupted");
      expect(world.turns.get(next.id)).toMatchObject({ status: "queued", providerTurnId: null });
      expect(peer.sent.filter((line) => line.includes('"type":"user"'))).toHaveLength(2);
      peer.push({ type: "system", subtype: "session_state_changed", state: "idle" });
      yield* waitUntil(() => world.turns.get(next.id)?.providerTurnId !== null);
      expect(world.turns.get(next.id)?.status).toBe("running");
      expect(peer.sent.filter((line) => line.includes('"type":"user"'))).toHaveLength(3);
      expect(
        (yield* world.steerStore.protocolState.protocolControls(processId)).map(
          (row) => row.action,
        ),
      ).toEqual(["steer-now", "interrupt"]);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.live("dispatches again when Claude's idle after a drained Stop ends mid-chunk", () => {
    const world = makeConversationWorld();
    const turn = world.seed("start");
    const next = world.seed("next");
    const peer = makeClaudePipe();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachClaude(host, peer);
      yield* sendSteer(host, { turnId: turn.id, sender: "user-1", input: "now" });
      peer.push(aborted);
      peer.push(marker);
      yield* waitUntil(() => world.items.has("task:marker"));
      yield* host.interruptTurn(turn.id);
      yield* Deferred.await(world.requeued);
      const idle = { type: "system", subtype: "session_state_changed", state: "idle" };
      peer.holdModeReplies();
      peer.pushRaw(`${JSON.stringify(idle)}\n{"type":"sys`);
      yield* waitUntil(
        () =>
          peer.sent.filter((line) => line.includes('"subtype":"set_permission_mode"')).length === 2,
      );
      // The provider finishes its current record before emitting the next control reply.
      peer.pushRaw('tem","subtype":"session_state_changed","state":"idle"}\n');
      peer.releaseModeReplies();
      yield* waitUntil(() => world.turns.get(next.id)?.providerTurnId !== null);
      expect(world.turns.get(next.id)?.status).toBe("running");
      expect(peer.sent.filter((line) => line.includes('"type":"user"'))).toHaveLength(3);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.live(
    "rehydrates Claude's journal without writing stdin, and preserves Sending as Unknown",
    () => {
      const world = makeConversationWorld();
      const turn = world.seed("start");
      const peer = makeClaudePipe();
      const completed: Array<AgentTurn> = [];
      const beforeRestart = Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachClaude(host, peer);
        yield* sendSteer(host, {
          turnId: turn.id,
          sender: "user-1",
          input: "accepted before restart",
        });
        peer.push(aborted);
        peer.push(marker);
        yield* waitUntil(() => world.items.has("task:marker"));
        yield* world.steerStore.steers.admitTurnSteer({
          turnId: turn.id,
          author: "user-1",
          input: "saved before crash",
          clientSteerId: null,
        });
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
      return Effect.gen(function* () {
        yield* beforeRestart;
        const replay = makeClaudePipe();
        replay.push({
          type: "control_response",
          response: { subtype: "success", request_id: "historical-mode" },
        });
        replay.push(aborted);
        replay.push(marker);
        replay.push(continued);
        replay.push(finished);
        yield* Effect.gen(function* () {
          const host = yield* hostAndTurns;
          yield* host.rehydrate({
            process: new SessionProcess({ ...claudeProcess, providerSessionId: "claude-session" }),
            pipe: pipeOf(replay.pipe),
            cwd: "/workspace/repo",
            permissionMode: "bypass",
            launchedWithLoginOf: "owner-1",
            hooks: {
              onRequestChanged: () => Effect.void,
              onTurnCompleted: (row) => Effect.sync(() => void completed.push(row)),
            },
          });
          yield* waitUntil(() => world.turns.get(turn.id)?.status === "completed");
          expect(completed).toHaveLength(1);
          expect(completed[0]).toMatchObject({
            id: turn.id,
            status: "completed",
            usage: { inputTokens: 30, outputTokens: 5 },
          });
          expect(replay.sent).toEqual([]);
          const turns = yield* world.steerStore.turns.listConversationTurns(sessionId);
          expect(turns).toHaveLength(1);
          expect(turns[0]?.steers.map((row) => [row.input, row.delivery._tag])).toEqual([
            ["accepted before restart", "Accepted"],
            ["saved before crash", "Unknown"],
          ]);
          expect(turns[0]?.steers[1]?.delivery).toEqual({ _tag: "Unknown", reason: "restart" });
          expect(yield* world.steerStore.protocolState.protocolControls(processId)).toHaveLength(1);
          yield* host.detach(processId);
        }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
      });
    },
  );
});

/** Every log line's message, and the layer that collects them. */
const collectLogs = () => {
  const logs: Array<string> = [];
  const layer = Logger.layer([
    Logger.make((options) => {
      logs.push(String(options.message));
    }),
  ]);
  return { logs, layer };
};

describe("ProtocolHost Codex turn durability", () => {
  const sentTurnEnded = {
    method: "turn/completed",
    params: { threadId: "thread-1", turn: { id: "turn-b", status: "completed" } },
  };

  it.live("records a turn Codex starts on its own after a restart, with its items and end", () => {
    // Mend restarted under a running Codex. A turn a goal started afterwards bound to nothing
    // (every start after a restart was read as Mend's own send), so it, its items and its end
    // were dropped.
    const world = makeConversationWorld();
    const earlier = world.seed("earlier");
    world.turns.set(
      earlier.id,
      new AgentTurn({ ...earlier, status: "completed", providerTurnId: "turn-a" }),
    );
    const peer = makePipe([]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* host.rehydrate({
        process: new SessionProcess({ ...agentProcess, providerSessionId: "thread-1" }),
        pipe: pipeOf(peer.pipe),
        cwd: "/workspace/repo",
        permissionMode: "bypass",
        launchedWithLoginOf: "owner-1",
        hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
      });
      // The recorded turn's start and end, replayed: nothing new.
      peer.push({
        method: "turn/started",
        params: { threadId: "thread-1", turn: { id: "turn-a" } },
      });
      peer.push({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-a", status: "completed" } },
      });
      peer.push(autonomousStarted);
      peer.push({
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "autonomous",
          item: { id: "goal-msg", type: "agentMessage", text: "Carried on with the goal" },
        },
      });
      peer.push(autonomousCompleted);
      yield* waitUntil(autonomousEnded(world));
      const own = [...world.turns.values()].find((turn) => turn.providerTurnId === "autonomous");
      // Recorded as Codex's own turn, under its reason.
      expect(own?.input).toBe("Codex started a turn on its own");
      expect(world.items.get("goal-msg")).toMatchObject({
        turnId: own?.id,
        text: "Carried on with the goal",
      });
      expect(
        [...world.turns.values()].filter((turn) => turn.providerTurnId === "turn-a"),
      ).toHaveLength(1);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("completes a turn whose end storage refused twice, and keeps its process", () => {
    // A storage blip as a turn ended killed the output reader: the process ended, and its turn
    // was cancelled instead of completed.
    const { logs, layer } = collectLogs();
    const world = makeConversationWorld();
    const peer = makePipe(["turn-b"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const turn = yield* host.submitTurn(sessionId, "finish the work", "user-1");
      yield* waitUntil(() => world.turns.get(turn.id)?.providerTurnId === "turn-b");
      let attempts = 0;
      world.admission.beforeComplete = Effect.suspend(() => {
        attempts += 1;
        return attempts <= 2 ? storageAway("getaddrinfo EAI_AGAIN postgres") : Effect.void;
      });
      peer.push(sentTurnEnded);
      for (let step = 0; step < 20 && world.turns.get(turn.id)?.status === "running"; step++) {
        yield* settled;
        yield* TestClock.adjust("250 millis");
      }
      expect(world.turns.get(turn.id)?.status).toBe("completed");
      expect(attempts).toBe(3);
      expect(yield* host.has(processId)).toBe(true);
      expect(logs.filter((line) => line.includes("was not saved · retrying"))).toHaveLength(2);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)), Effect.provide(layer));
  });

  it.effect(
    "ends only its process, and says so, once storage refuses a turn's end for good",
    () => {
      const { logs, layer } = collectLogs();
      const world = makeConversationWorld();
      const peer = makePipe(["turn-b"]);
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, peer.pipe);
        const turn = yield* host.submitTurn(sessionId, "finish the work", "user-1");
        yield* waitUntil(() => world.turns.get(turn.id)?.providerTurnId === "turn-b");
        let attempts = 0;
        world.admission.beforeComplete = Effect.suspend(() => {
          attempts += 1;
          return storageAway("the database is gone");
        });
        peer.push(sentTurnEnded);
        for (let step = 0; step < 100 && (yield* host.has(processId)); step++) {
          yield* settled;
          yield* TestClock.adjust("1 second");
        }
        // The first save and its 15 retries, about a minute: then the process ends, its turn with it.
        expect(attempts).toBe(16);
        expect(yield* host.has(processId)).toBe(false);
        expect(world.turns.get(turn.id)?.status).toBe("cancelled");
        expect(
          logs.filter((line) => line.includes("not saved after its retries; its process ends")),
        ).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)), Effect.provide(layer));
    },
  );
});

describe("ProtocolHost native Plan file permissions", () => {
  const planFile = "/home/person/.claude/plans/mellow-planet.md";
  const savedFile = "/workspace/harness-home/people/person/.claude/plans/mellow-planet.md";
  const write = (id: string, file = planFile) => ({
    type: "control_request",
    request_id: id,
    request: {
      subtype: "can_use_tool",
      tool_name: "Write",
      tool_use_id: `tool:${id}`,
      input: { file_path: file, content: "# Plan" },
      blocked_path: savedFile,
      decision_reason_type: "safetyCheck",
      classifier_approvable: true,
    },
  });
  const claudeProcess = new SessionProcess({
    ...agentProcess,
    harness: "claude",
    providerSessionId: "native",
  });
  const planFileCheck = (file: string, blocked: string) =>
    Effect.succeed(file === planFile && blocked === savedFile);
  for (const stance of ["ask", "bypass"] as const)
    it.effect(
      `sends only the native Plan allowance, while persisting a project approval under ${stance}`,
      () => {
        const world = makeConversationWorld();
        const turn = world.seed("plan");
        world.turns.set(
          turn.id,
          new AgentTurn({ ...turn, selection: turnSelectionOf("claude", null, null, "plan") }),
        );
        const peer = makeClaudePipe();
        const changed: Array<SessionId> = [];
        return Effect.gen(function* () {
          const host = yield* hostAndTurns;
          yield* host.attach({
            process: claudeProcess,
            pipe: pipeOf(peer.pipe),
            cwd: "/workspace/repo",
            permissionMode: stance,
            launchedWithLoginOf: "owner-1",
            claudePlanFile: planFileCheck,
            hooks: {
              onRequestChanged: (id) => Effect.sync(() => void changed.push(id)),
              onTurnCompleted: () => Effect.void,
            },
          });
          yield* peer.push(write("native-plan"));
          expect(world.requestWrites).toEqual([]);
          expect(changed).toEqual([]);
          expect(peer.sent.map((line) => JSON.parse(line))).toContainEqual({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: "native-plan",
              response: { behavior: "allow", updatedInput: write("native-plan").request.input },
            },
          });
          yield* peer.push(write("project-write", "/workspace/repo/index.ts"));
          expect(world.requestWrites).toMatchObject([
            { providerRequestId: "project-write", turnId: turn.id, kind: "tool-permission" },
          ]);
          expect(changed).toEqual([sessionId]);
          expect(peer.sent.some((line) => line.includes('"request_id":"project-write"'))).toBe(
            false,
          );
          yield* host.detach(processId);
        }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer, [claudeProcess])));
      },
    );

  for (const mode of ["plan", "default"] as const)
    it.live(`reconstructs the running ${mode} selection from its row across reattachment`, () => {
      const world = makeConversationWorld();
      const turn = world.seed("admitted before restart");
      world.turns.set(
        turn.id,
        new AgentTurn({
          ...turn,
          status: "running",
          providerTurnId: "active",
          startedAt: now(),
          selection: turnSelectionOf("claude", null, null, mode),
        }),
      );
      const peer = makeClaudePipe();
      const consumed = peer.push(write("pending-plan"));
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* host.rehydrate({
          process: claudeProcess,
          pipe: pipeOf(peer.pipe),
          cwd: "/workspace/repo",
          permissionMode: "ask",
          launchedWithLoginOf: "owner-1",
          claudePlanFile: planFileCheck,
          hooks: { onRequestChanged: () => Effect.void, onTurnCompleted: () => Effect.void },
        });
        yield* consumed;
        if (mode === "plan") {
          expect(world.requestWrites).toEqual([]);
          expect(peer.sent).toHaveLength(1);
          expect(JSON.parse(peer.sent[0] ?? "null")).toMatchObject({
            response: { request_id: "pending-plan", response: { behavior: "allow" } },
          });
        } else {
          expect(world.requestWrites).toMatchObject([
            { providerRequestId: "pending-plan", turnId: turn.id },
          ]);
          expect(peer.sent).toEqual([]);
        }
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer, [claudeProcess])));
    });
});

const message = () => ({
  sessionId,
  sender: "user-1",
  input: MessageInput.make("  next words\n"),
  clientMessageId: ClientMessageId.make(crypto.randomUUID()),
  intent: "queue" as const,
});
describe("ProtocolHost message turn admission", () => {
  for (const status of [
    "queued",
    "running",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ] as const)
    it.effect(`reads the turn observed ${status} and replays without delivery`, () => {
      const world = makeConversationWorld();
      world.seed("hold queue");
      const peer = makePipe(["native"]);
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, peer.pipe);
        world.admission.afterMessageAdmit = Effect.sync(() => {
          for (const [id, turn] of world.turns)
            if (turn.input === "  next words\n")
              world.turns.set(id, new AgentTurn({ ...turn, status }));
        });
        const input = message();
        const receipt = yield* host.sendMessage(input, { _tag: "Turn", reason: "queue-requested" });
        expect(receipt).toMatchObject({
          _tag: "Turn",
          turn: { status, input: input.input, author: input.sender },
        });
        expect(
          yield* host.sendMessage(input, { _tag: "Steer", turnId: AgentTurnId.make("changed") }),
        ).toEqual(receipt);
        expect(peer.written.filter((frame) => frame.method === "turn/start")).toHaveLength(1);
        expect(world.turns.size).toBe(2);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    });

  it.effect("dispatches an idle conversation and returns its running observation", () => {
    const world = makeConversationWorld();
    const peer = makePipe(["native"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const result = yield* host.sendMessage(message(), {
        _tag: "Turn",
        reason: "no-own-running-turn",
      });
      expect(result).toMatchObject({
        _tag: "Turn",
        turn: { status: "running", providerTurnId: "native" },
      });
      expect(peer.written.filter((frame) => frame.method === "turn/start")).toHaveLength(1);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect(
    "reports an admitted turn as not sent when placement detaches, with words still readable",
    () => {
      const world = makeConversationWorld();
      const peer = makePipe([]);
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        yield* attachCodex(host, peer.pipe);
        world.admission.afterMessageAdmit = host.detach(processId);
        const input = message();
        const result = yield* host.sendMessage(input, { _tag: "Turn", reason: "queue-requested" });
        expect(result).toMatchObject({
          _tag: "Turn",
          explanation: "not sent · the turn was cancelled before it started",
          turn: { status: "cancelled", input: input.input },
        });
        expect(yield* world.steerStore.admissions.messageByClientId(input)).toEqual(result);
        expect(peer.written.filter((frame) => frame.method === "turn/start")).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.effect("withdraws a message turn whose dispatch failed before claiming it", () => {
    const logs: Array<string> = [];
    const logLayer = Logger.layer([
      Logger.make((options) => {
        logs.push(
          JSON.stringify([options.message, options.fiber.getRef(References.CurrentLogAnnotations)]),
        );
      }),
    ]);
    const world = makeConversationWorld();
    const peer = makePipe(["native"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      const input = message();
      // A query error's message carries its parameters, the person's words among them.
      world.admission.beforeClaim = Effect.die(new Error(`query failed · params: ${input.input}`));
      const receipt = yield* host.sendMessage(input, { _tag: "Turn", reason: "queue-requested" });
      expect(receipt).toMatchObject({
        _tag: "Turn",
        explanation: "not sent · the turn was cancelled before it started",
        turn: { status: "cancelled", input: input.input },
      });
      expect(peer.written.filter((frame) => frame.method === "turn/start")).toHaveLength(0);
      expect(logs.some((line) => line.includes("not dispatched"))).toBe(true);
      expect(logs.filter((line) => line.includes(input.input.trim()))).toEqual([]);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)), Effect.provide(logLayer));
  });

  it.effect("never reports a claimed turn as sent when its dispatch fails", () => {
    const world = makeConversationWorld();
    const peer = makePipe(["native"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      world.admission.afterClaim = Effect.suspend(() => {
        world.admission.afterClaim = Effect.void;
        return Effect.die("the claim's notification failed");
      });
      const input = message();
      const receipt = yield* host.sendMessage(input, { _tag: "Turn", reason: "queue-requested" });
      expect(receipt).toMatchObject({
        _tag: "Turn",
        explanation: "not sent · the turn was cancelled before it started",
        turn: { input: input.input, status: "cancelled", providerTurnId: null },
      });
      expect(peer.written.filter((frame) => frame.method === "turn/start")).toHaveLength(0);
      const next = yield* host.sendMessage(message(), { _tag: "Turn", reason: "queue-requested" });
      expect(next).toMatchObject({ turn: { status: "running", providerTurnId: "native" } });
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("sends words as a new turn when the chosen turn vanished or changed sender", () => {
    const world = makeConversationWorld();
    const other = world.seed("another person's turn");
    world.turns.set(
      other.id,
      new AgentTurn({ ...other, author: "user-2", status: "running", startedAt: now() }),
    );
    const peer = makePipe([]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodex(host, peer.pipe);
      for (const turnId of [AgentTurnId.make("vanished"), other.id]) {
        const input = { ...message(), intent: "default" as const };
        expect(yield* host.sendMessage(input, { _tag: "Steer", turnId })).toMatchObject({
          _tag: "Turn",
          explanation: "sent as your next turn · you had no running turn in this session",
          turn: { input: input.input, author: input.sender, status: "queued" },
        });
      }
      expect(peer.written.filter((frame) => frame.method === "turn/steer")).toHaveLength(0);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  it.effect("refuses a stopped or terminal-only session before storing a message", () => {
    const world = makeConversationWorld();
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      const input = message();
      expect(
        yield* host
          .sendMessage(input, { _tag: "Turn", reason: "queue-requested" })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "ProtocolHostNotLiveError" });
      expect(yield* world.steerStore.admissions.messageByClientId(input)).toBeNull();
      expect(world.turns.size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });

  const said = (words: string) => ({ ...message(), input: MessageInput.make(words) });

  it.effect(
    "keeps a message sent while the conversation starts, for the process that comes up",
    () => {
      const world = makeConversationWorld();
      const peer = makePipe(["provider-first", "provider-second"]);
      return Effect.gen(function* () {
        const host = yield* hostAndTurns;
        // SLNT-1237: no process is hosted yet. The words wait on the server, not in a browser.
        const first = yield* host.sendMessage(
          said("Fix the login page."),
          { _tag: "Turn", reason: "queue-requested" },
          "start",
        );
        const second = yield* host.sendMessage(
          said("Then add a test."),
          { _tag: "Turn", reason: "queue-requested" },
          "start",
        );
        expect(first).toMatchObject({ _tag: "Turn", turn: { status: "queued" } });
        expect(second).toMatchObject({ _tag: "Turn", turn: { status: "queued" } });
        const firstId = first._tag === "Turn" ? first.turn.id : AgentTurnId.make("none");
        const secondId = second._tag === "Turn" ? second.turn.id : AgentTurnId.make("none");
        expect(isWaitingTurn(world.turns.get(firstId)!)).toBe(true);
        // The process comes up and takes them, oldest first, one turn at a time.
        yield* attachCodex(host, peer.pipe);
        yield* waitUntil(() => world.turns.get(firstId)?.providerTurnId === "provider-first");
        expect(world.turns.get(secondId)).toMatchObject({ processId, status: "queued" });
        expect(startedTexts(peer)).toEqual(["Fix the login page."]);
        peer.push({
          method: "turn/completed",
          params: { threadId: "thread-1", turn: { id: "provider-first", status: "completed" } },
        });
        yield* waitUntil(() => world.turns.get(secondId)?.providerTurnId === "provider-second");
        expect(startedTexts(peer)).toEqual(["Fix the login page.", "Then add a test."]);
        yield* host.detach(processId);
      }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
    },
  );

  it.effect("sends a waiting message the process came up past, from its own send", () => {
    const world = makeConversationWorld();
    const peer = makePipe(["provider-late"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      // The send read no hosted process; the process came up, and took what waited, before
      // this message was stored. Its own send hands it over.
      world.admission.beforeAdmit = once(attachCodex(host, peer.pipe).pipe(Effect.orDie));
      const receipt = yield* host.sendMessage(
        said("Words sent as it came up."),
        { _tag: "Turn", reason: "queue-requested" },
        "start",
      );
      const id = receipt._tag === "Turn" ? receipt.turn.id : AgentTurnId.make("none");
      yield* waitUntil(() => world.turns.get(id)?.providerTurnId === "provider-late");
      expect(world.turns.get(id)).toMatchObject({ processId, status: "running" });
      expect(startedTexts(peer)).toEqual(["Words sent as it came up."]);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  });
});

it.effect(
  "keeps starting and queued turns interactive, then returns their shared output reader to normal",
  () => {
    const world = makeConversationWorld();
    const peer = makePipe(["provider-first", "provider-second"]);
    const readPriorities: string[] = [];
    const writePriorities: string[] = [];
    // Each write goes at the priority of the fiber that writes it; each frame read is counted at
    // what a request of the reader's would go at (its provider asked then, as a facade asks it).
    const base = pipeOf(peer.pipe);
    const pipe: ProtocolPipe = {
      ...base,
      attach: (fromSequence) =>
        Effect.map(base.attach(fromSequence), (attached) => ({
          ...attached,
          output: attached.output.pipe(
            Stream.tap(() =>
              Effect.map(facadeRequestPriority, (source) => {
                readPriorities.push(typeof source === "function" ? source() : (source ?? "normal"));
              }),
            ),
          ),
          write: (data) =>
            Effect.gen(function* () {
              const text = typeof data === "string" ? data : new TextDecoder().decode(data);
              const priority = yield* currentSealantRequestPriority;
              if (text.includes('"initialize"') || text.includes('"thread/start"')) {
                expect(priority).toBe("interactive");
              }
              if (text.includes('"turn/start"')) {
                writePriorities.push(priority);
                if (priority !== "interactive") {
                  return yield* new SessionAttachError({
                    sessionId: base.sessionId,
                    message: "normal allowance exhausted",
                    cause: null,
                  });
                }
              }
              return yield* attached.write(data);
            }),
        })),
    };
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      yield* attachCodexOn(host, pipe).pipe(withInteractiveSealant);
      const first = yield* host
        .submitTurn(sessionId, "priority-first", "user-1")
        .pipe(withInteractiveSealant);
      yield* waitUntil(() => world.turns.get(first.id)?.providerTurnId === "provider-first");
      const second = yield* host
        .submitTurn(sessionId, "priority-second", "user-1")
        .pipe(withInteractiveSealant);
      peer.push({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "provider-first", status: "completed" } },
      });
      yield* waitUntil(() => world.turns.get(second.id)?.providerTurnId === "provider-second");
      expect(startsWith(peer, "priority-first")).toBe(1);
      expect(startsWith(peer, "priority-second")).toBe(1);
      expect(writePriorities).toEqual(["interactive", "interactive"]);
      expect(new Set(readPriorities)).toEqual(new Set(["interactive"]));
      peer.push({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "provider-second", status: "completed" } },
      });
      yield* waitUntil(() => world.turns.get(second.id)?.status === "completed");
      const beforeIdle = readPriorities.length;
      peer.push({ method: "idle/notification", params: {} });
      yield* waitUntil(() => readPriorities.length > beforeIdle);
      expect(readPriorities.at(-1)).toBe("normal");
      yield* host.detach(processId);
    }).pipe(Effect.provide(hostLayer(world.layer)));
  },
);

it.effect("a failed protocol handshake aborts its reader before a new start", () => {
  const world = makeConversationWorld();
  const peer = makePipe([]);
  const reading = Deferred.makeUnsafe<void>();
  let outputSignal: AbortSignal | undefined;
  const pipe: InteractiveSession = {
    ...peer.pipe,
    output: (options) => {
      outputSignal = options?.signal;
      Effect.runSync(Deferred.succeed(reading, undefined));
      return peer.pipe.output(options);
    },
    send: async () => {
      await Effect.runPromise(Deferred.await(reading));
      throw new Error("provider unavailable during initialize");
    },
  };
  return Effect.gen(function* () {
    const host = yield* hostAndTurns;
    expect((yield* attachCodex(host, pipe).pipe(withInteractiveSealant, Effect.result))._tag).toBe(
      "Failure",
    );
    expect(outputSignal?.aborted).toBe(true);
    expect(host.requestPriority(processId)).toBe("normal");
    yield* attachCodex(host, peer.pipe).pipe(withInteractiveSealant);
    yield* host.detach(processId);
    expect(host.requestPriority(processId)).toBe("normal");
  }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
});

// Ordinary trigger: a child message arrives while the native fork's durable binding is pending.
// Bootstrap can take seconds; this is part of every first send, not a timing-only edge case.
it.effect(
  "a native fork binds durably before a concurrently admitted first turn can dispatch",
  () => {
    const world = makeConversationWorld();
    const peer = makePipe(["child-turn"]);
    return Effect.gen(function* () {
      const host = yield* hostAndTurns;
      const binding = yield* Deferred.make<void>();
      const persisted = yield* Deferred.make<void>();
      const pipe: InteractiveSession = {
        ...peer.pipe,
        send: (bytes) => {
          const request = Schema.decodeUnknownSync(PeerRequest)(
            JSON.parse(typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes)),
          );
          if (request.method === "thread/fork") {
            peer.push({
              id: request.id,
              result: {
                thread: {
                  id: "child-native",
                  forkedFromId: "source-native",
                  historyMode: "legacy",
                  cliVersion: "0.162.1",
                  turns: [{ id: "selected-native-turn" }],
                },
              },
            });
            return Promise.resolve();
          }
          return peer.pipe.send(bytes);
        },
      };
      const attach = yield* host
        .attach({
          process: agentProcess,
          pipe: pipeOf(pipe),
          cwd: "/workspace/repo",
          permissionMode: "bypass",
          launchedWithLoginOf: "asker",
          nativeBootstrap: {
            kind: "seed",
            purpose: "fork",
            cutoff: {
              provider: "codex",
              threadId: "source-native",
              throughTurnId: "selected-native-turn",
              historyMode: "legacy",
            },
            sourcePath: "/retained/source.jsonl",
            childSessionId: "child",
          },
          hooks: {
            onRequestChanged: () => Effect.void,
            onTurnCompleted: () => Effect.void,
            onSessionReady: () =>
              Deferred.succeed(binding, undefined).pipe(Effect.andThen(Deferred.await(persisted))),
          },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(binding);
      const send = yield* host.submitTurn(sessionId, "child input", "asker").pipe(Effect.forkChild);
      yield* waitUntil(() => turnWith(world, "child input") !== undefined);
      expect(turnStarts(peer)).toBe(0);
      yield* Deferred.succeed(persisted, undefined);
      yield* Fiber.join(attach);
      yield* Fiber.join(send);
      expect(turnStarts(peer)).toBe(1);
      yield* host.detach(processId);
    }).pipe(Effect.scoped, Effect.provide(hostLayer(world.layer)));
  },
);

it.live("asks a person for a tool of Mend's, and never tells the harness of the answer", () => {
  const world = makeConversationWorld();
  const peer = makePipe(["human-a"]);
  let held: AgentRequest | null = null;
  const change = (next: Partial<AgentRequest>) =>
    Effect.suspend(() => {
      if (held === null) return Effect.die("nothing was asked");
      held = new AgentRequest({ ...held, ...next });
      return Effect.succeed(held);
    });
  const requests = Layer.mock(ConversationRequestsRepo)({
    openRequest: (input) =>
      Effect.sync(() => {
        held ??= new AgentRequest({
          ...input,
          id: AgentRequestId.make("asked"),
          status: "pending",
          decision: null,
          decidedBy: null,
          answers: null,
          createdAt: now(),
          decidedAt: null,
        });
        return held;
      }),
    prepareRequestResponse: (_id, response, decidedBy) =>
      change({ decidedBy, answers: "answers" in response ? (response.answers ?? null) : null }),
    completeRequestResponse: () => change({ status: "resolved" }),
  });
  const ask = {
    key: "ask:scope",
    title: "What is mapped?",
    detail: { topic: "Scope" },
    questions: [],
  };
  return Effect.gen(function* () {
    const host = yield* hostAndTurns;
    let changed = 0;
    yield* host.attach({
      process: agentProcess,
      pipe: pipeOf(peer.pipe),
      cwd: "/workspace/repo",
      permissionMode: "bypass",
      launchedWithLoginOf: "owner-1",
      hooks: {
        onRequestChanged: () => Effect.sync(() => void changed++),
        onTurnCompleted: () => Effect.void,
      },
    });
    // Nothing runs, so there is no conversation to ask in.
    expect(yield* host.askPerson(sessionId, ask)).toBeNull();
    yield* host.submitTurn(sessionId, "map it", "owner-1");
    yield* settled;
    const request = yield* host.askPerson(sessionId, ask);
    expect(request).toMatchObject({ kind: "user-input", status: "pending" });
    expect(changed).toBe(1);
    const written = peer.written.length;
    if (request === null) return expect.fail("nothing was asked");
    const answered = yield* host.respondRequest(request, { answers: { answer: ["All"] } }, "ada");
    expect(answered).toMatchObject({ status: "resolved", answers: { answer: ["All"] } });
    expect(changed).toBe(2);
    expect(peer.written).toHaveLength(written);
    // The same ask again, its answer lost on the way: nothing waits a second time.
    expect(yield* host.askPerson(sessionId, ask)).toMatchObject({ status: "resolved" });
    expect(changed).toBe(2);
    yield* host.detach(processId);
  }).pipe(Effect.scoped, Effect.provide(hostLayer(Layer.mergeAll(world.layer, requests))));
});
