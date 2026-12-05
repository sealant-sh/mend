import {
  AgentOutputGap,
  AgentProtocolError,
  AgentSelectionRequiresReplacementError,
  AntigravityAdapter,
  capItemText,
  ClaudeAdapter,
  CodexAdapter,
  ITEM_TEXT_LIMIT,
  type AgentAdapter,
  type AgentAdapterName,
  type AgentBackgroundWork,
  type AgentControlCheckpoint,
  type AgentQuiescence,
  type AgentRehydrateOptions,
  type AgentSession,
  type AgentStartOptions,
} from "@mend/agent-protocol";
import {
  ConversationTurnsRepo,
  ConversationDispatchRepo,
  ConversationSteersRepo,
  ConversationItemsRepo,
  ConversationRequestsRepo,
  ConversationProtocolStateRepo,
  ConversationAdmissionsRepo,
  AgentTurnNotFoundError,
  type AgentRequestAlreadyResolvedError,
  type AgentRequestNotFoundError,
  type DispatchClaim,
  type HarnessTurn,
  SessionProcessObservationsRepo,
  SessionProcessesRepo,
  SessionLaunchRecordsRepo,
  McpAppsRepo,
} from "@mend/db";
import {
  AgentTurnSteerId,
  DispatchAttemptId,
  type AgentItemId,
  type AgentTurnId,
  type SessionId,
  type SessionProcessId,
} from "@mend/domain";
import {
  type CheckpointRestore,
  RollbackRefusedError,
  messageWithMergeBack,
  messageWithRestoreNotes,
} from "@mend/domain/workbench";
import type {
  HistoryAdmissionRefusedError,
  RollbackOperation,
  NativeHistoryObservation,
  TurnSelection,
} from "@mend/domain/workbench";
import type {
  AgentApprovalDecision,
  AgentEvent,
  AgentInputAnswers,
  AgentRequest,
  AgentTurn,
  SessionProcess,
  TurnPayer,
} from "@mend/domain/workbench";
import {
  type SendMessageInput,
  type SessionMessageResult,
  type MessageChoice,
  type MessageKeyConflictError,
  type MessageTurnReason,
  CONVERSATION_UNREPORTED_WAIT_MS,
  CONVERSATION_WAIT_BOUNDS_MS,
  STARTED_BEFORE_STEERING,
  TURN_DELIVERY_UNCONFIRMED,
  UNREPORTED_WORK_REFUSAL,
  McpAppError,
  type AgentTurnSteer,
  type TurnSteerQueueReason,
} from "@mend/domain/workbench";
import {
  forkSealantBackground,
  type PlacedLogin,
  type SealantClient,
  currentSealantRequestPriority,
  SealantPlatformError,
  type SealantRequestPriority,
  withSealantRequestPriority,
} from "@mend/sealant";
import { currentOrigin, inOwnTrace, logFailureByName, traced, untraced } from "@mend/telemetry";
import {
  type AttachedSession,
  type SessionAttachError,
  SessionEndedError,
} from "@sealant/sdk/effect";
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect";
import * as Context from "effect/Context";
import * as Semaphore from "effect/Semaphore";

import type { ConversationLiveEvent } from "./engine/conversation-feed.ts";
import { type EngineRefusal, isHandOverNotNow, ProtocolProcessError } from "./engine/refusals.ts";
import { SessionScopeRegistry } from "./engine/session-scope-registry.ts";
import { onAnyFailure } from "./engine/unrecorded.ts";
import { captureMcpApp } from "./mcp-app-capture.ts";
import { McpAppConnections } from "./mcp-app-connections.ts";
import {
  failureName,
  makeTurnSteering,
  type InvalidTurnSteerError,
  type TurnSteerForbiddenError,
  type TurnSteerKeyConflictError,
  type SteerTurnInput,
} from "./protocol-steer.ts";
import { openResumableAttachment, type PipeStatus } from "./resumable-attachment.ts";
import { failedForStorage, retried } from "./storage-retry.ts";
import { makeTurnTraces } from "./turn-trace.ts";

/** A live protocol process or provider request cannot be addressed by this Mend process. */
export class ProtocolHostNotLiveError extends Schema.TaggedError<ProtocolHostNotLiveError>()(
  "ProtocolHostNotLiveError",
  { processId: Schema.String },
) {}

export type TurnSteerError =
  | HistoryAdmissionRefusedError
  | ProtocolHostNotLiveError
  | AgentTurnNotFoundError
  | TurnSteerForbiddenError
  | InvalidTurnSteerError
  | TurnSteerKeyConflictError;

export type MessageSendError =
  | ProtocolHostNotLiveError
  | MessageKeyConflictError
  | HistoryAdmissionRefusedError;

/** Hooks that return protocol observations to the owning session engine. */
export interface ProtocolHostHooks {
  /** Seal a session-local origin before this launch opens ordinary dispatch. */
  readonly beforeDispatch?: () => Effect.Effect<void>;
  readonly onRequestChanged: (sessionId: SessionId) => Effect.Effect<void>;
  readonly onTurnCompleted: (
    turn: AgentTurn,
    nativeHistory?: NativeHistoryObservation,
  ) => Effect.Effect<void>;
  readonly onSessionReady?: (providerSessionId: string) => Effect.Effect<void>;
  /**
   * Shared steering (docs/adr/0016, decision 6) for a process that runs as a person: who each
   * queued turn runs as, and the hand-over to another person's process. Absent: every turn is
   * sent to this process, as before.
   */
  readonly sharedControl?: ProtocolSharedControl;
  /**
   * The restores (going back to a checkpoint, SLNT-1259) whose note the agent reads ahead of this
   * person's turn. Asked once per send of a person's turn; the same turn asks for the same ones.
   */
  readonly restoreNotes?: (turn: AgentTurn) => Effect.Effect<ReadonlyArray<CheckpointRestore>>;
  /** Resume an idle conversation with the admitted options, on the process's existing login. */
  readonly replaceSelection?: (
    sender: string,
    turn: AgentTurn,
    check: HandOverCheck,
  ) => Effect.Effect<void, SealantPlatformError | EngineRefusal>;
}

export type SharedControlDecision =
  | { readonly kind: "send" }
  /** Another person's turn, or this person's in the neutral context: a new process runs it. */
  | { readonly kind: "hand-over"; readonly sender: string }
  /** Not sent: the turn fails with these words (shared control was turned off, say). */
  | { readonly kind: "refuse"; readonly words: string };

/**
 * What holds the next sender's turn while the conversation's process finishes its own work
 * (decision 6, "A new sender waits for the previous sender's background work"): nothing is killed.
 */
export interface ConversationWait {
  readonly sessionId: SessionId;
  readonly processId: SessionProcessId;
  /** The turn that waits; the turns behind it wait with it. */
  readonly turnId: AgentTurnId;
  /** Whose process finishes: the person it runs as. */
  readonly runsAs: string | null;
  /** Whose turn waits. */
  readonly sender: string;
  readonly openTurn: boolean;
  readonly work: ReadonlyArray<AgentBackgroundWork>;
}

export interface ProtocolSharedControl {
  readonly decide: (turn: AgentTurn) => Effect.Effect<SharedControlDecision>;
  /** The waiting line changed; null once nothing holds the turn any more. */
  readonly waiting: (wait: ConversationWait | null) => Effect.Effect<void>;
  /**
   * The conversation's process is quiescent: stop it and start the next one as `sender`, in the
   * same workspace. The new process attaches here and takes the conversation's queued turns.
   */
  readonly handOver: (
    sender: string,
    /** The turn that waits: failed with the words when the hand-over cannot finish. */
    turnId: AgentTurnId,
    check: HandOverCheck,
  ) => Effect.Effect<void, SealantPlatformError | EngineRefusal>;
}

/** What the engine asks of the host at the stop itself (review 2 of mend#572, P2-2). */
export interface HandOverCheck {
  /**
   * Asked after every preparation (the sender's login, the workspace, their user, the take) and
   * right before the stop: the turn still waits for this sender and the process is still
   * quiescent. False: nothing is stopped or written, the take is given back, and the hand-over
   * fails with `HandOverFailedError` (`not-now`), which the host reads as "keep waiting".
   */
  readonly stillQuiescent: Effect.Effect<boolean>;
  /** Session crons the wait stopped waiting for at its bound: they end with the process. */
  readonly endedCrons: number;
  readonly selection?: TurnSelection;
}

/** What a turn Codex started on its own after its process was told to stop is recorded as. */
export const INTERRUPTED_BY_HAND_OVER = "interrupted by the hand-over";

/** How often a waiting turn looks at the process it waits for. */
const WAIT_POLL = "250 millis";

/**
 * Since when a hand-over has not heard what its process runs (the agent refused to say, or could
 * not answer), in clock millis; null while it says. One per hand-over, across its attempts.
 */
interface UnreportedClock {
  since: number | null;
}

/** What is left of a hand-over's wait for unreported work (`CONVERSATION_UNREPORTED_WAIT_MS`). */
const unreportedLeft = (unreported: UnreportedClock, now: number): number =>
  unreported.since === null
    ? CONVERSATION_UNREPORTED_WAIT_MS
    : unreported.since + CONVERSATION_UNREPORTED_WAIT_MS - now;

/**
 * The quiescence a waiting turn acts on: a session cron, or work the harness would not say anything
 * about, is waited for at most its bound from when this wait first saw it (review of mend#572, P3-2
 * and P3-3); the waiting line says the bound. `firstSeen` is the wait's own.
 */
export const waitedOut = (
  quiescence: AgentQuiescence,
  firstSeen: Map<string, number>,
  now: number,
  bounds: Readonly<
    Partial<Record<AgentBackgroundWork["kind"], number>>
  > = CONVERSATION_WAIT_BOUNDS_MS,
): AgentQuiescence => {
  const work = quiescence.work.filter((item) => {
    const bound = bounds[item.kind];
    if (bound === undefined) return true;
    const key = `${item.kind}:${item.id}`;
    const seen = firstSeen.get(key) ?? now;
    firstSeen.set(key, seen);
    return now - seen < bound;
  });
  return {
    ...quiescence,
    work,
    quiescent: !quiescence.openTurn && work.length === 0 && quiescence.settleMs === 0,
  };
};

/** How a wait for quiescence ended. */
interface WaitOutcome {
  readonly outcome: "quiescent" | "abandoned" | "cannot-tell";
  /** Session crons it stopped waiting for at their bound. */
  readonly endedCrons: number;
}
const WAIT_ABANDONED: WaitOutcome = { outcome: "abandoned", endedCrons: 0 };

/**
 * The agent's stdio as the host holds it: the platform's `pipe` session, attached over one
 * duplex socket for as long as the process is hosted (stdin, stdout, signals and the session's
 * end, resumed from the next sequence after a cut), and hung up when the process ends.
 */
export interface ProtocolPipe {
  readonly sessionId: string;
  /**
   * Attach for the scope's lifetime, replaying output from `fromSequence`. Its `replayTarget` is
   * the journal's next sequence when the attachment opened, in the numbering its output counts
   * (0-based records): a rehydrate's replay is over once every record before it has been handled.
   * Never the run's telemetry sequence (`outputHighWater`): that counts every event of the run and
   * stays above any record (SLNT-1469).
   */
  readonly attach: (
    fromSequence: bigint,
  ) => Effect.Effect<AttachedSession, SessionAttachError | SealantPlatformError, Scope.Scope>;
  /** Hang the session up: its process ends. A failure is logged, never raised. */
  readonly close: Effect.Effect<void>;
  /** What sealant says of the session now; asked while the output cannot be attached. */
  readonly status: Effect.Effect<PipeStatus>;
}

/** A platform `pipe` session in `workspaceId` as a `ProtocolPipe`, through the principal's client. */
export const protocolPipeOf = (
  sealant: SealantClient["Service"],
  workspaceId: string,
  sessionId: string,
): ProtocolPipe => ({
  sessionId,
  attach: (fromSequence) => sealant.attachSession(workspaceId, sessionId, { fromSequence }),
  close: sealant
    .closeSession(workspaceId, sessionId)
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("protocol host: the agent's session was not hung up").pipe(
          Effect.annotateLogs({ sessionId, code: error.code }),
        ),
      ),
    ),
  status: sealant.sessionStatus(workspaceId, sessionId).pipe(
    Effect.map(
      (session): PipeStatus =>
        session.status === "exited" || session.status === "failed" ? "ended" : "running",
    ),
    // Only sealant's word that the session is gone is an end; an outage says nothing.
    Effect.catch((error) =>
      Effect.succeed<PipeStatus>(
        error.status === 404 || error.status === 410 ? "ended" : "unknown",
      ),
    ),
  ),
});

/** Options needed to initialize a protocol adapter after the pipe process starts. */
/** Internal correspondence between one operation and its unpublished native process. */
export interface HistoryCandidateAuthority {
  readonly operationId: string;
  readonly key: string;
  readonly actorId: string;
  readonly sourceProviderSessionId: string | null;
}
export interface HistoryCandidatePublication extends HistoryCandidateAuthority {
  readonly sessionId: SessionId;
  readonly providerSessionId: string;
}

export interface AttachProtocolProcessInput {
  readonly process: SessionProcess;
  readonly pipe: ProtocolPipe;
  readonly cwd: string;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly permissionMode: "bypass" | "ask";
  /** Execution-owned native plan-file/managed-link check; no API-server filesystem assumptions. */
  readonly claudePlanFile?: AgentStartOptions["claudePlanFile"];
  readonly hooks: ProtocolHostHooks;
  /**
   * Whose login the workspace launched with (docs/adr/0013-whoever-sends-a-turn-pays.md): the
   * session owner's, or a capture-mode join's lease holder's. Null when Mend cannot say.
   */
  readonly launchedWithLoginOf: string | null;
  /**
   * The full path of the conversation's file a resume continues, in a conversation home
   * (docs/adr/0016, decision 6, "Resume never forks"); null or absent otherwise.
   */
  readonly resumePath?: string | null;
  readonly nativeBootstrap?: AgentStartOptions["nativeBootstrap"];
  /** A rollback bootstrap is never published or dispatched by generic readiness. */
  readonly historyCandidate?: HistoryCandidateAuthority;
  /**
   * The person the process runs as in a person-layout executor (decision 1): the payer of every
   * turn it runs, a sender's, one it opens itself or one Mend starts. On attach it takes the
   * conversation's queued turns, wherever they were queued. Null or absent: root, as before.
   */
  readonly runsAs?: string | null;
  /**
   * What the login placed for the process's harness spends (docs/adr/0018): a key with an
   * endpoint makes a turn that could not connect say so, and its adapter keeps the endpoint out
   * of the harness's error words. Absent when Mend cannot say.
   */
  readonly login?: PlacedLogin | undefined;
}

/**
 * Re-attach to a pipe that survived a Mend restart (restart policy v2). The
 * harness never observed the disconnect; the adapter rebuilds its correlation
 * state from the durable record plus a full replay of the recorded output.
 * Dispatch and steers wait until the replay is over (`AttachedSession.replayTarget`).
 */
export type RehydrateProtocolProcessInput = AttachProtocolProcessInput;

interface ProviderEventPosition {
  readonly outputSequence: bigint;
  readonly eventIndex: number;
  /** The output skipped records before this event: its items may hold only their tail. */
  readonly afterSkippedOutput: boolean;
}

type TurnCompleted = Extract<AgentEvent, { readonly _tag: "turn.completed" }>;

/**
 * How long a message sent as a turn ends waits for that turn's checkpoint (SLNT-1263). The engine
 * takes it when the turn ends (`onTurnCompleted`): normally a fraction of a second, a capture
 * flush and a snapshot. Past this the message is sent anyway, and the checkpoint, taken after the
 * next turn began, says so (`next-turn-started`).
 */
const TURN_END_CHECKPOINT_WAIT = Duration.seconds(10);

/** What the harness said about a dispatch's own send while the send's answer was out. */
interface SendWatch {
  /** Whose login the turn runs on. */
  readonly payer: TurnPayer;
  /** The turn a `turn.started` reported meanwhile, bound until the answer names another. */
  started: string | null;
  /** Turn ends that matched no turn, or `started`'s: whose they were waits for the answer. */
  readonly held: Array<TurnCompleted>;
}

/**
 * Where a process's dispatch is with the turn it claimed as `attempt`. While the turn is unsent,
 * only this dispatch moves it.
 */
type DispatchPhase =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Claiming"; readonly attempt: DispatchAttemptId }
  | { readonly _tag: "Claimed"; readonly attempt: DispatchAttemptId; readonly turn: AgentTurn }
  | {
      readonly _tag: "Writing";
      readonly attempt: DispatchAttemptId;
      readonly turn: AgentTurn;
      readonly send: SendWatch;
    }
  | { readonly _tag: "Written"; readonly attempt: DispatchAttemptId; readonly turn: AgentTurn };

const sendWatch = (entry: HostedProcess): SendWatch | null =>
  entry.dispatch._tag === "Writing" ? entry.dispatch.send : null;

interface HostedProcess {
  candidate: HistoryCandidateAuthority | null;
  nativeIdentity: string | null;
  readonly process: SessionProcess;
  readonly adapter: AgentSession;
  readonly pipe: ProtocolPipe;
  /** Closes the process's own scope: its attachment to the pipe ends with it. */
  readonly release: Effect.Effect<void>;
  readonly hooks: ProtocolHostHooks;
  readonly dispatchPermit: Semaphore.Semaphore;
  readonly steerPermit: Semaphore.Semaphore;
  readonly abort: AbortController;
  /** Writes every item snapshot still waiting, streaming ones included. */
  readonly flushItems: Effect.Effect<void>;
  /**
   * Tells whoever watches the conversation live (`ConversationFeed`); says nothing while a
   * rehydrate replays output already told.
   */
  readonly live: (event: ConversationLiveEvent) => Effect.Effect<void>;
  /** Non-null while a rehydrate replay is still behind its high water — dispatch waits on it. */
  readonly gate: Deferred.Deferred<void> | null;
  readonly steerGate: Deferred.Deferred<void> | null;
  /**
   * The login the workspace holds (docs/adr/0013, "The host remembers what the workspace holds"):
   * the one it launched with, or the person the process runs as (docs/adr/0016).
   */
  holds: TurnPayer;
  readonly runsAs: string | null;
  /** The process's login sends its requests to an endpoint (docs/adr/0018, decision 11). */
  readonly endpoint: boolean;
  /** A hand-over to this person's process holds the queue (decision 6). */
  handingOverTo: string | null;
  /** The process was told to stop: a turn its harness opens now ends with it. */
  stopping: boolean;
  steerHolds: number;
  dispatch: DispatchPhase;
  /**
   * A turn the harness opened on its own while another turn held the process: recorded once a
   * dispatch frees the process, or as ended when it ends first.
   */
  parked: HarnessTurn | null;
  /** Provider turns still making progress; idle background work spends normal allowance. */
  readonly activeTurns: Set<string>;
  /**
   * Set while a turn's end is being settled, its checkpoint included (SLNT-1263): a dispatch a new
   * message starts meanwhile waits for it (`TURN_END_CHECKPOINT_WAIT`), so the checkpoint holds
   * that turn's files and none of the next turn's.
   */
  sealing: Deferred.Deferred<void> | null;
  /**
   * A Stop that found this dispatch's turn claimed but not yet bound (SLNT-1021): the dispatch
   * interrupts the turn once it is bound, or cancels it if it puts the turn back. Interrupting the
   * harness's current turn then would stop the wrong work, or nothing.
   */
  stopOnceBound: AgentTurnId | null;
}

const claimOf = (entry: HostedProcess, attempt: DispatchAttemptId | null): DispatchClaim => ({
  sessionId: entry.process.sessionId,
  processId: entry.process.id,
  attempt,
});

/** A claim's move that freed the process recorded the harness turn waiting for it. */
const released = (entry: HostedProcess, harness: HarnessTurn | null, turn: AgentTurn | null) => {
  if (turn !== null && harness !== null && entry.parked === harness) entry.parked = null;
};

/**
 * The login a conversation's workspace launches with: Mend creates it with `{ claude: true }` or
 * `{ codex: true }`, the launching person's chosen default. sealant reports neither that account's id
 * nor its name at create, so both stay unknown.
 */
const launchLogin = (userId: string | null): TurnPayer => ({
  userId,
  accountId: null,
  accountName: null,
});

/**
 * Make the workspace hold the login the next turn runs on, and say whose it is (docs/adr/0013,
 * "The switch sits in dispatch"). Until sealant can write another login into a live workspace, every
 * turn runs on the one the workspace holds; the switch replaces this with the turn's sender's.
 */
const loginForTurn = (entry: HostedProcess): Effect.Effect<TurnPayer> =>
  Effect.succeed(entry.holds);

/**
 * How long a streaming item's next store write waits once a delta grew it, so a reply is written a
 * few times a second instead of once per token. Whoever watches hears each delta at once from the
 * conversation feed. A new item, a finished one, a request, the turn's end and a detach write at
 * once, with every snapshot waiting before them.
 */
export const STREAMED_ITEM_WRITE_DELAY = Duration.millis(400);

/**
 * How long a rehydrate's output must stay quiet, with every record handled, before its replay is
 * taken as over when the platform does not say where it ends. The platform sends the recorded
 * output back to back, so a pause this long means the replay is done. An agent still streaming
 * across the restart holds turns until it pauses this long, which it does between steps; it has
 * a turn running meanwhile, so none would start anyway.
 */
export const REPLAY_QUIET = Duration.millis(300);

/**
 * How long a rehydrate waits for the attachment's first frame, which says where the replay ends
 * (`replayTarget`), before it reads a silent attachment as an older sealant's idle session.
 * sealant sends `ready` once it has read where its journal stands, which a cold or busy daemon
 * can take a second or two to do.
 */
export const REPLAY_READY_WAIT = Duration.seconds(5);

/** How often a rehydrate checks whether its replay is over. */
const REPLAY_POLL = Duration.millis(50);

/** How long a closing host waits for each process's waiting snapshots to be written. */
const SHUTDOWN_ITEM_FLUSH = Duration.seconds(5);

/** Completes once `signal` aborts. */
const aborted = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) return resume(Effect.void);
    const onAbort = () => resume(Effect.void);
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

/** An item's update with its text within `ITEM_TEXT_LIMIT`; any other event as it is. */
const withItemTextCapped = (event: AgentEvent): AgentEvent =>
  event._tag === "item.updated" &&
  event.item.text !== null &&
  event.item.text.length > ITEM_TEXT_LIMIT
    ? { ...event, item: { ...event.item, text: capItemText(event.item.text) } }
    : event;

/** The live event for a turn's end, by how it ended. */
const turnEnded = (processId: SessionProcessId, ended: TurnCompleted): ConversationLiveEvent => {
  const turn = { processId, providerTurnId: ended.providerTurnId };
  switch (ended.status) {
    case "completed":
      return { type: "turn.completed", ...turn };
    case "failed":
      return { type: "turn.failed", ...turn, error: ended.error };
    case "interrupted":
    case "cancelled":
      return { type: "turn.cancelled", ...turn };
  }
};

/** What the protocol host offers: see {@link ProtocolHost}. */
export interface ProtocolHostShape {
  readonly prepareHistoryReplacement?: (
    input: AttachProtocolProcessInput,
  ) => Effect.Effect<string, SealantPlatformError | ProtocolProcessError>;
  /** Stop and observe every candidate writer before files can change. */
  readonly stopHistoryReplacement?: (
    processId: SessionProcessId,
    stop: Effect.Effect<boolean, SealantPlatformError | RollbackRefusedError>,
  ) => Effect.Effect<void, SealantPlatformError | ProtocolProcessError | RollbackRefusedError>;
  /** Only a stopped, verified candidate can publish the atomic history commit. */
  readonly publishHistoryReplacement?: (
    processId: SessionProcessId,
    candidate: HistoryCandidatePublication,
    commit: Effect.Effect<RollbackOperation, RollbackRefusedError>,
  ) => Effect.Effect<RollbackOperation, RollbackRefusedError>;
  readonly attach: (
    input: AttachProtocolProcessInput,
  ) => Effect.Effect<void, SealantPlatformError | ProtocolProcessError>;
  /** Boot-time re-attachment to a surviving pipe; a no-op when the process is already hosted. */
  readonly rehydrate: (
    input: RehydrateProtocolProcessInput,
  ) => Effect.Effect<void, SealantPlatformError | ProtocolProcessError>;
  readonly submitTurn: (
    sessionId: SessionId,
    input: string,
    author: string | null,
    launchCorrelationId?: string | null,
    selection?: TurnSelection,
  ) => Effect.Effect<AgentTurn, ProtocolHostNotLiveError | HistoryAdmissionRefusedError>;
  /**
   * `starting`: the session's conversation is starting (SLNT-1237). With no process of it hosted
   * yet, the message waits on the server as a waiting turn for the process that comes up, in
   * place of a refusal.
   */
  readonly sendMessage: (
    input: SendMessageInput,
    choice: MessageChoice,
    starting?: boolean,
  ) => Effect.Effect<SessionMessageResult, MessageSendError>;
  readonly steerTurn: (input: SteerTurnInput) => Effect.Effect<AgentTurnSteer, TurnSteerError>;
  readonly interruptTurn: (turnId: AgentTurnId) => Effect.Effect<void, ProtocolHostNotLiveError>;
  readonly respondRequest: (
    request: AgentRequest,
    response:
      | { readonly decision: AgentApprovalDecision; readonly answers?: never }
      | { readonly answers: AgentInputAnswers; readonly decision?: never },
    decidedBy: string,
  ) => Effect.Effect<
    AgentRequest,
    ProtocolHostNotLiveError | AgentRequestNotFoundError | AgentRequestAlreadyResolvedError
  >;
  readonly detach: (processId: SessionProcessId) => Effect.Effect<void>;
  /**
   * Stops a hosted process with `stop` and detaches it only once `stopped` says the stop ended
   * it. Until then the host keeps it, told it is stopping: nothing more is dispatched to it, and
   * an output the stop ends is not settled as its own end. A stop that fails, or that did not end
   * it (a close the platform refused), leaves it hosted as it was, never running with nothing
   * managing it. A process this host does not hold is only stopped.
   */
  readonly detachAfter: <A, E, R>(
    processId: SessionProcessId,
    stop: Effect.Effect<A, E, R>,
    stopped: (result: A) => boolean,
  ) => Effect.Effect<A, E, R>;
  readonly has: (processId: SessionProcessId) => Effect.Effect<boolean>;
  /** Read at dispatch so a retained stream follows completion, Stop and the next turn. */
  readonly requestPriority: (processId: SessionProcessId) => SealantRequestPriority;
  /**
   * What a hosted process has in flight now (docs/adr/0016, decision 6); null when this Mend
   * does not host it.
   */
  readonly quiescence: (processId: SessionProcessId) => Effect.Effect<AgentQuiescence | null>;
  /**
   * Wait until a hosted process is quiescent (decided, then re-checked after the settle), saying
   * what it waits for as it goes; nothing is killed. A process this Mend does not host, or one
   * that ended, waits for nothing.
   */
  readonly awaitQuiescent: (
    processId: SessionProcessId,
    waiting?: (quiescence: AgentQuiescence) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  /** End one piece of background work from the waiting line (Claude's task stop, Codex's terminate and goal clear). */
  readonly endWork: (
    processId: SessionProcessId,
    work: Pick<AgentBackgroundWork, "kind" | "id">,
  ) => Effect.Effect<void, ProtocolHostNotLiveError>;
  /**
   * The process stops for the conversation's next one (decision 6, "The stop"): a turn its
   * harness started on its own is recorded as interrupted by the hand-over, under its person, a
   * turn claimed but never sent goes back to the queue, and the queued turns stay for the next
   * process. Then it is detached.
   */
  readonly detachForHandOver: (
    processId: SessionProcessId,
    /** Turns submitted until the next process starts queue on the conversation (the default). */
    queueOnConversation?: boolean,
  ) => Effect.Effect<void>;
}

const adapterNameOf = (harness: string | null): AgentAdapterName =>
  harness === "claude" ? "claude" : harness === "antigravity" ? "antigravity" : "codex";

const adapterFor = (harness: string | null): AgentAdapter => {
  switch (adapterNameOf(harness)) {
    case "claude":
      return ClaudeAdapter;
    case "antigravity":
      return AntigravityAdapter;
    case "codex":
      return CodexAdapter;
  }
};

/**
 * Whether a rehydrate of an adapter that lines output up with turns by order (`turnsByOrder`)
 * needs the output's start. It does when a turn that completed sits beside one still open: the
 * completed turn's end may be in what was lost, and the open turn's output would be read as its.
 * A Claude control recorded for an open turn names a line counted from the start, too. Without
 * either, the adapter drops the completed turns at the gap and carries on.
 */
const replayNeedsItsStart = (
  rehydrate: AgentRehydrateOptions,
  controls: ReadonlyArray<AgentControlCheckpoint>,
): boolean => {
  const completed = rehydrate.completedProviderTurnIds ?? new Set<string>();
  const open = new Set(rehydrate.replayProviderTurnIds.filter((id) => !completed.has(id)));
  if (open.size === 0) return false;
  return (
    rehydrate.replayProviderTurnIds.some((id) => completed.has(id)) ||
    controls.some((control) => open.has(control.providerTurnId))
  );
};

/** stdin the platform refused because the session had ended: none of it reached the agent. */
const isInputRefusal = (cause: unknown): cause is SessionEndedError =>
  cause instanceof SessionEndedError;

const protocolFailed = (operation: string, cause: unknown): ProtocolProcessError =>
  new ProtocolProcessError({
    reason: "failed",
    message: `Agent protocol ${operation} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    cause,
  });

/** What one pass of a repeated step found: done, or worth another pass. */
const SETTLED = "settled" as const;
const AGAIN = "again" as const;
const isSettled = (step: typeof SETTLED | typeof AGAIN): boolean => step === SETTLED;

/**
 * How often a projected agent event is saved again while storage is away: soon at first, then
 * every 5 s, about a minute in all (0.25 + 0.5 + 1 + 2 + 4 s, then ten times 5 s). Long enough
 * for a Postgres restart or failover; a process whose events still cannot be saved then ends.
 */
const PROJECTION_RETRY = Schedule.max([
  Schedule.min([Schedule.exponential("250 millis"), Schedule.spaced("5 seconds")]),
  Schedule.recurs(15),
]);

/** The provider turn an agent event is about, for a log line; null for a process-wide one. */
const providerTurnOf = (event: AgentEvent): string | null => {
  switch (event._tag) {
    case "turn.started":
    case "harness-turn.started":
    case "turn.completed":
    case "content.delta":
      return event.providerTurnId;
    case "item.updated":
      return event.item.providerTurnId;
    case "request.opened":
      return event.request.providerTurnId;
    default:
      return null;
  }
};

/** `retried`, given up once `live` says the process it is for is gone. */
const untilItLands = (
  attempt: Effect.Effect<void>,
  warning: string,
  about: Readonly<Record<string, string>>,
  live: () => boolean = () => true,
): Effect.Effect<void> =>
  retried(
    attempt.pipe(
      Effect.catchCause((cause) =>
        live() || Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void,
      ),
    ),
    warning,
    about,
  );

/** What the host reads and writes through: the conversation, its processes and sessions, MCP apps. */
type ProtocolHostRequirements =
  | ConversationTurnsRepo
  | ConversationDispatchRepo
  | ConversationSteersRepo
  | ConversationItemsRepo
  | ConversationRequestsRepo
  | ConversationProtocolStateRepo
  | ConversationAdmissionsRepo
  | SessionProcessObservationsRepo
  | SessionProcessesRepo
  | SessionLaunchRecordsRepo
  | McpAppsRepo;

/** The host with its session scope registry left open: `ProtocolHost.layerNoDeps`. */
const layerNoDeps: Layer.Layer<
  ProtocolHost | McpAppConnections,
  never,
  ProtocolHostRequirements | SessionScopeRegistry
> = Layer.effectContext(
  Effect.gen(function* () {
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationDispatch = yield* ConversationDispatchRepo;
    const conversationSteers = yield* ConversationSteersRepo;
    const conversationItems = yield* ConversationItemsRepo;
    const conversationRequests = yield* ConversationRequestsRepo;
    const conversationProtocolState = yield* ConversationProtocolStateRepo;
    const conversationAdmissions = yield* ConversationAdmissionsRepo;
    // Each turn's trace, continued from the context it was accepted in (turn-trace.ts).
    const turnTraces = makeTurnTraces(conversationTurns.traceOf);
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const processes = yield* SessionProcessesRepo;
    const sessions = yield* SessionLaunchRecordsRepo;
    const apps = yield* McpAppsRepo;
    const sessionScopes = yield* SessionScopeRegistry;
    const capturing = new Set<AgentItemId>();
    const scope = yield* Effect.scope;
    const hosted = new Map<SessionProcessId, HostedProcess>();
    // A closing host writes what its processes streamed last: the snapshots a write delay held
    // back would otherwise be lost with the process. Added first, so it runs after the readers
    // stop, and before the database closes, which is in a scope outside this one.
    yield* Effect.addFinalizer(() =>
      Effect.forEach(
        [...hosted.values()],
        (entry) => entry.flushItems.pipe(Effect.timeoutOption(SHUTDOWN_ITEM_FLUSH)),
        // The database pool's size bounds the writes that can overlap; a handful is plenty.
        { concurrency: 4, discard: true },
      ),
    );
    const stoppedCandidates = new Map<
      SessionProcessId,
      {
        readonly sessionId: SessionId;
        readonly providerSessionId: string;
        readonly authority: HistoryCandidateAuthority;
      }
    >();
    const requestPriority = (processId: SessionProcessId): SealantRequestPriority => {
      const entry = hosted.get(processId);
      return entry !== undefined &&
        !entry.stopping &&
        !entry.abort.signal.aborted &&
        (entry.dispatch._tag !== "Idle" || entry.activeTurns.size > 0)
        ? "interactive"
        : "normal";
    };
    /**
     * Conversations between a stop and the next start (decision 6): a turn submitted now queues on
     * the conversation (on the stopping process's row, which the next process takes on attach).
     */
    const handingOver = new Map<SessionId, SessionProcessId>();

    const lookupTurn = Effect.fnUntraced(function* (sessionId: SessionId, providerTurnId: string) {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const turn = yield* conversationTurns.byProviderTurnId(sessionId, providerTurnId);
        if (turn !== null) return turn;
        yield* Effect.sleep("10 millis");
      }
      return null;
    });

    /** Fails a queued turn and says so; a turn that ended otherwise meanwhile (a Stop) is left alone. */
    const failTurnAndReport = (entry: HostedProcess, turnId: AgentTurnId, words: string) =>
      conversationDispatch.failTurn(turnId, words).pipe(
        Effect.flatMap(entry.hooks.onTurnCompleted),
        Effect.catchTag("AgentTurnNotFoundError", () => Effect.void),
      );

    /** Every dispatch of this host that holds a claim: no one else moves its turn. */
    const liveAttempts = new Set<DispatchAttemptId>();
    /** Left by a dispatch that is gone, or claimed before attempts were recorded. */
    const heldByNoDispatch = (attempt: DispatchAttemptId | null) =>
      attempt === null || !liveAttempts.has(attempt);

    /** The harness turn that waits for the process, unless the process is being stopped. */
    const waitingHarness = (entry: HostedProcess): HarnessTurn | null =>
      entry.stopping || hosted.get(entry.process.id) !== entry ? null : entry.parked;

    /** An ended turn: its open requests close, and the engine hears of it. */
    const reportEnded = (
      entry: HostedProcess,
      turn: AgentTurn,
      nativeHistory?: NativeHistoryObservation,
    ) =>
      Effect.gen(function* () {
        yield* conversationDispatch.cancelOpenForTurn(turn.id);
        yield* entry.hooks.onRequestChanged(entry.process.sessionId);
        yield* entry.hooks.onTurnCompleted(turn, nativeHistory);
      });

    /** Puts back the claimed, unsent turn; the harness turn waiting for the process takes it. */
    const putBack = (
      entry: HostedProcess,
      attempt: DispatchAttemptId,
      bound: string | null = null,
    ) =>
      Effect.gen(function* () {
        const harness = waitingHarness(entry);
        const turn = yield* conversationDispatch.putBackOwn(claimOf(entry, attempt), {
          bound,
          harness,
        });
        released(entry, harness, turn);
        // A Stop found it claimed: back in the queue, it is cancelled as the Stop would have.
        if (turn !== null && entry.stopOnceBound === turn.id) {
          entry.stopOnceBound = null;
          yield* conversationDispatch.cancelQueuedTurn(turn.id);
          yield* entry.hooks.onRequestChanged(turn.sessionId);
        }
        return turn;
      });

    /**
     * Fails the claimed, unsent turn with `words` and says so; true when it did. A turn a Stop,
     * a hand-over or a restart decided first is left alone.
     */
    const failClaimed = (
      entry: HostedProcess,
      attempt: DispatchAttemptId,
      words: string,
      bound: string | null = null,
    ) =>
      Effect.gen(function* () {
        const harness = waitingHarness(entry);
        const turn = yield* conversationDispatch.failOwn(claimOf(entry, attempt), words, {
          bound,
          harness,
        });
        released(entry, harness, turn);
        if (turn === null) return false;
        if (bound !== null) entry.activeTurns.delete(bound);
        yield* entry.hooks.onTurnCompleted(turn);
        return true;
      });

    /** A turn's end, matched by its provider turn id only; null when no turn has that id. */
    const applyCompletion = (entry: HostedProcess, ended: TurnCompleted) =>
      Effect.gen(function* () {
        entry.activeTurns.delete(ended.providerTurnId);
        const turn = yield* conversationDispatch.completeTurn(
          ended.providerTurnId,
          entry.process.sessionId,
          ended.status,
          ended.usage,
          ended.error,
          entry.endpoint ? (ended.unreachable ?? null) : null,
        );
        if (turn !== null) {
          yield* turnTraces.end(turn, ended.providerTurnId);
          yield* reportEnded(entry, turn, ended.nativeHistory);
        }
        return turn;
      });

    /**
     * A turn's end. One no turn matches while a send is out may be that send's own (Codex can end
     * a fast turn before it answers): it waits for the answer. A waiting harness turn that ends is
     * recorded as ended. Anything else is nobody's turn and changes no row.
     */
    const settleCompletion = (entry: HostedProcess, ended: TurnCompleted): Effect.Effect<void> =>
      Effect.gen(function* () {
        const send = sendWatch(entry);
        if (send !== null && send.started === ended.providerTurnId) {
          send.held.push(ended);
          return SETTLED;
        }
        if ((yield* applyCompletion(entry, ended)) !== null) return SETTLED;
        const parked = entry.parked;
        if (parked !== null && parked.providerTurnId === ended.providerTurnId) {
          entry.parked = null;
          const opening = yield* conversationTurns.openHarnessTurn(
            entry.process.sessionId,
            entry.process.id,
            parked.providerTurnId,
            parked.reason,
            parked.payer,
            { status: ended.status, usage: ended.usage, error: ended.error },
          );
          if (opening._tag === "Recorded")
            yield* reportEnded(entry, opening.turn, ended.nativeHistory);
          return SETTLED;
        }
        if (send === null) return SETTLED;
        if (sendWatch(entry) === send) {
          send.held.push(ended);
          return SETTLED;
        }
        // The send was answered meanwhile, and bound before it stopped holding ends: once more.
        return AGAIN;
      }).pipe(Effect.repeat({ until: isSettled }), Effect.asVoid);

    /**
     * Records the turn the harness took for this send, again until it lands. A claim another
     * decided meanwhile (a Stop, a hand-over, a restart) binds nothing, and what was written is
     * interrupted. Then the ends the send held are applied, its own by id, the rest dropped.
     */
    const finishSend = (
      entry: HostedProcess,
      phase: Extract<DispatchPhase, { readonly _tag: "Writing" }>,
      providerTurnId: string,
    ) =>
      Effect.gen(function* () {
        const { attempt, turn, send } = phase;
        entry.activeTurns.add(providerTurnId);
        const replacing =
          send.started !== null && send.started !== providerTurnId ? send.started : null;
        if (replacing !== null) entry.activeTurns.delete(replacing);
        if (replacing !== null)
          yield* Effect.logWarning(
            "protocol host: Codex answered a send with another turn than the one that started meanwhile",
          ).pipe(Effect.annotateLogs({ turnId: turn.id, started: replacing, providerTurnId }));
        const bound = yield* retried(
          Effect.suspend(() =>
            conversationDispatch.bindOwnSend(
              claimOf(entry, attempt),
              providerTurnId,
              send.payer,
              replacing,
            ),
          ),
          "protocol host: a sent turn was not recorded",
          { turnId: turn.id },
        );
        entry.dispatch = { _tag: "Written", attempt, turn };
        // Read in the same step that names the phase Written: a Stop from here on interrupts the
        // turn itself, and one before it left this mark (`interruptTurn`).
        const stopped = entry.stopOnceBound === turn.id;
        if (stopped) entry.stopOnceBound = null;
        const own = send.held.filter((ended) => ended.providerTurnId === providerTurnId);
        if (bound !== null || own.length > 0) yield* turnTraces.begin(turn, providerTurnId);
        if ((bound === null || stopped) && own.length === 0) {
          if (bound === null) entry.activeTurns.delete(providerTurnId);
          yield* entry.adapter
            .interrupt()
            .pipe(
              Effect.ignore({ log: "Debug", message: "protocol host: interrupt failed; skipped" }),
            );
        }
        for (const ended of own) yield* applyCompletion(entry, ended);
      });

    /**
     * After a failure mid-dispatch, the turn this pass claimed goes back or is settled, again until
     * that lands: a turn left running and unbound would block the process's queue for good.
     */
    const leaveNothingStuck = (entry: HostedProcess): Effect.Effect<void> => {
      const phase = entry.dispatch;
      const live = () => hosted.get(entry.process.id) === entry;
      switch (phase._tag) {
        case "Idle":
        case "Written":
          return Effect.void;
        case "Claiming":
        case "Claimed":
          // A claim whose answer was lost may have committed: its attempt names what it took.
          return untilItLands(
            Effect.asVoid(putBack(entry, phase.attempt)),
            "protocol host: a claimed turn was not put back",
            { processId: entry.process.id },
            live,
          );
        case "Writing":
          // The next turn is dispatched however the settling went: one whose answer was lost may
          // have landed, and a turn still running holds the queue by itself.
          return untilItLands(
            Effect.asVoid(failClaimed(entry, phase.attempt, TURN_DELIVERY_UNCONFIRMED)),
            "protocol host: an unconfirmed turn was not settled",
            { turnId: phase.turn.id },
            live,
          ).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                live()
                  ? Effect.asVoid(forkSealantBackground(dispatchNext(entry), scope))
                  : Effect.void,
              ),
            ),
          );
      }
    };

    const dispatchOne = (entry: HostedProcess): Effect.Effect<"next" | "done"> => {
      const attempt = DispatchAttemptId.make(crypto.randomUUID());
      return Effect.gen(function* () {
        liveAttempts.add(attempt);
        entry.dispatch = { _tag: "Claiming", attempt };
        const turn = yield* conversationDispatch.claimNextTurn(entry.process.id, attempt);
        if (turn === null) return "done";
        entry.dispatch = { _tag: "Claimed", attempt, turn };
        return yield* turnTraces.dispatch(turn, dispatchClaimed(entry, attempt, turn));
      }).pipe(
        withSealantRequestPriority("interactive"),
        Effect.onError(() => leaveNothingStuck(entry)),
        Effect.ensuring(
          Effect.sync(() => {
            entry.dispatch = { _tag: "Idle" };
            entry.stopOnceBound = null;
            liveAttempts.delete(attempt);
          }),
        ),
      );
    };

    /** The rest of a dispatch, once it claimed `turn`: in the turn's own trace (`dispatchOne`). */
    const dispatchClaimed = (
      entry: HostedProcess,
      attempt: DispatchAttemptId,
      turn: AgentTurn,
    ): Effect.Effect<"next" | "done"> =>
      Effect.gen(function* () {
        const steering = entry.hooks.sharedControl;
        if (steering !== undefined) {
          const decision = yield* steering.decide(turn);
          if (decision.kind === "refuse") {
            yield* failClaimed(entry, attempt, decision.words);
            return "next";
          }
          if (decision.kind === "hand-over") {
            // An agent that cannot say what it runs (a Codex started before shared steering)
            // is never stopped on a guess: it takes its own person's turns as before, and
            // nobody else's until it ends or restarts (review 2 of mend#572, P2-1).
            if (!(yield* entry.adapter.reportsBackgroundWork())) {
              if (decision.sender !== entry.runsAs) {
                yield* failClaimed(entry, attempt, STARTED_BEFORE_STEERING);
                return "next";
              }
            } else {
              yield* putBack(entry, attempt);
              yield* beginHandOver(entry, turn, decision.sender, steering);
              return "done";
            }
          }
        }
        const payer = yield* loginForTurn(entry);
        // A stop that began meanwhile puts back what was claimed: nothing may be written now.
        if (hosted.get(entry.process.id) !== entry || entry.stopping) {
          yield* putBack(entry, attempt);
          return "done";
        }
        const writing = {
          _tag: "Writing",
          attempt,
          turn,
          send: { payer, started: null, held: [] },
        } as const satisfies DispatchPhase;
        entry.dispatch = writing;
        const appContext = yield* apps
          .contextForSession(entry.process.sessionId)
          .pipe(
            Effect.catch(() =>
              Effect.logWarning("Failed to read MCP app model context.").pipe(Effect.as([])),
            ),
          );
        const restores =
          turn.author === null ||
          turn.origin !== "request" ||
          entry.hooks.restoreNotes === undefined
            ? []
            : yield* entry.hooks.restoreNotes(turn);
        const sent = yield* entry.adapter
          .sendTurn(
            messageWithRestoreNotes(messageWithMergeBack(turn.input, turn.mergeBack), restores),
            turn.selection,
            { appContext },
          )
          .pipe(Effect.withSpan("mend.turn.input"), Effect.result);
        if (sent._tag === "Success") {
          yield* finishSend(entry, writing, sent.success);
          return "done";
        }
        const failure = sent.failure;
        if (failure instanceof AgentSelectionRequiresReplacementError) {
          const replace = entry.hooks.replaceSelection;
          const sender = entry.runsAs ?? payer.userId;
          if (replace === undefined || sender === null || turn.selection === null) {
            yield* failClaimed(
              entry,
              attempt,
              "Claude could not restore its default effort in this conversation.",
            );
            return "next";
          }
          yield* putBack(entry, attempt);
          yield* beginHandOver(
            entry,
            turn,
            sender,
            {
              decide: () => Effect.succeed({ kind: "send" }),
              waiting: () => Effect.void,
              handOver: (as, _id, check) => replace(as, turn, check),
            },
            true,
          );
          return "done";
        }

        // Input refused because the session had ended is a definite refusal, not lost delivery.
        // Keep the platform's explanation so the person knows nothing reached the agent.
        if (
          failure._tag === "AgentTurnDeliveryError" &&
          failure.cause instanceof AgentProtocolError &&
          isInputRefusal(failure.cause.cause)
        ) {
          yield* failClaimed(
            entry,
            attempt,
            `The platform refused this turn before it reached the agent: ${failure.cause.message}`,
            writing.send.started,
          );
          return "next";
        }
        const uncertain =
          failure._tag === "AgentTurnDeliveryError" && failure.certainty === "uncertain";
        const started = writing.send.started;
        // The answer was lost, and the harness said meanwhile that the turn started: it was written.
        if (uncertain && started !== null) {
          yield* finishSend(entry, writing, started);
          return "done";
        }
        // From here what started meanwhile was another turn: the send was refused or never written.
        // Busy: the harness is in a turn of its own, and that turn's end dispatches this one.
        // Not written: the next trigger dispatches it, never a loop here.
        if (
          failure._tag === "AgentTurnBusyError" ||
          (failure._tag === "AgentTurnDeliveryError" && failure.certainty === "not-written")
        ) {
          entry.dispatch = { _tag: "Claimed", attempt, turn };
          yield* putBack(entry, attempt, started);
          return "done";
        }
        if (uncertain)
          return (yield* failClaimed(entry, attempt, TURN_DELIVERY_UNCONFIRMED)) ? "next" : "done";
        yield* failClaimed(entry, attempt, String(failure), started);
        return "next";
      });

    const dispatchNext = (entry: HostedProcess): Effect.Effect<void> =>
      entry.dispatchPermit.withPermit(
        Effect.gen(function* () {
          // A rehydrate replay still behind its high water must finish before
          // any queued turn reaches the harness: the adapter's present is not
          // yet the harness's present. Waiting inside the permit is safe — the
          // gate resolves from an independent watcher fiber.
          if (entry.gate !== null) yield* Deferred.await(entry.gate);
          // A turn that just ended is still being settled: its checkpoint is taken before the next
          // turn reaches the harness, unless that takes longer than the wait (SLNT-1263).
          const sealing = entry.sealing;
          if (sealing !== null) {
            const since = yield* Clock.currentTimeMillis;
            const sealed = yield* Deferred.await(sealing).pipe(
              Effect.timeoutOption(TURN_END_CHECKPOINT_WAIT),
            );
            const waitedMs = (yield* Clock.currentTimeMillis) - since;
            yield* (
              Option.isNone(sealed)
                ? Effect.logWarning(
                    "protocol host: the last turn's checkpoint is still being taken · sending the next turn",
                  )
                : Effect.logInfo(
                    "protocol host: the next turn waited for the last turn's checkpoint · observed",
                  )
            ).pipe(
              Effect.annotateLogs({
                sessionId: entry.process.sessionId,
                processId: entry.process.id,
                waitedMs,
              }),
            );
          }
          // Drain until one turn is accepted or the queue is empty. A rejected turn (bad model,
          // transient send failure) must not strand the turns queued behind it: nothing else
          // re-enters dispatch until the NEXT accepted turn completes.
          yield* Effect.suspend(() =>
            // A hand-over holds the queue: the waiting turn keeps its place, and so do the turns
            // behind it (decision 6).
            hosted.get(entry.process.id) !== entry ||
            entry.stopping ||
            entry.steerHolds > 0 ||
            entry.handingOverTo !== null
              ? Effect.succeed("done" as const)
              : dispatchOne(entry),
          ).pipe(Effect.repeat({ until: (dispatched) => dispatched === "done" }));
        }),
      );

    /** A caller's dispatch runs in the host's scope: a caller that goes away stops none of it. */
    const dispatchJoined = (entry: HostedProcess): Effect.Effect<void> =>
      forkSealantBackground(dispatchNext(entry), scope).pipe(Effect.flatMap(Fiber.join));

    /**
     * Wait for a hosted process to be quiescent (decision 6): decided, then re-checked once the
     * settle has passed; what holds it is said on every look. A process gone from the host (it
     * ended, or another Mend took it) holds nothing.
     */
    const waitQuiescent = (
      entry: HostedProcess,
      waiting: (quiescence: AgentQuiescence) => Effect.Effect<void>,
      /** Asked on every look: false stops the wait (the waiting turn is gone). */
      stillWanted: Effect.Effect<boolean> = Effect.succeed(true),
      /**
       * A hand-over's wait: the process leaving the host (a takeover detached it, or it ended) is
       * not "quiescent" for it, and the turn keeps its place for the conversation's next process
       * (review 2 of mend#572, P3-1). Its `unreported` clock outlives each wait, so the hand-over's
       * deadline holds across its attempts.
       */
      handOver: { readonly unreported: UnreportedClock } | null = null,
    ): Effect.Effect<WaitOutcome> =>
      Effect.gen(function* () {
        const forHandOver = handOver !== null;
        let decided = false;
        /** When this wait first saw each bounded piece of work (`CONVERSATION_WAIT_BOUNDS_MS`). */
        const firstSeen = new Map<string, number>();
        /** Since when the agent has not said what it runs: it refused to, or could not answer. */
        const unreported: UnreportedClock = handOver?.unreported ?? { since: null };
        /** One look at the process: what the wait decided, or null to look again after a pause. */
        const look: Effect.Effect<WaitOutcome | null> = Effect.gen(function* () {
          if (hosted.get(entry.process.id) !== entry) {
            return forHandOver ? WAIT_ABANDONED : { outcome: "quiescent" as const, endedCrons: 0 };
          }
          if (!(yield* stillWanted)) return WAIT_ABANDONED;
          const asked = yield* Clock.currentTimeMillis;
          // Past a hand-over's deadline nothing is asked again: one more question to an agent
          // that has not answered could take its whole RPC timeout.
          if (forHandOver && unreported.since !== null && unreportedLeft(unreported, asked) <= 0)
            return { outcome: "cannot-tell", endedCrons: 0 };
          const looked = yield* entry.adapter.quiescence().pipe(Effect.result);
          // A process that went away has nothing left to wait for (it leaves the host); one that
          // could not answer this time is asked again: nothing is stopped on a guess. A hand-over
          // asks again only until its deadline: Codex failing `thread/backgroundTerminals/list`
          // every time says no more than one refusing it, and the waiting turn fails the same way.
          if (looked._tag === "Failure") {
            decided = false;
            if (!forHandOver) {
              yield* Effect.sleep(WAIT_POLL);
              return null;
            }
            unreported.since ??= asked;
            const left = unreportedLeft(unreported, yield* Clock.currentTimeMillis);
            if (left <= 0) return { outcome: "cannot-tell", endedCrons: 0 };
            yield* Effect.sleep(
              Duration.min(Duration.fromInputUnsafe(WAIT_POLL), Duration.millis(left)),
            );
            return null;
          }
          const now = yield* Clock.currentTimeMillis;
          // Never a stop on a guess: what the agent would not say is waited for, and then the
          // waiting turn fails with words while the agent goes on (review 2 of mend#572, P2-1).
          // The owner's own takeover of their agent is held by it for as long, no longer.
          if (looked.success.work.some((work) => work.kind === "unknown")) {
            unreported.since ??= now;
          } else {
            unreported.since = null;
          }
          const unreportedSince = unreported.since;
          const unreportedOver =
            unreportedSince !== null && now - unreportedSince >= CONVERSATION_UNREPORTED_WAIT_MS;
          if (unreportedOver && forHandOver) return { outcome: "cannot-tell", endedCrons: 0 };
          const quiescence = waitedOut(
            unreportedOver
              ? {
                  ...looked.success,
                  work: looked.success.work.filter((work) => work.kind !== "unknown"),
                }
              : looked.success,
            firstSeen,
            now,
          );
          if (quiescence.quiescent) {
            if (decided) {
              // The session crons it no longer waited for end with the process (P3-4).
              const endedCrons = looked.success.work.filter((work) => work.kind === "cron").length;
              return { outcome: "quiescent", endedCrons };
            }
            decided = true;
            yield* Effect.sleep("50 millis");
            return null;
          }
          decided = false;
          yield* waiting(quiescence);
          const pause =
            quiescence.settleMs > 0 && !quiescence.openTurn && quiescence.work.length === 0
              ? Duration.millis(Math.max(quiescence.settleMs, 50))
              : Duration.fromInputUnsafe(WAIT_POLL);
          // A hand-over waiting on unreported work looks again no later than its deadline.
          yield* Effect.sleep(
            forHandOver && unreportedSince !== null
              ? Duration.min(pause, Duration.millis(Math.max(0, unreportedLeft(unreported, now))))
              : pause,
          );
          return null;
        });
        return yield* look.pipe(
          Effect.repeat({ until: (outcome): outcome is WaitOutcome => outcome !== null }),
        );
      });

    /**
     * A queued turn of another sender (or this sender's, once shared control asks for the neutral
     * context): it waits for this process's own work, the waiting line said to both people, then
     * the engine stops this process and starts the conversation's next one (decision 6). A
     * hand-over that fails fails the waiting turn with its words, and the queue goes on here.
     */
    const beginHandOver = (
      entry: HostedProcess,
      turn: AgentTurn,
      sender: string,
      steering: ProtocolSharedControl,
      replacingSelection = false,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (entry.handingOverTo !== null) return;
        entry.handingOverTo = sender;
        handingOver.set(entry.process.sessionId, entry.process.id);
        /** The hand-over's one deadline for an agent that does not say what it runs. */
        const unreported: UnreportedClock = { since: null };
        // Read until storage answers: a read lost to a storage blip used to end the hand-over's
        // fiber with `handingOverTo` still set, and the conversation's queue held for good.
        const waitingTurn = retried(
          Effect.suspend(() => conversationTurns.byTurnId(turn.id)),
          "protocol host: a hand-over's waiting turn was not read · retrying",
          { processId: entry.process.id, turnId: turn.id },
        );
        /**
         * The waiting turn still waits for this sender: queued, and its decision still a hand-over
         * to them. Withdrawn, cancelled (control turned off, the sender removed), or decided
         * otherwise since, it is not: the queue is freed and nothing is written or started for
         * them (review of mend#572, P2-1).
         */
        const stillWanted = Effect.gen(function* () {
          const now = yield* waitingTurn;
          if (now === null || now.status !== "queued") return false;
          if (replacingSelection) return true;
          const decision = yield* steering.decide(now);
          return decision.kind === "hand-over" && decision.sender === sender;
        });
        const abandon = Effect.gen(function* () {
          entry.handingOverTo = null;
          if (handingOver.get(entry.process.sessionId) === entry.process.id) {
            handingOver.delete(entry.process.sessionId);
          }
          yield* steering.waiting(null);
          if (hosted.get(entry.process.id) === entry) yield* dispatchNext(entry);
        });
        /** The waiting turn fails with these words, and the queue goes on here. */
        const failWaiting = (words: string) =>
          Effect.gen(function* () {
            entry.handingOverTo = null;
            entry.stopping = false;
            if (handingOver.get(entry.process.sessionId) === entry.process.id) {
              handingOver.delete(entry.process.sessionId);
            }
            yield* steering.waiting(null);
            const waiting = yield* waitingTurn;
            if (waiting !== null && waiting.status === "queued")
              yield* failTurnAndReport(entry, turn.id, words);
            if (hosted.get(entry.process.id) === entry) yield* dispatchNext(entry);
          });
        yield* forkSealantBackground(
          Effect.gen(function* () {
            // Waits, then hands over; a hand-over that finds at the stop that the turn no longer
            // waits, or that the process is busy again, gives everything back and waits again.
            const attempt = Effect.gen(function* () {
              const waited = yield* waitQuiescent(
                entry,
                (quiescence) =>
                  replacingSelection && quiescence.work.length > 0
                    ? conversationDispatch
                        .failTurn(
                          turn.id,
                          "Claude cannot restore the default reasoning effort while background work is running. Wait for it to finish or stop it before sending this turn.",
                        )
                        .pipe(
                          Effect.asVoid,
                          Effect.ignore({
                            log: "Warn",
                            message: "protocol host: fail turn failed; skipped",
                          }),
                        )
                    : steering.waiting({
                        sessionId: entry.process.sessionId,
                        processId: entry.process.id,
                        turnId: turn.id,
                        runsAs: entry.runsAs,
                        sender,
                        openTurn: quiescence.openTurn,
                        work: quiescence.work,
                      }),
                stillWanted,
                { unreported },
              );
              if (waited.outcome === "cannot-tell") {
                yield* failWaiting(UNREPORTED_WORK_REFUSAL);
                return SETTLED;
              }
              // Once more right before anything is prepared.
              if (waited.outcome === "abandoned" || !(yield* stillWanted)) {
                yield* abandon;
                return SETTLED;
              }
              yield* steering.waiting(null);
              /**
               * At the stop, after every preparation (review 2 of mend#572, P2-2): the turn still
               * waits for this sender, and the process has opened nothing since (a wakeup, a
               * monitor's event, a goal's turn).
               */
              const stillQuiescent = Effect.gen(function* () {
                if (hosted.get(entry.process.id) !== entry || entry.steerHolds > 0) return false;
                if (!(yield* stillWanted)) return false;
                const asked = yield* Clock.currentTimeMillis;
                const looked = yield* entry.adapter.quiescence().pipe(Effect.result);
                if (looked._tag === "Failure") {
                  // Counts toward the hand-over's deadline, as a failed look while it waits does.
                  unreported.since ??= asked;
                  return false;
                }
                const work = looked.success.work.filter((item) => item.kind !== "cron");
                return (
                  entry.steerHolds === 0 &&
                  !looked.success.openTurn &&
                  work.length === 0 &&
                  looked.success.settleMs === 0
                );
              });
              const handed = yield* steering
                .handOver(sender, turn.id, {
                  stillQuiescent,
                  endedCrons: waited.endedCrons,
                  ...(replacingSelection && turn.selection !== null
                    ? { selection: turn.selection }
                    : {}),
                })
                .pipe(withSealantRequestPriority("interactive"), Effect.result);
              if (handingOver.get(entry.process.sessionId) === entry.process.id) {
                handingOver.delete(entry.process.sessionId);
              }
              if (handed._tag === "Success") return SETTLED;
              if (isHandOverNotNow(handed.failure) && hosted.get(entry.process.id) === entry) {
                entry.stopping = false;
                handingOver.set(entry.process.sessionId, entry.process.id);
                // A launch can hold the session's gate for a while: look again at the waiting
                // pace, not at the quiescence settle's.
                yield* Effect.sleep(WAIT_POLL);
                return AGAIN;
              }
              if (isHandOverNotNow(handed.failure)) {
                yield* abandon;
                return SETTLED;
              }
              yield* Effect.logWarning("protocol host: the conversation was not handed over").pipe(
                Effect.annotateLogs({
                  processId: entry.process.id,
                  message: handed.failure.message,
                }),
              );
              yield* failWaiting(handed.failure.message);
              return SETTLED;
            });
            yield* attempt.pipe(Effect.repeat({ until: isSettled }));
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("protocol host: a hand-over ended unexpectedly").pipe(
                Effect.annotateLogs({ processId: entry.process.id, cause: String(cause) }),
                // Whatever ended it, the queue goes on here: a hand-over that is gone holds no turn.
                Effect.andThen(
                  Effect.suspend(() => {
                    if (entry.handingOverTo !== sender) return Effect.void;
                    entry.handingOverTo = null;
                    if (handingOver.get(entry.process.sessionId) === entry.process.id)
                      handingOver.delete(entry.process.sessionId);
                    return steering
                      .waiting(null)
                      .pipe(
                        Effect.andThen(
                          Effect.suspend(() =>
                            hosted.get(entry.process.id) === entry && !entry.stopping
                              ? dispatchNext(entry)
                              : Effect.void,
                          ),
                        ),
                      );
                  }),
                ),
                Effect.catchCause(() => Effect.void),
              ),
            ),
          ),
          scope,
        );
      });

    /**
     * Records a turn the harness opened on its own. While another turn holds the process it stays
     * parked, unless that turn is a claim no dispatch of this host holds (one left by a dispatch
     * that is gone): that goes back to the queue, and the harness turn takes the process.
     */
    const openHarness = (entry: HostedProcess, harness: HarnessTurn): Effect.Effect<void> =>
      Effect.gen(function* () {
        const opening = yield* conversationTurns.openHarnessTurn(
          entry.process.sessionId,
          entry.process.id,
          harness.providerTurnId,
          harness.reason,
          harness.payer,
        );
        if (opening._tag === "Recorded") {
          if (entry.parked === harness) entry.parked = null;
          if (opening.turn.status !== "running") entry.activeTurns.delete(harness.providerTurnId);
          // Started after the process was told to stop (a goal, a queued prompt): it ends with
          // the process, under its person (decision 6, "The stop").
          if (entry.stopping && opening.turn.status === "running")
            yield* conversationDispatch.completeTurn(
              harness.providerTurnId,
              entry.process.sessionId,
              "interrupted",
              null,
              INTERRUPTED_BY_HAND_OVER,
            );
          return;
        }
        const claim = yield* conversationDispatch.unsentClaim(entry.process.id);
        if (
          claim !== null &&
          heldByNoDispatch(claim.attempt) &&
          waitingHarness(entry) === harness
        ) {
          released(
            entry,
            harness,
            yield* conversationDispatch.putBackOwn(claimOf(entry, claim.attempt), { harness }),
          );
          return;
        }
        yield* Effect.logWarning(
          "protocol host: the harness opened a turn while another turn holds the process",
        ).pipe(
          Effect.annotateLogs({
            processId: entry.process.id,
            providerTurnId: harness.providerTurnId,
          }),
        );
      });

    const projectEvent = Effect.fnUntraced(function* (
      entry: HostedProcess,
      event: AgentEvent,
      position: ProviderEventPosition,
    ) {
      switch (event._tag) {
        case "session.ready":
          if (event.providerSessionId !== null) {
            yield* sessionProcessObservations.setProviderSessionId(
              entry.process.id,
              event.providerSessionId,
            );
            entry.nativeIdentity = event.providerSessionId;
            if (!entry.candidate) {
              yield* sessions.setProviderSessionId(
                entry.process.sessionId,
                event.providerSessionId,
              );
              yield* entry.hooks.onSessionReady?.(event.providerSessionId) ?? Effect.void;
            }
          }
          return;
        case "turn.started": {
          // Only a dispatch's own send binds a turn: what starts while its answer is out.
          const phase = entry.dispatch;
          if (phase._tag !== "Writing") return;
          const send = phase.send;
          if (send.started !== null) {
            if (send.started !== event.providerTurnId)
              yield* Effect.logWarning(
                "protocol host: a second turn started while a send was out",
              ).pipe(
                Effect.annotateLogs({
                  turnId: phase.turn.id,
                  providerTurnId: event.providerTurnId,
                }),
              );
            return;
          }
          send.started = event.providerTurnId;
          entry.activeTurns.add(event.providerTurnId);
          yield* conversationDispatch.bindOwnSend(
            claimOf(entry, phase.attempt),
            event.providerTurnId,
            send.payer,
          );
          yield* turnTraces.begin(phase.turn, event.providerTurnId);
          yield* entry.live({
            type: "turn.started",
            processId: entry.process.id,
            providerTurnId: event.providerTurnId,
          });
          return;
        }
        case "harness-turn.started": {
          entry.activeTurns.add(event.providerTurnId);
          // Nobody sent it: it runs on whatever login the workspace holds, the person's whose
          // process it is in a person-layout executor. Parked first, so that a dispatch freeing
          // the process meanwhile records it in the same move.
          const harness: HarnessTurn = {
            providerTurnId: event.providerTurnId,
            reason: event.reason,
            payer: entry.holds,
          };
          entry.parked = harness;
          yield* openHarness(entry, harness);
          yield* entry.live({
            type: "turn.started",
            processId: entry.process.id,
            providerTurnId: event.providerTurnId,
          });
          return;
        }
        case "turn.completed": {
          // The caller that detached the process owns settlement after its output closes.
          if (hosted.get(entry.process.id) !== entry) return;
          // The turn reads ended before its checkpoint is taken (`onTurnCompleted`): a message
          // sent in between waits for the checkpoint in `dispatchNext`.
          const sealed = yield* Deferred.make<void>();
          entry.sealing = sealed;
          yield* settleCompletion(entry, event).pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                if (entry.sealing === sealed) entry.sealing = null;
                return Deferred.succeed(sealed, undefined);
              }),
            ),
          );
          yield* entry.live(turnEnded(entry.process.id, event));
          yield* forkSealantBackground(dispatchNext(entry), scope);
          return;
        }
        case "drain.ended":
          yield* forkSealantBackground(dispatchNext(entry), scope);
          return;
        case "steer.taken": {
          // The id comes back from the harness: one that isn't a steer id is no steer of Mend's.
          const steerId = Schema.decodeUnknownOption(AgentTurnSteerId)(event.steerId);
          if (steerId._tag === "Some")
            yield* conversationSteers.markTurnSteerTaken(steerId.value, entry.process.id);
          return;
        }
        case "item.updated": {
          const turn = yield* lookupTurn(entry.process.sessionId, event.item.providerTurnId);
          // A background task outlives the turn that started it and keeps reporting there.
          if (turn === null || (turn.status !== "running" && event.item.kind !== "task")) return;
          const item = yield* conversationItems.upsertItem({
            ...event.item,
            sessionId: entry.process.sessionId,
            processId: entry.process.id,
            turnId: turn.id,
            providerOutputSeq: position.outputSequence,
            providerEventIndex: position.eventIndex,
            afterSkippedOutput: position.afterSkippedOutput,
          });
          yield* entry.live({
            type: item.status === "in-progress" ? "item.upsert" : "item.completed",
            item,
          });
          if (
            entry.adapter.mcpApps !== undefined &&
            item.status === "completed" &&
            !capturing.has(item.id)
          ) {
            capturing.add(item.id);
            yield* captureMcpApp(apps, item, entry.adapter.mcpApps).pipe(
              Effect.ensuring(Effect.sync(() => capturing.delete(item.id))),
              logFailureByName("protocol host: an MCP app was not captured", { itemId: item.id }),
              Effect.forkIn(scope),
            );
          }
          return;
        }
        case "content.delta":
          // Adapters also emit an idempotent whole-item update after every delta. Persisting only
          // that update prevents replay from appending the same fragment twice.
          return;
        case "request.opened": {
          const turn = yield* lookupTurn(entry.process.sessionId, event.request.providerTurnId);
          // A request that races turn completion must not re-open after cancelOpenForTurn ran;
          // the adapter's own close/cancel path answers the held response.
          if (turn === null || turn.status !== "running") return;
          const request = yield* conversationRequests.openRequest({
            ...event.request,
            sessionId: entry.process.sessionId,
            processId: entry.process.id,
            turnId: turn.id,
          });
          yield* entry.hooks.onRequestChanged(entry.process.sessionId);
          yield* entry.live({ type: "approval.requested", request });
          return;
        }
        case "request.resolved":
          yield* conversationRequests.resolveProviderRequest(
            entry.process.id,
            event.providerRequestId,
          );
          yield* entry.hooks.onRequestChanged(entry.process.sessionId);
          yield* entry.live({
            type: "approval.resolved",
            processId: entry.process.id,
            providerRequestId: event.providerRequestId,
            disposition: event.disposition === "cancelled" ? "cancelled" : "answered",
          });
          return;
        case "runtime.warning":
          yield* Effect.logWarning(event.message).pipe(
            Effect.annotateLogs({ processId: entry.process.id, harness: entry.process.harness }),
          );
          return;
        case "runtime.error":
          // A process Mend detached itself (a stop, a hand-over, a relaunch) ends its output
          // because Mend aborted it; whoever detached it settles its turns. A hand-over leaves
          // the queued ones for the conversation's next process (decision 6), which takes them
          // when it attaches, and a sweep here would cancel them first (2026-10-09, e4028ea7).
          if (entry.stopping || hosted.get(entry.process.id) !== entry) return;
          hosted.delete(entry.process.id);
          yield* Effect.logError(event.message).pipe(
            Effect.annotateLogs({ processId: entry.process.id, harness: entry.process.harness }),
          );
          // Close the adapter first: it answers held provider requests and stops the output
          // fiber, so no request.opened can land after the cancel sweep below.
          yield* entry.adapter
            .close()
            .pipe(Effect.ignore({ log: "Debug", message: "protocol host: close failed; skipped" }));
          // Nobody else will end these turns: the process is no longer hosted. An output that
          // ended because storage went away (a Postgres restart takes sealant's reads with it)
          // finds storage away here too, so the sweep lands once it is back, never reads
          // "running" for good.
          yield* retried(
            conversationDispatch.cancelOpenForProcess(entry.process.id),
            "protocol host: an ended process's turns were not cancelled · retrying",
            { processId: entry.process.id },
          );
          yield* entry.hooks.onRequestChanged(entry.process.sessionId);
          yield* entry.pipe.close;
          yield* entry.release;
      }
    });

    /** Every turn queued for the session on another process moves onto `to`. */
    const takeQueuedTurns = (sessionId: SessionId, to: SessionProcessId) =>
      Effect.gen(function* () {
        const queuedOn = new Set(
          (yield* conversationTurns.openTurns(sessionId))
            .filter((turn) => turn.status === "queued" && turn.processId !== to)
            .map((turn) => turn.processId),
        );
        for (const from of queuedOn) yield* conversationDispatch.requeueQueuedTurns(from, to);
      });

    const attachInternal = Effect.fnUntraced(function* (
      input: AttachProtocolProcessInput,
      rehydrateInput: AgentRehydrateOptions | null,
    ) {
      const abort = new AbortController();
      const activeTurns = new Set(
        (yield* conversationTurns.openTurns(input.process.sessionId))
          .filter((turn) => turn.processId === input.process.id && turn.status === "running")
          .flatMap((turn) => (turn.providerTurnId === null ? [] : [turn.providerTurnId])),
      );
      const initializationPriority =
        activeTurns.size > 0 ? "interactive" : yield* currentSealantRequestPriority;
      let activeEntry: HostedProcess | null = null;
      const progressPriority = (): SealantRequestPriority =>
        abort.signal.aborted
          ? "normal"
          : activeEntry === null
            ? initializationPriority
            : requestPriority(input.process.id);
      // The process's own scope: the attachment to its pipe lives exactly as long as it is hosted,
      // and ends when it is detached, stopped or ends (`release`).
      const processScope = yield* Scope.fork(scope, "sequential");
      const release = Scope.close(processScope, Exit.void);
      // Always replay from 0: delta text accumulates in the adapter's in-memory items, so a
      // partial replay would rebuild an item from its tail alone. Replaying everything is
      // idempotent — upsertItem skips positions at or below what a row already carries — and
      // rebuilds the accumulation state exactly. One socket carries stdin and stdout both ways;
      // a cut reopens it from the next sequence, so each output record arrives once, in order,
      // and an attachment that fails (a reader behind a long replay, sealant away for longer
      // than the SDK reconnects) is opened again from the next record (`resumable-attachment`).
      // Each is opened under a span of its own, a trace linked to the launch, so it never keeps
      // the launch's trace open: sealant serves the attachment under the span current when it
      // opens (SLNT-1393).
      const origin = yield* currentOrigin;
      const attached = yield* openResumableAttachment({
        scope: processScope,
        open: (fromSequence) =>
          input.pipe.attach(fromSequence).pipe(
            inOwnTrace("mend.session.open_output", {
              origin,
              attributes: { "mend.session_id": input.process.sessionId },
            }),
            traced,
          ),
        status: input.pipe.status,
        stopped: () => abort.signal.aborted || activeEntry?.stopping === true,
        about: { processId: input.process.id, sessionId: input.process.sessionId },
      }).pipe(
        Effect.onError(() => release),
        Effect.mapError((cause) => protocolFailed("attach", cause)),
      );
      let currentOutputSequence = 0n;
      // The last record the adapter handled to a line boundary: its state is whole there.
      let acknowledgedSequence: bigint | null = null;
      let currentEventIndex = 0;
      // When the adapter last finished handling a record and asked for the next one; null while
      // it handles one. A rehydrate's replay is over once the adapter has waited long enough.
      let waitingSince: number | null = yield* Clock.currentTimeMillis;
      const handled = Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.sync(() => {
          waitingSince = now;
        }),
      );
      // A rehydrate's replay is still running: none of what it brings back is news.
      let replaying = rehydrateInput !== null;
      // The sequence the next record should carry. A record past it means the journal no longer
      // held the records between (a cold prefix it dropped): the adapter rebuilds an item that
      // began before the gap from its tail alone, which must not replace the fuller text stored.
      let expectedSequence = 0n;
      let skippedOutput = false;
      // Whether the first record came after a gap: the replay lost the output's start.
      const startLost = yield* Deferred.make<boolean>();
      const output = attached.output.pipe(
        // One record per stream element, so the position mutation stays aligned with the
        // element being handled.
        Stream.rechunk(1),
        Stream.mapEffect((chunk) =>
          Effect.gen(function* () {
            const gap = chunk.skippedFrom !== undefined || chunk.sequence > expectedSequence;
            yield* Deferred.succeed(startLost, gap);
            if (gap && !skippedOutput) {
              skippedOutput = true;
              yield* Effect.logWarning(
                "protocol host: the agent's output skipped records; items begun before the gap keep their stored text",
              ).pipe(
                Effect.annotateLogs({
                  processId: input.process.id,
                  expectedSequence: String(expectedSequence),
                  firstSequence: String(chunk.sequence),
                }),
              );
            }
            waitingSince = null;
            currentOutputSequence = chunk.sequence;
            if (chunk.sequence >= expectedSequence) expectedSequence = chunk.sequence + 1n;
            currentEventIndex = 0;
            // The adapter is told where records went missing, so it never joins the half line
            // before the gap to the half line after it.
            return gap ? [AgentOutputGap, chunk.data] : [chunk.data];
          }),
        ),
        // The empty tail after each record runs when the adapter asks for the next one, so only
        // once it has handled this one: a record still being handled never reads as quiet.
        Stream.flatMap((parts) =>
          Stream.fromIterable(parts).pipe(Stream.concat(Stream.fromEffectDrain(handled))),
        ),
        // A detached process stops reading at once, whatever the socket is doing.
        Stream.interruptWhen(aborted(abort.signal)),
      );
      const transportError = (operation: string, cause: { readonly message: string }) =>
        new AgentProtocolError({
          adapter: adapterNameOf(input.process.harness),
          operation,
          message: cause.message,
          cause,
        });
      // Stop must prevent a write still waiting for the socket to reopen.
      const stopped = () =>
        abort.signal.aborted || activeEntry?.stopping === true
          ? Effect.fail(
              new AgentProtocolError({
                adapter: adapterNameOf(input.process.harness),
                operation: "transport.send",
                message: "The agent process stopped before input could be written.",
                cause: null,
              }),
            )
          : Effect.void;
      const transport = {
        send: (bytes: Uint8Array) =>
          Effect.suspend(stopped).pipe(
            Effect.andThen(attached.write(bytes)),
            Effect.mapError((cause) =>
              cause instanceof AgentProtocolError ? cause : transportError("transport.send", cause),
            ),
          ),
        output: output.pipe(Stream.mapError((cause) => transportError("transport.output", cause))),
        // Items are written on their own schedule (`queueItem`), during a rehydrate's replay too:
        // what is waiting is written before each lifecycle event and once the replay is over,
        // before the turn gate opens. A write of every record's items as it was handled took one
        // locked transaction per record, tens of seconds for a long session's restart.
        acknowledgeOutput: () =>
          Effect.sync(() => {
            acknowledgedSequence = currentOutputSequence;
          }),
        close: () => Effect.sync(() => abort.abort()).pipe(Effect.andThen(release)),
      };
      let flushed = false;
      const pendingEvents: Array<{
        readonly event: AgentEvent;
        readonly position: ProviderEventPosition;
      }> = [];
      // What this process streams reaches whoever watches the conversation, for as long as it
      // runs: the feed is held open until the process is aborted (a stop, a detach, its end).
      const conversation = yield* sessionScopes.holdConversation(
        input.process.sessionId,
        `conversation/${input.process.id}`,
        aborted(abort.signal),
      );
      // A rehydrate replays the process's whole output to rebuild its state: none of it is news.
      const live = (event: ConversationLiveEvent): Effect.Effect<void> =>
        replaying ? Effect.void : conversation.publish(event);
      // Each item's text length as its adapter last reported it: where its next delta goes.
      const textLengths = new Map<string, number>();
      // Items whose latest snapshot only added a delta's text: their write may wait.
      const grown = new Set<string>();
      // Streaming items this process has queued a snapshot of: the first snapshot writes at once.
      const queued = new Set<string>();

      // Whole-item snapshots supersede earlier pending snapshots of the same item. Keep decoding
      // while one store write is out, so a long reply cannot queue hundreds of obsolete writes
      // ahead of a steer. A snapshot that only grew a streaming item's text waits
      // `STREAMED_ITEM_WRITE_DELAY` for the snapshots after it (`urgent: false`); any other starts
      // a write now, which takes every snapshot waiting with it, in the order they came.
      const itemPermit = yield* Semaphore.make(1);
      interface PendingItem {
        readonly event: Extract<AgentEvent, { readonly _tag: "item.updated" }>;
        readonly position: ProviderEventPosition;
        readonly urgent: boolean;
      }
      const pendingItems = new Map<string, PendingItem>();
      const urgentPending = () => {
        for (const pending of pendingItems.values()) if (pending.urgent) return true;
        return false;
      };
      let writingItems = false;
      let delayedWrite = false;
      /**
       * One item's write, again a second apart until it lands or its process is gone: a write
       * that fails while storage is away (a restart, a failover, a statement timeout) lands once
       * it is back, and the items after it follow. A failed write used to be kept and replayed to
       * every later one, so one blip left the turn reading "running" with nothing new until Stop.
       */
      const saveItem = (entry: HostedProcess, pending: PendingItem): Effect.Effect<void> => {
        const about = {
          processId: entry.process.id,
          providerItemId: pending.event.item.providerItemId,
        };
        const stillHosted = () => hosted.get(entry.process.id) === entry && !entry.stopping;
        return projectEvent(entry, pending.event, pending.position).pipe(
          Effect.sandbox,
          Effect.tapError((cause) =>
            failedForStorage(cause)
              ? Effect.logError("protocol host: a streamed item was not saved · retrying").pipe(
                  Effect.annotateLogs({ ...about, cause: Cause.pretty(cause) }),
                )
              : Effect.void,
          ),
          Effect.retry({
            schedule: Schedule.spaced("1 second"),
            while: (cause) => failedForStorage(cause) && stillHosted(),
          }),
          Effect.catch((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : failedForStorage(cause)
                ? // Stopped or handed over meanwhile: whoever detached the process settles its turns.
                  Effect.logWarning(
                    "protocol host: a streamed item was not saved before its process ended",
                  ).pipe(Effect.annotateLogs(about))
                : // A failure storage did not cause fails this snapshot every time. It is dropped,
                  // so the items behind it still land, and a later snapshot of the item may.
                  Effect.logError(
                    "protocol host: a streamed item was dropped: saving it failed, not for storage",
                  ).pipe(Effect.annotateLogs({ ...about, cause: Cause.pretty(cause) })),
          ),
        );
      };
      /**
       * Writes waiting snapshots in order: all of them, or (`all: false`, a writer an urgent
       * snapshot started) until only snapshots that may wait are left, which the delayed write
       * takes.
       */
      const drainItems = (all: boolean): Effect.Effect<void> =>
        Effect.gen(function* () {
          const next = pendingItems.values().next().value;
          if (next === undefined || activeEntry === null || (!all && !urgentPending())) {
            // Clear this before releasing the permit. An enqueue after this check starts
            // another writer rather than leaving its snapshot without a wake.
            writingItems = false;
            if (next !== undefined && activeEntry !== null) yield* delayWrite;
            return SETTLED;
          }
          pendingItems.delete(next.event.item.providerItemId);
          yield* saveItem(activeEntry, next);
          return AGAIN;
        }).pipe(Effect.repeat({ until: isSettled }), Effect.asVoid);
      const flushItems = itemPermit.withPermits(1)(drainItems(true));
      /** One write of everything waiting, `STREAMED_ITEM_WRITE_DELAY` from now, unless one is due. */
      const delayWrite: Effect.Effect<void> = Effect.suspend(() => {
        if (delayedWrite) return Effect.void;
        delayedWrite = true;
        return Effect.sleep(STREAMED_ITEM_WRITE_DELAY).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              delayedWrite = false;
            }),
          ),
          Effect.andThen(flushItems),
          forkSealantBackground(scope),
          Effect.asVoid,
        );
      });
      const queueItem = (
        event: Extract<AgentEvent, { readonly _tag: "item.updated" }>,
        position: ProviderEventPosition,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          const id = event.item.providerItemId;
          const streaming = event.item.status === "in-progress";
          const urgent = !streaming || !queued.has(id) || !grown.has(id);
          grown.delete(id);
          // Forgotten once it ends: a later snapshot of it (a task reporting on) writes at once.
          if (streaming) queued.add(id);
          else queued.delete(id);
          pendingItems.set(id, { event, position, urgent });
          if (!urgent) return yield* delayWrite;
          if (writingItems) return;
          writingItems = true;
          yield* itemPermit
            .withPermits(1)(drainItems(false))
            .pipe(
              // A writer cut short leaves its snapshots queued: the next item starts another.
              Effect.onError(() =>
                Effect.sync(() => {
                  writingItems = false;
                }),
              ),
              forkSealantBackground(scope),
            );
        });
      /**
       * Where the adapter's next delta of this item goes, from the text it reported, and so what
       * a watcher applies it to (`applyItemDelta`).
       */
      const trackText = (event: AgentEvent): void => {
        if (event._tag === "item.updated") {
          const id = event.item.providerItemId;
          if (event.item.status === "in-progress")
            textLengths.set(id, event.item.text?.length ?? 0);
          else textLengths.delete(id);
        }
      };
      const delta = (
        event: Extract<AgentEvent, { readonly _tag: "content.delta" }>,
      ): Effect.Effect<void> => {
        const offset = textLengths.get(event.providerItemId) ?? 0;
        textLengths.set(event.providerItemId, offset + event.delta.length);
        grown.add(event.providerItemId);
        // Past the limit the adapter keeps the item's start and its latest end, not every
        // character: a delta would land on text a watcher does not hold. The item's next write
        // brings the text as kept.
        if (offset + event.delta.length > ITEM_TEXT_LIMIT) return Effect.void;
        return live({
          type: "item.delta",
          processId: input.process.id,
          providerTurnId: event.providerTurnId,
          providerItemId: event.providerItemId,
          offset,
          delta: event.delta,
        });
      };
      /**
       * One event's projection, saved again with backoff (`PROJECTION_RETRY`) while it fails only
       * because storage is away and the process is still hosted. A blip as a turn ended used to
       * kill the output reader, and with it the process and its turn. Once the retries run out it
       * fails as before: the reader ends and only this process ends, its turns settled by the
       * runtime.error path, logged with the event that could not be saved.
       */
      const projectDurably = (
        entry: HostedProcess,
        event: AgentEvent,
        position: ProviderEventPosition,
      ): Effect.Effect<void> => {
        const providerTurnId = providerTurnOf(event);
        const about = {
          processId: entry.process.id,
          event: event._tag,
          ...(providerTurnId === null ? {} : { providerTurnId }),
        };
        const stillHosted = () => hosted.get(entry.process.id) === entry;
        return projectEvent(entry, event, position).pipe(
          Effect.sandbox,
          Effect.tapError((cause) =>
            failedForStorage(cause) && stillHosted()
              ? Effect.logWarning("protocol host: an agent event was not saved · retrying").pipe(
                  Effect.annotateLogs({ ...about, failure: failureName(cause) }),
                )
              : Effect.void,
          ),
          Effect.retry({
            schedule: PROJECTION_RETRY,
            while: (cause) => failedForStorage(cause) && stillHosted(),
          }),
          Effect.catch((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            // Stopped or handed over meanwhile: whoever detached the process settles its turns.
            if (failedForStorage(cause) && !stillHosted())
              return Effect.logWarning(
                "protocol host: an agent event was not saved before its process ended",
              ).pipe(Effect.annotateLogs(about));
            return Effect.logError(
              failedForStorage(cause)
                ? "protocol host: an agent event was not saved after its retries; its process ends"
                : "protocol host: an agent event could not be saved, not for storage; its process ends",
            ).pipe(
              Effect.annotateLogs({ ...about, cause: Cause.pretty(cause) }),
              Effect.andThen(Effect.failCause(cause)),
            );
          }),
          Effect.orDie,
        );
      };
      // Each event is projected untraced: an agent reports many per turn, and a span each would
      // be one per token. The turn's own stages are spans of its trace (turn-trace.ts).
      const onEvent = (event: AgentEvent): Effect.Effect<void> =>
        projectUntraced(event).pipe(untraced);
      const projectUntraced = (reported: AgentEvent): Effect.Effect<void> => {
        // Whatever an adapter reports, no item is stored or sent whole past the limit.
        const event = withItemTextCapped(reported);
        const position = {
          outputSequence: currentOutputSequence,
          eventIndex: currentEventIndex,
          afterSkippedOutput: skippedOutput,
        } satisfies ProviderEventPosition;
        currentEventIndex += 1;
        // Deltas are never stored: the whole-item update beside each one is. They go to whoever
        // watches at once, attached yet or not.
        if (event._tag === "content.delta") return delta(event);
        trackText(event);
        // Buffer until the flush below drains the queue: an event landing between
        // `activeEntry = entry` and the drain must not jump ahead of buffered ones.
        if (activeEntry === null || !flushed) {
          return Effect.sync(() => pendingEvents.push({ event, position })).pipe(Effect.asVoid);
        }
        if (event._tag === "item.updated")
          return turnTraces
            .output(event.item.providerTurnId)
            .pipe(Effect.andThen(queueItem(event, position)));
        const entry = activeEntry;
        // Requests, completions and other lifecycle events cannot overtake their items.
        return itemPermit.withPermits(1)(
          drainItems(true).pipe(Effect.andThen(projectDurably(entry, event, position))),
        );
      };
      // Only Claude replays its controls; Codex acknowledges a steer on the wire.
      const controlJournal =
        input.process.harness === "claude"
          ? {
              recorded: yield* conversationProtocolState.protocolControls(input.process.id),
              record: (control: AgentControlCheckpoint) =>
                conversationProtocolState.recordProtocolControl(input.process.id, control).pipe(
                  Effect.mapError(
                    (cause) =>
                      new AgentProtocolError({
                        adapter: "claude",
                        operation: "controlJournal.record",
                        message: cause.message,
                        cause,
                      }),
                  ),
                ),
            }
          : undefined;
      const endpoint = input.login?.kind === "api-key" ? input.login.baseUrl : undefined;
      const protocol = adapterFor(input.process.harness);
      const adapter = yield* protocol
        .start(transport, {
          cwd: input.cwd,
          endpoint,
          providerSessionId: input.process.providerSessionId ?? undefined,
          providerSessionPath: input.resumePath ?? undefined,
          nativeBootstrap: input.nativeBootstrap,
          sharedControl: (input.runsAs ?? null) !== null,
          model: input.model,
          effort: input.effort,
          permissionMode: input.permissionMode,
          claudePlanFile: input.claudePlanFile,
          onEvent,
          ...(controlJournal === undefined ? {} : { controlJournal }),
          rehydrate:
            rehydrateInput === null
              ? undefined
              : {
                  replayProviderTurnIds: rehydrateInput.replayProviderTurnIds,
                  resolvedProviderRequestIds: rehydrateInput.resolvedProviderRequestIds,
                  turnSelections: rehydrateInput.turnSelections,
                  completedProviderTurnIds: rehydrateInput.completedProviderTurnIds,
                },
        })
        .pipe(
          Effect.provideService(Scope.Scope, scope),
          withSealantRequestPriority(progressPriority),
          Effect.onError(() => Effect.sync(() => abort.abort()).pipe(Effect.andThen(release))),
          Effect.mapError((cause) => protocolFailed("start", cause)),
        );
      if (
        rehydrateInput !== null &&
        protocol.turnsByOrder &&
        replayNeedsItsStart(rehydrateInput, controlJournal?.recorded ?? [])
      ) {
        // Every record before the first is replayed back to back, so it comes at once.
        const lost = yield* Deferred.await(startLost).pipe(Effect.timeoutOption(REPLAY_READY_WAIT));
        if (Option.getOrElse(lost, () => false)) {
          yield* Effect.logWarning(
            "protocol host: a rehydrate's replay lost its start, which held a completed turn's end; relaunching",
          ).pipe(Effect.annotateLogs({ processId: input.process.id }));
          yield* adapter.close();
          return yield* protocolFailed(
            "rehydrate",
            new AgentProtocolError({
              adapter: adapterNameOf(input.process.harness),
              operation: "rehydrate",
              message:
                "The agent's recorded output no longer holds its start, so its turns cannot be lined up again.",
              cause: null,
            }),
          );
        }
      }
      const gate = yield* Deferred.make<void>();
      const steerGate = rehydrateInput === null ? null : yield* Deferred.make<void>();
      const entry: HostedProcess = {
        candidate: input.historyCandidate ?? null,
        nativeIdentity: null,
        process: input.process,
        adapter,
        pipe: input.pipe,
        release,
        hooks: input.hooks,
        dispatchPermit: Semaphore.makeUnsafe(1),
        steerPermit: Semaphore.makeUnsafe(1),
        abort,
        flushItems,
        live,
        gate,
        steerGate,
        holds: launchLogin(input.runsAs ?? input.launchedWithLoginOf),
        runsAs: input.runsAs ?? null,
        endpoint: endpoint !== undefined,
        handingOverTo: null,
        stopping: false,
        steerHolds: 0,
        dispatch: { _tag: "Idle" },
        parked: null,
        activeTurns,
        sealing: null,
        stopOnceBound: null,
      };
      activeEntry = entry;
      hosted.set(input.process.id, entry);
      // What was sent while the conversation started waits for its first process (SLNT-1237):
      // this one takes it, the opening turn first, before anything here dispatches. Hosted first,
      // so a message admitted as waiting from here on finds this entry and is taken by its own
      // send (`sendTurnMessage`).
      if (rehydrateInput === null && !entry.candidate)
        yield* conversationAdmissions.takeWaitingTurns(input.process.sessionId, input.process.id);
      // The queue is the conversation's (decision 6): a person's process takes the turns queued
      // for the session on the process it replaces, or while none ran. Hosted first, so a turn
      // submitted from here on queues on it; one that read the old process just before queues
      // there and is moved by its own submit (review of mend#572, P3-1).
      if (
        rehydrateInput === null &&
        !entry.candidate &&
        (entry.runsAs !== null || handingOver.has(input.process.sessionId))
      ) {
        if (handingOver.has(input.process.sessionId)) handingOver.delete(input.process.sessionId);
        yield* takeQueuedTurns(input.process.sessionId, input.process.id);
      }
      while (pendingEvents.length > 0) {
        const buffered = pendingEvents.splice(0);
        yield* Effect.forEach(
          buffered,
          ({ event, position }) => projectDurably(entry, event, position),
          { discard: true },
        );
      }
      // Synchronous with the emptiness check above: nothing can enqueue between it and this.
      flushed = true;
      if (entry.candidate) return;
      if (rehydrateInput === null) yield* entry.hooks.beforeDispatch?.() ?? Effect.void;
      if (rehydrateInput === null || gate === null || steerGate === null) {
        if (gate !== null) yield* Deferred.succeed(gate, undefined);
        yield* dispatchJoined(entry);
        return;
      }
      // Rehydrate returns immediately; a watcher opens the turn gate once the replay is over (or
      // the entry is gone), then runs the dispatch every blocked caller queued behind. The replay
      // is over once the adapter has handled every record before the journal's end, when the
      // platform says where that is (`replayTarget`), or else once it has waited `REPLAY_QUIET`
      // for a record that did not come: the platform sends the recorded output back to back, so a
      // pause means it is done. `waitingSince` and `expectedSequence` move in the output's fiber.
      const stillHosted = () => hosted.get(input.process.id) === entry;
      yield* forkSealantBackground(
        Effect.gen(function* () {
          // `replayTarget` settles with the first frame: the boundary, or none once output came
          // first (an older sealant). Only a sealant older than 0.40.0-next.987 attached to an
          // idle session sends no frame at all, and then the replay ends once the output is
          // quiet, after `REPLAY_READY_WAIT`. A current sealant whose `ready` is slow (a cold
          // journal) still sets the exact boundary: the quiet rule alone released the turns
          // before the replay had begun (SLNT-1478).
          const end = Option.flatten(
            yield* attached.replayTarget.pipe(Effect.timeoutOption(REPLAY_READY_WAIT)),
          );
          const replayOver = (now: number) =>
            waitingSince !== null &&
            (Option.isSome(end)
              ? expectedSequence >= end.value
              : now - waitingSince >= Duration.toMillis(REPLAY_QUIET));
          for (;;) {
            if (!stillHosted()) break;
            if (replayOver(yield* Clock.currentTimeMillis)) break;
            yield* Effect.sleep(REPLAY_POLL);
          }
          // What the replay queued lands before anything new reaches the agent.
          if (stillHosted()) yield* flushItems;
          replaying = false;
          yield* Deferred.succeed(gate, undefined);
          if (stillHosted()) yield* dispatchNext(entry);
        }),
        scope,
      );
      // A steer also waits for the adapter to stand at a line boundary: a record it holds half
      // of may end the turn the steer is for. One that never completes holds steers until each
      // gives up and is queued (`STEER_REPLAY_WAIT`); turns still dispatch.
      const atLineBoundary = () =>
        expectedSequence === 0n || acknowledgedSequence === currentOutputSequence;
      yield* forkSealantBackground(
        Effect.gen(function* () {
          yield* Deferred.await(gate);
          while (stillHosted() && !atLineBoundary()) yield* Effect.sleep(REPLAY_POLL);
          yield* Deferred.succeed(steerGate, undefined);
        }),
        scope,
      );
    });

    const attach = Effect.fn("ProtocolHost.attach")(function* (input: AttachProtocolProcessInput) {
      yield* attachInternal(input, null);
    });

    const rehydrate = Effect.fn("ProtocolHost.rehydrate")(function* (
      input: RehydrateProtocolProcessInput,
    ) {
      if (hosted.has(input.process.id)) return;
      const about = { processId: input.process.id };
      // Each read and write before the attach waits out a storage blip, as the steers' recovery
      // below does: a boot recovery that died on one left a live agent with nothing hosting it,
      // past the relaunch that only a typed failure reaches.
      const turns = yield* retried(
        Effect.suspend(() => conversationTurns.listTurns(input.process.sessionId)),
        "protocol host: a rehydrate could not read the conversation · retrying",
        about,
      );
      const processTurns = turns.filter((turn) => turn.processId === input.process.id);
      // A turn dispatched but never acknowledged (the restart landed between the
      // adapter send and setProviderTurnId) cannot be correlated with the
      // replay — fail it honestly rather than guess.
      for (const orphan of processTurns) {
        if (orphan.status !== "running" || orphan.providerTurnId !== null) continue;
        const failed = yield* retried(
          Effect.suspend(() => conversationDispatch.failUnconfirmedTurn(orphan.id)),
          "protocol host: a rehydrate could not fail an unconfirmed turn · retrying",
          { ...about, turnId: orphan.id },
        );
        if (failed !== null) yield* input.hooks.onTurnCompleted(failed);
      }
      // In the order they started, not their ordinals: a turn the harness opened on its own
      // takes the next ordinal while a turn queued before it waits behind it.
      const replayProviderTurnIds = processTurns
        .toSorted(
          (a, b) =>
            (a.startedAt?.getTime() ?? 0) - (b.startedAt?.getTime() ?? 0) || a.ordinal - b.ordinal,
        )
        .flatMap((turn) => (turn.providerTurnId === null ? [] : [turn.providerTurnId]));
      const requests = yield* retried(
        Effect.suspend(() => conversationRequests.listRequests(input.process.sessionId, false)),
        "protocol host: a rehydrate could not read the requests · retrying",
        about,
      );
      const resolvedProviderRequestIds = new Set(
        requests
          .filter(
            (request) => request.processId === input.process.id && request.status !== "pending",
          )
          .map((request) => request.providerRequestId),
      );
      // A response caught mid-delivery reads `sending` forever; make it answerable again.
      yield* retried(
        Effect.suspend(() => conversationRequests.resetSendingResponses(input.process.id)),
        "protocol host: a rehydrate's responses caught mid-send were not reset · retrying",
        about,
      );
      yield* retried(
        Effect.suspend(() => conversationSteers.recoverSendingSteers(input.process.id)),
        "protocol host: a rehydrate's steers caught mid-send were not recovered · retrying",
        about,
      );
      yield* attachInternal(input, {
        replayProviderTurnIds,
        resolvedProviderRequestIds,
        turnSelections: new Map(
          processTurns.flatMap((turn) =>
            turn.providerTurnId === null ? [] : [[turn.providerTurnId, turn.selection]],
          ),
        ),
        completedProviderTurnIds: new Set(
          processTurns.flatMap((turn) =>
            turn.providerTurnId !== null && turn.status !== "running" && turn.status !== "queued"
              ? [turn.providerTurnId]
              : [],
          ),
        ),
      });
    });

    const placeTurn = Effect.fnUntraced(function* (sessionId: SessionId) {
      const rows = yield* processes.listForSession(sessionId);
      const process = rows.findLast(
        (candidate) =>
          candidate.kind === "agent-protocol" &&
          candidate.exitedAt === null &&
          hosted.has(candidate.id),
      );
      if (process !== undefined) return { _tag: "Hosted", processId: process.id } as const;
      const between = handingOver.get(sessionId);
      return between === undefined ? null : ({ _tag: "Between", processId: between } as const);
    });

    const submitTurn = Effect.fn("ProtocolHost.submitTurn")(function* (
      sessionId: SessionId,
      input: string,
      author: string | null,
      launchCorrelationId: string | null = null,
      selection?: TurnSelection,
    ) {
      const place = yield* placeTurn(sessionId);
      if (place === null) return yield* new ProtocolHostNotLiveError({ processId: sessionId });
      // A stop that began after the host was read above is not raced: the idle stop's claim and
      // this admission take the same lock, and a claimed session refuses the turn. The next
      // message resumes the session instead.
      const turn = yield* conversationAdmissions
        .submitTurn(sessionId, place.processId, input, author, launchCorrelationId, selection)
        .pipe(
          Effect.catchTag("SessionStoppingError", () =>
            Effect.fail(new ProtocolHostNotLiveError({ processId: place.processId })),
          ),
        );
      yield* Effect.annotateCurrentSpan({ "mend.turn_id": turn.id, "mend.session_id": sessionId });
      const dispatched = yield* dispatchAdmitted(sessionId, place, dispatchJoined).pipe(
        Effect.exit,
      );
      // From here the answer is read until storage answers: a failure answered for a stored turn
      // tells its sender to send the words again.
      const withdraw = retried(
        Effect.suspend(() => conversationAdmissions.withdrawMessageTurn(turn.id, place.processId)),
        "protocol host: a turn was not withdrawn",
        { turnId: turn.id },
      );
      if (Exit.isFailure(dispatched)) {
        if (Cause.hasInterruptsOnly(dispatched.cause))
          return yield* Effect.failCause(dispatched.cause);
        // A turn still queued here is withdrawn, so the failure the caller sees is the whole
        // outcome. One a successor or another dispatch took is answered as it stands, never as a
        // failure the caller would send again.
        if (yield* withdraw) return yield* Effect.failCause(dispatched.cause);
        const now = yield* retried(
          Effect.suspend(() => conversationTurns.byTurnId(turn.id)),
          "protocol host: a turn's outcome was not read",
          { turnId: turn.id },
        );
        if (now === null) return yield* Effect.failCause(dispatched.cause);
        return now;
      }
      if (!dispatched.value && (yield* withdraw))
        return yield* new ProtocolHostNotLiveError({ processId: place.processId });
      return turn;
    });

    /**
     * Dispatches a turn admitted at `place` on the process that holds the conversation now: its
     * own, or the one that replaced it, which takes it first. False when no process will take it.
     */
    const dispatchAdmitted = (
      sessionId: SessionId,
      place: { readonly processId: SessionProcessId },
      dispatch: (entry: HostedProcess) => Effect.Effect<void>,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const entry =
          hosted.get(place.processId) ??
          [...hosted.values()].findLast((candidate) => candidate.process.sessionId === sessionId);
        if (entry === undefined) return handingOver.has(sessionId);
        if (entry.process.id !== place.processId)
          yield* takeQueuedTurns(sessionId, entry.process.id);
        yield* dispatch(entry);
        return true;
      });

    const carrySteer = Effect.fnUntraced(function* (
      steer: AgentTurnSteer,
      reason: TurnSteerQueueReason,
    ) {
      const place = yield* placeTurn(steer.sessionId);
      const receipt = yield* conversationSteers.queueTurnSteer(
        steer.id,
        place?.processId ?? null,
        reason,
      );
      if (receipt.delivery._tag !== "Queued" || place === null) return receipt;
      const live = yield* dispatchAdmitted(steer.sessionId, place, (entry) =>
        forkSealantBackground(dispatchNext(entry), scope).pipe(Effect.asVoid),
      );
      return live
        ? receipt
        : yield* conversationSteers.withdrawTurnSteer(steer.id, place.processId);
    });

    const { steerTurn, steerMessage } = makeTurnSteering({
      admissions: conversationAdmissions,
      steers: conversationSteers,
      turns: conversationTurns,
      hosted: (processId) => hosted.get(processId),
      requireLive: (turn, needs) =>
        placeTurn(turn.sessionId).pipe(
          Effect.flatMap((place) =>
            place === null || (needs === "hosted" && place._tag !== "Hosted")
              ? Effect.fail(new ProtocolHostNotLiveError({ processId: turn.processId }))
              : Effect.void,
          ),
        ),
      carryToNextTurn: carrySteer,
      released: (entry) =>
        hosted.get(entry.process.id) === entry
          ? forkSealantBackground(dispatchNext(entry), scope).pipe(Effect.asVoid)
          : Effect.void,
      scope,
    });

    /**
     * A message to a conversation that is starting, with no process of it hosted yet: it waits on
     * the server for the process that comes up (SLNT-1237). That process takes the waiting turns
     * as it is hosted (`attachInternal`); one hosted between the read above and this admission
     * has taken them already, so this send gives its turn over and dispatches it.
     */
    const waitForStart = Effect.fnUntraced(function* (
      input: SendMessageInput,
      reason: MessageTurnReason,
    ) {
      const admitted = yield* conversationAdmissions.admitTurnMessage(input, null, reason);
      if (admitted._tag === "Replay") return admitted.result;
      const { messageId } = admitted.result;
      const entry = [...hosted.values()].findLast(
        (candidate) => candidate.process.sessionId === input.sessionId && !candidate.candidate,
      );
      if (entry !== undefined) {
        yield* conversationAdmissions.takeWaitingTurns(input.sessionId, entry.process.id);
        yield* dispatchJoined(entry);
      }
      return yield* retried(
        Effect.suspend(() => conversationAdmissions.messageById(messageId)),
        "protocol host: a message's receipt was not read",
        { turnId: admitted.result.turn.id },
      );
    });

    const sendTurnMessage = Effect.fnUntraced(function* (
      input: SendMessageInput,
      reason: MessageTurnReason,
      starting = false,
    ) {
      const place = yield* placeTurn(input.sessionId);
      if (place === null && starting) return yield* waitForStart(input, reason);
      if (place === null)
        return yield* new ProtocolHostNotLiveError({ processId: input.sessionId });
      const admitted = yield* conversationAdmissions.admitTurnMessage(
        input,
        place.processId,
        reason,
      );
      if (admitted._tag === "Replay") return admitted.result;
      const { turn, messageId } = admitted.result;
      const dispatched = yield* dispatchAdmitted(input.sessionId, place, dispatchJoined).pipe(
        Effect.exit,
      );
      // From here the receipt is read until storage answers: a failure answered for a stored
      // message tells its sender to send the words again.
      const withdraw = retried(
        Effect.suspend(() => conversationAdmissions.withdrawMessageTurn(turn.id, place.processId)),
        "protocol host: a message's turn was not withdrawn",
        { turnId: turn.id },
      );
      const receipt = retried(
        Effect.suspend(() => conversationAdmissions.messageById(messageId)),
        "protocol host: a message's receipt was not read",
        { turnId: turn.id },
      );
      if (Exit.isSuccess(dispatched)) {
        if (!dispatched.value) yield* withdraw;
        return yield* receipt;
      }
      if (Cause.hasInterruptsOnly(dispatched.cause))
        return yield* Effect.failCause(dispatched.cause);
      yield* Effect.logError("protocol host: a message's turn was not dispatched").pipe(
        Effect.annotateLogs({ turnId: turn.id, failure: failureName(dispatched.cause) }),
      );
      // Withdrawn, the receipt says not sent. Otherwise another dispatch took the turn, and the
      // receipt says what became of it: never a failure the sender would send again.
      yield* withdraw;
      return yield* receipt;
    });

    const sendMessage = Effect.fn("ProtocolHost.sendMessage")(function* (
      input: SendMessageInput,
      choice: MessageChoice,
      starting = false,
    ) {
      const steered =
        choice._tag === "Steer"
          ? steerMessage(input, choice.turnId).pipe(
              Effect.catchTags({
                AgentTurnNotFoundError: () =>
                  sendTurnMessage(input, "no-own-running-turn", starting),
                TurnSteerForbiddenError: () =>
                  sendTurnMessage(input, "no-own-running-turn", starting),
              }),
            )
          : sendTurnMessage(input, choice.reason, starting);
      return yield* steered.pipe(
        Effect.catchTag("SessionStoppingError", () =>
          Effect.fail(new ProtocolHostNotLiveError({ processId: input.sessionId })),
        ),
      );
    });

    const interruptTurn = Effect.fn("ProtocolHost.interruptTurn")(function* (turnId: AgentTurnId) {
      // A queued turn never reached the harness: cancel the row and leave the running turn
      // alone. The adapters can only interrupt their current turn, so reaching them for a
      // queued or already-ended turn would stop the wrong work. The cancel comes first, in one
      // statement: a read first left dispatch a round trip to claim the turn and write it, after
      // a Stop that had found it queued (SLNT-1021).
      for (;;) {
        const cancelled = yield* conversationDispatch.cancelQueuedTurn(turnId);
        if (cancelled !== null) {
          const entry = hosted.get(cancelled.processId);
          if (entry !== undefined) yield* entry.hooks.onRequestChanged(cancelled.sessionId);
          return;
        }
        const turn = yield* conversationTurns.byTurnId(turnId);
        if (turn === null) return yield* new ProtocolHostNotLiveError({ processId: turnId });
        // Put back since the cancel missed it: cancel it now.
        if (turn.status === "queued") continue;
        if (turn.status !== "running") return;
        const entry = hosted.get(turn.processId);
        if (entry === undefined) {
          return yield* new ProtocolHostNotLiveError({ processId: turn.processId });
        }
        // Claimed but not yet bound: the harness's current turn, if any, is not this one. The
        // dispatch interrupts this one once it is bound (`finishSend`), or cancels it if it puts
        // it back. Once the dispatch has moved on, the turn is bound or settled: interrupt now.
        const phase = entry.dispatch;
        if (
          turn.providerTurnId === null &&
          (phase._tag === "Claiming" ||
            ((phase._tag === "Claimed" || phase._tag === "Writing") && phase.turn.id === turn.id))
        ) {
          entry.stopOnceBound = turn.id;
          return;
        }
        return yield* entry.adapter
          .interrupt()
          .pipe(Effect.mapError(() => new ProtocolHostNotLiveError({ processId: turn.processId })));
      }
    });

    const respondRequest = Effect.fn("ProtocolHost.respondRequest")(function* (
      request: AgentRequest,
      response:
        | { readonly decision: AgentApprovalDecision; readonly answers?: never }
        | { readonly answers: AgentInputAnswers; readonly decision?: never },
      decidedBy: string,
    ) {
      const entry = hosted.get(request.processId);
      if (entry === undefined) {
        return yield* new ProtocolHostNotLiveError({ processId: request.processId });
      }
      yield* conversationRequests.prepareRequestResponse(request.id, response, decidedBy);
      const sendResponse =
        "decision" in response
          ? entry.adapter.respond(request.providerRequestId, response.decision)
          : entry.adapter.respondInput(request.providerRequestId, response.answers);
      yield* sendResponse.pipe(
        Effect.mapError(() => new ProtocolHostNotLiveError({ processId: request.processId })),
        // A send that died, or a caller gone mid-send, leaves the row `sending` just the same.
        onAnyFailure(() =>
          Effect.gen(function* () {
            yield* conversationRequests.failRequestResponse(request.id);
            // The turn may have completed while the send was in flight; its cancel sweep
            // skipped this row (delivery read `sending`). Sweep again now that it reads
            // `failed`, or the pending row pins the session at `waiting` forever.
            const turn = yield* conversationTurns.byTurnId(request.turnId);
            if (turn !== null && turn.status !== "running" && turn.status !== "queued") {
              yield* conversationDispatch.cancelOpenForTurn(request.turnId);
            }
            yield* entry.hooks.onRequestChanged(request.sessionId);
          }),
        ),
      );
      const resolved = yield* conversationRequests.completeRequestResponse(request.id);
      yield* entry.hooks.onRequestChanged(request.sessionId);
      return resolved;
    });

    const detach = Effect.fnUntraced(function* (processId: SessionProcessId) {
      const entry = hosted.get(processId);
      if (entry === undefined) return;
      hosted.delete(processId);
      yield* entry.adapter.close();
      entry.abort.abort();
      yield* entry.release;
      yield* entry.flushItems;
    });

    const detachAfter = <A, E, R>(
      processId: SessionProcessId,
      stop: Effect.Effect<A, E, R>,
      stopped: (result: A) => boolean,
    ): Effect.Effect<A, E, R> =>
      Effect.gen(function* () {
        const entry = hosted.get(processId);
        if (entry === undefined) return yield* stop;
        const wasStopping = entry.stopping;
        entry.stopping = true;
        const keep = Effect.sync(() => {
          if (hosted.get(processId) === entry) entry.stopping = wasStopping;
        });
        const result = yield* stop.pipe(Effect.onError(() => keep));
        if (!stopped(result)) {
          yield* keep;
          return result;
        }
        yield* detach(processId);
        return result;
      });

    const quiescence = Effect.fnUntraced(function* (processId: SessionProcessId) {
      const entry = hosted.get(processId);
      if (entry === undefined) return null;
      return yield* entry.adapter.quiescence().pipe(Effect.orElseSucceed(() => null));
    });

    const awaitQuiescent = (
      processId: SessionProcessId,
      waiting: (quiescence: AgentQuiescence) => Effect.Effect<void> = () => Effect.void,
    ): Effect.Effect<void> => {
      const entry = hosted.get(processId);
      return entry === undefined ? Effect.void : Effect.asVoid(waitQuiescent(entry, waiting));
    };

    const endWork = Effect.fnUntraced(function* (
      processId: SessionProcessId,
      work: Pick<AgentBackgroundWork, "kind" | "id">,
    ) {
      const entry = hosted.get(processId);
      if (entry === undefined) return yield* new ProtocolHostNotLiveError({ processId });
      yield* entry.adapter
        .endWork(work)
        .pipe(Effect.mapError(() => new ProtocolHostNotLiveError({ processId })));
    });

    const detachForHandOver = Effect.fnUntraced(function* (
      processId: SessionProcessId,
      queueOnConversation = true,
    ) {
      const entry = hosted.get(processId);
      if (entry === undefined) return;
      entry.stopping = true;
      yield* entry.adapter.close();
      entry.abort.abort();
      yield* entry.release;
      yield* entry.flushItems;
      if (queueOnConversation) handingOver.set(entry.process.sessionId, processId);
      // A claim no dispatch of this host holds goes back to the queue; one a dispatch holds is
      // that dispatch's to settle, and it sees the stop.
      const claim = yield* conversationDispatch.unsentClaim(processId);
      if (claim !== null && heldByNoDispatch(claim.attempt))
        yield* conversationDispatch.putBackOwn(claimOf(entry, claim.attempt));
      for (const turn of yield* conversationTurns.openTurns(entry.process.sessionId)) {
        if (turn.processId !== processId || turn.status !== "running") continue;
        if (turn.providerTurnId === null) continue;
        const ended = yield* conversationDispatch.completeTurn(
          turn.providerTurnId,
          turn.sessionId,
          "interrupted",
          null,
          INTERRUPTED_BY_HAND_OVER,
        );
        if (ended !== null) yield* entry.hooks.onTurnCompleted(ended);
      }
      yield* detach(processId);
    });

    const connections = McpAppConnections.of({
      forProcess: (processId, accountId) =>
        Effect.gen(function* () {
          const entry = hosted.get(processId);
          if (entry === undefined || entry.stopping || entry.handingOverTo !== null)
            return yield* new McpAppError({ reason: "session-stopped" });
          if (entry.runsAs !== null && entry.runsAs !== accountId)
            return yield* new McpAppError({ reason: "login-mismatch" });
          if (entry.adapter.mcpApps === undefined)
            return yield* new McpAppError({ reason: "provider-unsupported" });
          return entry.adapter.mcpApps;
        }),
    });
    const host = ProtocolHost.of({
      requestPriority,
      attach,
      prepareHistoryReplacement: (input) =>
        Effect.gen(function* () {
          if (
            input.historyCandidate === undefined ||
            (input.runsAs ?? input.process.runsAs ?? input.launchedWithLoginOf) !==
              input.historyCandidate.actorId
          )
            return yield* protocolFailed(
              "history-bootstrap",
              new Error("The native candidate must run on the operation actor's own login."),
            );
          yield* attachInternal(input, null);
          const entry = hosted.get(input.process.id);
          if (entry?.nativeIdentity == null)
            return yield* protocolFailed(
              "history-bootstrap",
              new Error("The native candidate has no verified identity."),
            );
          if (entry.nativeIdentity === input.historyCandidate.sourceProviderSessionId) {
            yield* detach(input.process.id);
            return yield* protocolFailed(
              "history-bootstrap",
              new Error("The native replacement must have a distinct identity from its source."),
            );
          }
          return entry.nativeIdentity;
        }),
      stopHistoryReplacement: (processId, stop) =>
        Effect.gen(function* () {
          const entry = hosted.get(processId);
          if (entry === undefined || !entry.candidate || entry.nativeIdentity === null)
            return yield* new RollbackRefusedError({
              code: "authority_uncertain",
              message: "The candidate has no verified native identity.",
            });
          // Hosted until its writers are observed stopped (`detachAfter`): a Stop that fails or
          // cannot say leaves the candidate hosted, never running with nothing managing it.
          if (!(yield* detachAfter(processId, stop, (stopped) => stopped)))
            return yield* new RollbackRefusedError({
              code: "authority_uncertain",
              message: "The native candidate's writers have not been observed stopped.",
            });
          stoppedCandidates.set(processId, {
            sessionId: entry.process.sessionId,
            providerSessionId: entry.nativeIdentity,
            authority: entry.candidate,
          });
        }),
      publishHistoryReplacement: (processId, publication, commit) =>
        Effect.gen(function* () {
          const candidate = stoppedCandidates.get(processId);
          if (
            candidate === undefined ||
            candidate.providerSessionId !== publication.providerSessionId ||
            candidate.sessionId !== publication.sessionId ||
            candidate.authority.operationId !== publication.operationId ||
            candidate.authority.key !== publication.key ||
            candidate.authority.actorId !== publication.actorId ||
            candidate.authority.sourceProviderSessionId !== publication.sourceProviderSessionId
          )
            return yield* new RollbackRefusedError({
              code: "authority_uncertain",
              message:
                "The verified native candidate has not been observed stopped by its protocol host.",
            });
          const operation = yield* commit;
          if (operation.progress.kind !== "complete")
            return yield* new RollbackRefusedError({
              code: "recovery_required",
              message: "The rollback was not published.",
            });
          stoppedCandidates.delete(processId);
          return operation;
        }),
      rehydrate,
      sendMessage,
      submitTurn,
      steerTurn,
      interruptTurn,
      respondRequest,
      detach,
      detachAfter,
      has: (processId) => Effect.succeed(hosted.has(processId)),
      quiescence,
      awaitQuiescent,
      endWork,
      detachForHandOver,
    });
    return Context.make(ProtocolHost, host).pipe(Context.add(McpAppConnections, connections));
  }),
);

/**
 * Process-local ownership of live protocol adapters. Durable turns, items, requests, and replay
 * identities stay in the conversation repos; this service owns only byte streams and pending calls.
 */
export class ProtocolHost extends Context.Service<ProtocolHost, ProtocolHostShape>()(
  "@mend/sessions/ProtocolHost",
) {
  /** The host with its session scope registry left open, for tests that bring their own. */
  static readonly layerNoDeps: Layer.Layer<
    ProtocolHost | McpAppConnections,
    never,
    ProtocolHostRequirements | SessionScopeRegistry
  > = layerNoDeps;

  /** The registry is the engine's too: within one graph both provide this const, and share it. */
  static readonly layer: Layer.Layer<
    ProtocolHost | McpAppConnections,
    never,
    ProtocolHostRequirements
  > = this.layerNoDeps.pipe(Layer.provide(SessionScopeRegistry.layer));
}
