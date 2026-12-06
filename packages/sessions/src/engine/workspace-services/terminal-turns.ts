import {
  type NewSessionControlEvent,
  SessionControlEventsRepo,
  type SessionNotFoundError,
  CheckpointsRepo,
  SessionLaunchRecordsRepo,
  SessionsRepo,
  SessionProcessesRepo,
  ConversationTerminalTurnsRepo,
  ConversationTurnsRepo,
  ConversationDispatchRepo,
  type ProjectsRepo,
  type SessionPagesRepo,
  type LinuxIdentitiesRepo,
} from "@mend/db";
import { type SessionId, type SessionProcessId } from "@mend/domain";
import {
  type AgentTurn,
  isLiveProcess,
  terminalHoldOf,
  messageWithRestoreNotes,
  type CheckpointRestore,
  type SessionControlEvent,
} from "@mend/domain/workbench";
import { type WindowLimiter, makeWindowLimiter } from "@mend/network";
import {
  SealantPlatformError,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Option, Cause, Clock, Context, Layer } from "effect";

import { backfillFromNative } from "../../native-backfill.ts";
import { type AgentHookOutcome } from "../../session-socket.ts";
import { Transcripts } from "../executors/transcripts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import {
  AGENT_HOOK_NO_OPS_PER_MINUTE,
  TERMINAL_ENTER_AFTER,
  terminalPaste,
} from "../workspace-services.ts";

/** One session from its terminal and its conversation (SLNT-1235): the turns a terminal agent took, what its person typed, and the agent hooks that changed nothing. */
export interface TerminalTurnsShape {
  /** The restores whose note rides on this person's turn. */
  readonly restoreNotesOf: (turn: AgentTurn) => Effect.Effect<readonly CheckpointRestore[]>;
  /** How many of its owner's attachments each terminal agent's terminal has open now. */
  readonly terminalClients: Map<string, number>;
  /** Terminal agents whose terminal closed, going back to a conversation once their turn ends. */
  readonly returnsPending: Set<string>;
  /** When each terminal agent's last open terminal closed: the grace runs from there. */
  readonly terminalClosedAt: Map<string, number>;
  /** The newest key typed into each terminal agent's terminal, as `personTyped` saw it. */
  readonly terminalTypedAt: Map<string, Date>;
  /**
   * A live terminal agent's finished turns, landed in the session's conversation (SLNT-1235):
   * read from its own transcript past the session's ingest cursor, through the same mapping a
   * mode switch backfills with, so the web shows a turn typed in the terminal once it ends.
   * Only the owner types in a terminal (docs/adr/0013), so the turns are theirs. One read at a
   * time per session; the turn ids make a repeat land nothing.
   */
  readonly ingestTerminalTurns: (
    processId: SessionProcessId,
  ) => Effect.Effect<number, SealantPlatformError | SessionNotFoundError>;
  readonly controlEventsRepo:
    | {
        readonly record: (event: NewSessionControlEvent) => Effect.Effect<void>;
        readonly listForSession: (
          sessionId: SessionId,
        ) => Effect.Effect<ReadonlyArray<SessionControlEvent>>;
      }
    | undefined;
  /**
   * A message from the composer, typed into the terminal agent's TUI (SLNT-1235): the oldest
   * one waiting goes once the agent's turn has ended and nobody has typed there since
   * (`terminalHoldOf`); until then it waits as a queued turn, and the conversation says why.
   */
  readonly deliverTerminalTurns: (processId: SessionProcessId) => Effect.Effect<void>;
  readonly noOp: (
    sessionId: SessionId,
    outcome: "unchanged" | "ignored" | "no-live-agent" | "other-process" | "unidentified",
  ) => AgentHookOutcome;
  readonly agentWaitChanges: WindowLimiter;
}

/** One session from its terminal and its conversation (SLNT-1235): the turns a terminal agent took, what its person typed, and the agent hooks that changed nothing. */
export class TerminalTurns extends Context.Service<TerminalTurns, TerminalTurnsShape>()(
  "@mend/sessions/engine/workspace-services/TerminalTurns",
) {
  static readonly make: Effect.Effect<
    TerminalTurnsShape,
    never,
    | SessionScopeRegistry
    | SealantPlatformServices
    | CheckpointsRepo
    | Transcripts
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;

    // Each session's live state, locks and background fibers in this process.
    const sessionScopes = yield* SessionScopeRegistry;
    const sealantProcesses = yield* SealantProcesses;
    const conversationTerminalTurns = yield* ConversationTerminalTurnsRepo;
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationDispatch = yield* ConversationDispatchRepo;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const checkpoints = yield* CheckpointsRepo;
    const { liveTranscriptOf } = yield* Transcripts;

    /** The restores whose note rides on this person's turn. */
    const restoreNotesOf = (turn: AgentTurn) =>
      turn.author === null || turn.origin !== "request"
        ? Effect.succeed([])
        : checkpoints.takeRestoreNotes(turn.sessionId, turn.id);

    /**
     * A live terminal agent's finished turns, landed in the session's conversation (SLNT-1235):
     * read from its own transcript past the session's ingest cursor, through the same mapping a
     * mode switch backfills with, so the web shows a turn typed in the terminal once it ends.
     * Only the owner types in a terminal (docs/adr/0013), so the turns are theirs. One read at a
     * time per session; the turn ids make a repeat land nothing.
     */
    const ingestTerminalTurns = Effect.fnUntraced(function* (processId: SessionProcessId) {
      const agent = yield* processes.byId(processId);
      if (agent === null || agent.kind !== "agent-pty" || agent.providerSessionId === null) {
        return 0;
      }
      const harness = agent.harness;
      const providerSessionId = agent.providerSessionId;
      if (harness !== "claude" && harness !== "codex") return 0;
      return yield* sessionScopes.withPermit(
        agent.sessionId,
        "terminal-ingest",
      )(
        Effect.gen(function* () {
          const native = yield* liveTranscriptOf(agent);
          if (native === null) return 0;
          const cursor = yield* sessionLaunchRecords.nativeIngestCursor(agent.sessionId);
          const parsed = backfillFromNative(harness, providerSessionId, native, cursor, {
            finishedOnly: true,
          });
          if (parsed === null) return 0;
          const session = yield* sessions.byId(agent.sessionId);
          const author = agent.runsAs ?? session.ownerUserId;
          const landed = yield* conversationTerminalTurns.backfillConversation(
            agent.sessionId,
            agent.id,
            parsed.turns.map((turn) => ({ ...turn, author })),
          );
          yield* sessionLaunchRecords.setNativeIngestCursor(agent.sessionId, parsed.cursor);
          if (landed > 0) {
            yield* Effect.logInfo("session engine: terminal turns landed").pipe(
              Effect.annotateLogs({ sessionId: agent.sessionId, processId, turns: landed }),
            );
          }
          return landed;
        }),
      );
    });

    // ── One session from its terminal and its conversation (SLNT-1235) ──────────────
    const controlEventsRepo = Option.getOrUndefined(
      yield* Effect.serviceOption(SessionControlEventsRepo),
    );

    /** The newest key typed into each terminal agent's terminal, as `personTyped` saw it. */
    const terminalTypedAt = new Map<string, Date>();

    /** How many of its owner's attachments each terminal agent's terminal has open now. */
    const terminalClients = new Map<string, number>();

    /** Terminal agents whose terminal closed, going back to a conversation once their turn ends. */
    const returnsPending = new Set<string>();

    /** When each terminal agent's last open terminal closed: the grace runs from there. */
    const terminalClosedAt = new Map<string, number>();

    /**
     * A message from the composer, typed into the terminal agent's TUI (SLNT-1235): the oldest
     * one waiting goes once the agent's turn has ended and nobody has typed there since
     * (`terminalHoldOf`); until then it waits as a queued turn, and the conversation says why.
     */
    const deliverTerminalTurns = Effect.fn("SessionEngine.deliverTerminalTurns")(function* (
      processId: SessionProcessId,
    ) {
      const agent = yield* processes.byId(processId);
      if (agent === null || agent.kind !== "agent-pty" || !isLiveProcess(agent)) return;
      if (agent.sealantSessionId === null) return;
      // Messages that waited for an earlier terminal agent of the session wait for this one.
      const waitingElsewhere = new Set(
        (yield* conversationTurns.openTurns(agent.sessionId))
          .filter((turn) => turn.status === "queued" && turn.processId !== agent.id)
          .map((turn) => turn.processId),
      );
      for (const from of waitingElsewhere)
        yield* conversationDispatch.requeueQueuedTurns(from, agent.id);
      if (terminalHoldOf(agent.waiting, terminalTypedAt.get(agent.id) ?? null) !== null) return;
      const turn = yield* conversationTerminalTurns.startTerminalTurn(agent.id);
      if (turn === null) return;
      const ptyId = agent.sealantSessionId;
      const restores = yield* restoreNotesOf(turn);
      // A message not typed in whole, however that happened (stopped too), waits for the next
      // terminal turn; only a failure or a defect is this dispatch's to log and get past.
      yield* Effect.gen(function* () {
        const workspaceId = agent.sealantWorkspaceId;
        yield* sealantProcesses.writeSession(
          workspaceId,
          ptyId,
          terminalPaste(messageWithRestoreNotes(turn.input, restores)),
        );
        yield* Effect.sleep(TERMINAL_ENTER_AFTER);
        yield* sealantProcesses.writeSession(workspaceId, ptyId, "\r");
      }).pipe(
        Effect.onError(() => conversationTerminalTurns.requeueTerminalTurn(turn.id)),
        catchUnlessInterrupted((cause) =>
          Effect.logWarning("session engine: a message was not typed into the terminal").pipe(
            Effect.annotateLogs({ processId, turnId: turn.id, cause: Cause.pretty(cause) }),
          ),
        ),
      );
    });

    const agentWaitChanges = makeWindowLimiter();

    const agentHookNoOps = makeWindowLimiter();

    const noOp = (
      sessionId: SessionId,
      outcome: "unchanged" | "ignored" | "no-live-agent" | "other-process" | "unidentified",
    ): AgentHookOutcome => {
      const retryAfterSeconds = agentHookNoOps.take(
        sessionId,
        AGENT_HOOK_NO_OPS_PER_MINUTE,
        clock.currentTimeMillisUnsafe(),
      );
      return retryAfterSeconds === null ? outcome : { _tag: "too-many", retryAfterSeconds };
    };

    return TerminalTurns.of({
      restoreNotesOf,
      terminalClients,
      returnsPending,
      terminalClosedAt,
      terminalTypedAt,
      ingestTerminalTurns,
      controlEventsRepo,
      deliverTerminalTurns,
      noOp,
      agentWaitChanges,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    TerminalTurns,
    never,
    | SessionScopeRegistry
    | SealantPlatformServices
    | CheckpointsRepo
    | Transcripts
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    TerminalTurns,
    never,
    | SealantPlatformServices
    | SessionScopeRegistry
    | SessionPagesRepo
    | CheckpointsRepo
    | LinuxIdentitiesRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
    | SessionProcessesRepo
  > = memoizedLayer(() => this.layerNoDeps.pipe(Layer.provide(Layer.mergeAll(Transcripts.layer))));
}
