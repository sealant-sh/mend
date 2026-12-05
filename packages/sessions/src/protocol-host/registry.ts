import { type AgentQuiescence } from "@mend/agent-protocol";
import { ConversationTurnsRepo, ConversationDispatchRepo, type HarnessTurn } from "@mend/db";
import {
  DispatchAttemptId,
  type AgentItemId,
  type AgentTurnId,
  type SessionId,
  type SessionProcessId,
} from "@mend/domain";
import type { NativeHistoryObservation } from "@mend/domain/workbench";
import type { AgentTurn } from "@mend/domain/workbench";
import { CONVERSATION_UNREPORTED_WAIT_MS } from "@mend/domain/workbench";
import { type SealantRequestPriority } from "@mend/sealant";
import { Clock, Duration, Effect, Layer, Scope } from "effect";
import * as Context from "effect/Context";

import { makeTurnTraces } from "../turn-trace.ts";
import type { TurnTraces } from "../turn-trace.ts";
import {
  WAIT_POLL,
  type UnreportedClock,
  unreportedLeft,
  waitedOut,
  type WaitOutcome,
  WAIT_ABANDONED,
  type HistoryCandidateAuthority,
  type HostedProcess,
  SHUTDOWN_ITEM_FLUSH,
} from "./shared.ts";

/** The protocol processes this Mend hosts, and what every part of the host reads of them. */
export interface HostedProcessesShape {
  /** Every process this host holds, by id: its adapter, its dispatch and the turns it runs. */
  readonly hosted: Map<SessionProcessId, HostedProcess>;
  /** History candidates whose writers were observed stopped, until their commit is published. */
  readonly stoppedCandidates: Map<
    SessionProcessId,
    {
      readonly sessionId: SessionId;
      readonly providerSessionId: string;
      readonly authority: HistoryCandidateAuthority;
    }
  >;
  /**
   * Conversations between a stop and the next start (decision 6): a turn submitted now queues on
   * the conversation (on the stopping process's row, which the next process takes on attach).
   */
  readonly handingOver: Map<SessionId, SessionProcessId>;
  /** Every dispatch of this host that holds a claim: no one else moves its turn. */
  readonly liveAttempts: Set<DispatchAttemptId>;
  /** MCP app items being captured now, so one is captured once. */
  readonly capturing: Set<AgentItemId>;
  /** Each turn's trace, continued from the context it was accepted in (turn-trace.ts). */
  readonly turnTraces: TurnTraces<AgentTurnId>;
  /** Read at dispatch so a retained stream follows completion, Stop and the next turn. */
  readonly requestPriority: (processId: SessionProcessId) => SealantRequestPriority;
  /** The harness turn that waits for the process, unless the process is being stopped. */
  readonly waitingHarness: (entry: HostedProcess) => HarnessTurn | null;
  /** Left by a dispatch that is gone, or claimed before attempts were recorded. */
  readonly heldByNoDispatch: (attempt: DispatchAttemptId | null) => boolean;
  /** The turn a provider turn id names, read again while its row is being written. */
  readonly lookupTurn: (
    sessionId: SessionId,
    providerTurnId: string,
  ) => Effect.Effect<AgentTurn | null>;
  /** Fails a queued turn and says so; a turn that ended otherwise meanwhile (a Stop) is left alone. */
  readonly failTurnAndReport: (
    entry: HostedProcess,
    turnId: AgentTurnId,
    words: string,
  ) => Effect.Effect<void>;
  /** An ended turn: its open requests close, and the engine hears of it. */
  readonly reportEnded: (
    entry: HostedProcess,
    turn: AgentTurn,
    nativeHistory?: NativeHistoryObservation,
  ) => Effect.Effect<void>;
  /**
   * Wait for a hosted process to be quiescent (decision 6): decided, then re-checked once the
   * settle has passed; what holds it is said on every look.
   */
  readonly waitQuiescent: (
    entry: HostedProcess,
    waiting: (quiescence: AgentQuiescence) => Effect.Effect<void>,
    stillWanted?: Effect.Effect<boolean>,
    handOver?: { readonly unreported: UnreportedClock } | null,
  ) => Effect.Effect<WaitOutcome>;
  /** What a hosted process has in flight now; null when this Mend does not host it. */
  readonly quiescence: (processId: SessionProcessId) => Effect.Effect<AgentQuiescence | null>;
  /** The turns queued for the session on the process it replaces, moved to `to`. */
  readonly takeQueuedTurns: (sessionId: SessionId, to: SessionProcessId) => Effect.Effect<void>;
}

/** The protocol processes this Mend hosts: the map, the shared marks, and the reads of them. */
export class HostedProcesses extends Context.Service<HostedProcesses, HostedProcessesShape>()(
  "@mend/sessions/protocol-host/HostedProcesses",
) {
  static readonly make: Effect.Effect<
    HostedProcessesShape,
    never,
    Scope.Scope | ConversationTurnsRepo | ConversationDispatchRepo
  > = Effect.gen(function* () {
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationDispatch = yield* ConversationDispatchRepo;

    const turnTraces = makeTurnTraces(conversationTurns.traceOf);
    const capturing = new Set<AgentItemId>();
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
    const takeQueuedTurns = (sessionId: SessionId, to: SessionProcessId) =>
      Effect.gen(function* () {
        const queuedOn = new Set(
          (yield* conversationTurns.openTurns(sessionId))
            .filter((turn) => turn.status === "queued" && turn.processId !== to)
            .map((turn) => turn.processId),
        );
        for (const from of queuedOn) yield* conversationDispatch.requeueQueuedTurns(from, to);
      });

    const quiescence = Effect.fnUntraced(function* (processId: SessionProcessId) {
      const entry = hosted.get(processId);
      if (entry === undefined) return null;
      return yield* entry.adapter.quiescence().pipe(Effect.orElseSucceed(() => null));
    });

    return HostedProcesses.of({
      hosted,
      stoppedCandidates,
      handingOver,
      liveAttempts,
      capturing,
      turnTraces,
      requestPriority,
      waitingHarness,
      heldByNoDispatch,
      lookupTurn,
      failTurnAndReport,
      reportEnded,
      waitQuiescent,
      quiescence,
      takeQueuedTurns,
    });
  });

  static readonly layerNoDeps: Layer.Layer<
    HostedProcesses,
    never,
    ConversationTurnsRepo | ConversationDispatchRepo
  > = Layer.effect(this, this.make);
}
