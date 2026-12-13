import {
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
  type DispatchClaim,
  type HarnessTurn,
  SessionProcessObservationsRepo,
  SessionProcessesRepo,
  SessionLaunchRecordsRepo,
  McpAppsRepo,
  type StorageUnavailable,
} from "@mend/db";
import {
  DispatchAttemptId,
  type AgentTurnId,
  type SessionId,
  type SessionProcessId,
} from "@mend/domain";
import { type CheckpointRestore, RollbackRefusedError } from "@mend/domain/workbench";
import type {
  HistoryAdmissionRefusedError,
  RollbackOperation,
  NativeHistoryObservation,
  TurnSelection,
} from "@mend/domain/workbench";
import type { AgentEvent, AgentTurn, SessionProcess, TurnPayer } from "@mend/domain/workbench";
import {
  type MessageKeyConflictError,
  CONVERSATION_UNREPORTED_WAIT_MS,
  CONVERSATION_WAIT_BOUNDS_MS,
} from "@mend/domain/workbench";
import {
  type PlacedLogin,
  SealantPlatformError,
  type SealantRequestPriority,
  type SealantProcessesShape,
} from "@mend/sealant";
import {
  type AttachedSession,
  type SessionAttachError,
  SessionEndedError,
} from "@sealant/sdk/effect";
import { Deferred, Duration, Effect, Schedule, Schema, Scope } from "effect";
import * as Semaphore from "effect/Semaphore";

import type { ConversationLiveEvent } from "../engine/conversation-feed.ts";
import { type EngineRefusal, ProtocolProcessError } from "../engine/refusals.ts";
import {
  type InvalidTurnSteerError,
  type TurnSteerForbiddenError,
  type TurnSteerKeyConflictError,
} from "../protocol-steer.ts";
import { type PipeStatus } from "../resumable-attachment.ts";
import { retried } from "../storage-retry.ts";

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
  | {
      readonly kind: "hand-over";
      readonly sender: string;
      /**
       * True when the same person's idle process must be replaced so it loads a refreshed login
       * from disk (Antigravity's `agy acp` caches its access token in memory and ignores pushed
       * copies). Allowed even when the adapter does not report background work.
       */
      readonly refreshLogin?: boolean;
    }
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
export const WAIT_POLL = "250 millis";

/**
 * Since when a hand-over has not heard what its process runs (the agent refused to say, or could
 * not answer), in clock millis; null while it says. One per hand-over, across its attempts.
 */
export interface UnreportedClock {
  since: number | null;
}

/** What is left of a hand-over's wait for unreported work (`CONVERSATION_UNREPORTED_WAIT_MS`). */
export const unreportedLeft = (unreported: UnreportedClock, now: number): number =>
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
export interface WaitOutcome {
  readonly outcome: "quiescent" | "abandoned" | "cannot-tell";
  /** Session crons it stopped waiting for at their bound. */
  readonly endedCrons: number;
}
export const WAIT_ABANDONED: WaitOutcome = { outcome: "abandoned", endedCrons: 0 };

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
  sealant: SealantProcessesShape,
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

export interface ProviderEventPosition {
  readonly outputSequence: bigint;
  readonly eventIndex: number;
  /** The output skipped records before this event: its items may hold only their tail. */
  readonly afterSkippedOutput: boolean;
}

export type TurnCompleted = Extract<AgentEvent, { readonly _tag: "turn.completed" }>;

/**
 * How long a message sent as a turn ends waits for that turn's checkpoint (SLNT-1263). The engine
 * takes it when the turn ends (`onTurnCompleted`): normally a fraction of a second, a capture
 * flush and a snapshot. Past this the message is sent anyway, and the checkpoint, taken after the
 * next turn began, says so (`next-turn-started`).
 */
export const TURN_END_CHECKPOINT_WAIT = Duration.seconds(10);

/** What the harness said about a dispatch's own send while the send's answer was out. */
export interface SendWatch {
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
export type DispatchPhase =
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

export const sendWatch = (entry: HostedProcess): SendWatch | null =>
  entry.dispatch._tag === "Writing" ? entry.dispatch.send : null;

export interface HostedProcess {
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

export const claimOf = (
  entry: HostedProcess,
  attempt: DispatchAttemptId | null,
): DispatchClaim => ({
  sessionId: entry.process.sessionId,
  processId: entry.process.id,
  attempt,
});

/** A claim's move that freed the process recorded the harness turn waiting for it. */
export const released = (
  entry: HostedProcess,
  harness: HarnessTurn | null,
  turn: AgentTurn | null,
) => {
  if (turn !== null && harness !== null && entry.parked === harness) entry.parked = null;
};

/**
 * The login a conversation's workspace launches with: Mend creates it with `{ claude: true }` or
 * `{ codex: true }`, the launching person's chosen default. sealant reports neither that account's id
 * nor its name at create, so both stay unknown.
 */
export const launchLogin = (userId: string | null): TurnPayer => ({
  userId,
  accountId: null,
  accountName: null,
});

/**
 * Make the workspace hold the login the next turn runs on, and say whose it is (docs/adr/0013,
 * "The switch sits in dispatch"). Until sealant can write another login into a live workspace, every
 * turn runs on the one the workspace holds; the switch replaces this with the turn's sender's.
 */
export const loginForTurn = (entry: HostedProcess): Effect.Effect<TurnPayer> =>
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
export const REPLAY_POLL = Duration.millis(50);

/** How long a closing host waits for each process's waiting snapshots to be written. */
export const SHUTDOWN_ITEM_FLUSH = Duration.seconds(5);

/** Completes once `signal` aborts. */
export const aborted = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) return resume(Effect.void);
    const onAbort = () => resume(Effect.void);
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

/** An item's update with its text within `ITEM_TEXT_LIMIT`; any other event as it is. */
export const withItemTextCapped = (event: AgentEvent): AgentEvent =>
  event._tag === "item.updated" &&
  event.item.text !== null &&
  event.item.text.length > ITEM_TEXT_LIMIT
    ? { ...event, item: { ...event.item, text: capItemText(event.item.text) } }
    : event;

/** The live event for a turn's end, by how it ended. */
export const turnEnded = (
  processId: SessionProcessId,
  ended: TurnCompleted,
): ConversationLiveEvent => {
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

export const adapterNameOf = (harness: string | null): AgentAdapterName =>
  harness === "claude" ? "claude" : harness === "antigravity" ? "antigravity" : "codex";

export const adapterFor = (harness: string | null): AgentAdapter => {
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
export const replayNeedsItsStart = (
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
export const isInputRefusal = (cause: unknown): cause is SessionEndedError =>
  cause instanceof SessionEndedError;

export const protocolFailed = (operation: string, cause: unknown): ProtocolProcessError =>
  new ProtocolProcessError({
    reason: "failed",
    message: `Agent protocol ${operation} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    cause,
  });

/** What one pass of a repeated step found: done, or worth another pass. */
export const SETTLED = "settled" as const;
export const AGAIN = "again" as const;
export const isSettled = (step: typeof SETTLED | typeof AGAIN): boolean => step === SETTLED;

/**
 * How often a projected agent event is saved again while storage is away: soon at first, then
 * every 5 s, about a minute in all (0.25 + 0.5 + 1 + 2 + 4 s, then ten times 5 s). Long enough
 * for a Postgres restart or failover; a process whose events still cannot be saved then ends.
 */
export const PROJECTION_RETRY = Schedule.max([
  Schedule.min([Schedule.exponential("250 millis"), Schedule.spaced("5 seconds")]),
  Schedule.recurs(15),
]);

/** The provider turn an agent event is about, for a log line; null for a process-wide one. */
export const providerTurnOf = (event: AgentEvent): string | null => {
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

/**
 * `retried`, given up once `live` says the process it is for is gone: whoever detached it
 * settles its turns. A defect is never waited out, whether or not the process lives.
 */
export const untilItLands = (
  attempt: Effect.Effect<void, StorageUnavailable>,
  warning: string,
  about: Readonly<Record<string, string>>,
  live: () => boolean = () => true,
): Effect.Effect<void> =>
  retried(
    Effect.catchIf(
      attempt,
      () => !live(),
      () => Effect.void,
    ),
    warning,
    about,
  );

/** What the host reads and writes through: the conversation, its processes and sessions, MCP apps. */
export type ProtocolHostRequirements =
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
