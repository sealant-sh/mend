import { AgentProtocolError, AgentSelectionRequiresReplacementError } from "@mend/agent-protocol";
import {
  ConversationTurnsRepo,
  ConversationDispatchRepo,
  McpAppsRepo,
  type StorageUnavailable,
} from "@mend/db";
import { DispatchAttemptId } from "@mend/domain";
import { messageWithMergeBack, messageWithRestoreNotes } from "@mend/domain/workbench";
import type { AgentTurn } from "@mend/domain/workbench";
import {
  STARTED_BEFORE_STEERING,
  TURN_DELIVERY_UNCONFIRMED,
  UNREPORTED_WORK_REFUSAL,
} from "@mend/domain/workbench";
import { forkSealantBackground, withSealantRequestPriority } from "@mend/sealant";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Cause, Clock, Deferred, Effect, Fiber, Layer, Option, Scope } from "effect";
import * as Context from "effect/Context";

import { isHandOverNotNow } from "../engine/refusals.ts";
import { retried } from "../storage-retry.ts";
import { HostedProcesses } from "./registry.ts";
import {
  type ProtocolSharedControl,
  WAIT_POLL,
  type UnreportedClock,
  TURN_END_CHECKPOINT_WAIT,
  type DispatchPhase,
  type HostedProcess,
  loginForTurn,
  isInputRefusal,
  SETTLED,
  AGAIN,
  isSettled,
  untilItLands,
} from "./shared.ts";
import { ProtocolTurnSettles } from "./turn-settles.ts";

/** A hosted process's queued turns, claimed and sent one at a time, and its hand-over. */
export interface ProtocolTurnDispatchShape {
  /** Claims and sends the process's next queued turn, while it may take one. */
  readonly dispatchNext: (entry: HostedProcess) => Effect.Effect<void>;
  /** The next turn's dispatch, joined by a caller that waits for it to have run. */
  readonly dispatchJoined: (entry: HostedProcess) => Effect.Effect<void>;
}

/** A hosted process's queued turns, claimed and sent one at a time, and the hand-over a turn asks for (turn-dispatch model). */
export class ProtocolTurnDispatch extends Context.Service<
  ProtocolTurnDispatch,
  ProtocolTurnDispatchShape
>()("@mend/sessions/protocol-host/ProtocolTurnDispatch") {
  static readonly make: Effect.Effect<
    ProtocolTurnDispatchShape,
    never,
    | ConversationTurnsRepo
    | ConversationDispatchRepo
    | McpAppsRepo
    | Scope.Scope
    | HostedProcesses
    | ProtocolTurnSettles
  > = Effect.gen(function* () {
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationDispatch = yield* ConversationDispatchRepo;
    const apps = yield* McpAppsRepo;
    const scope = yield* Effect.scope;
    const { turnTraces, hosted, handingOver, failTurnAndReport, liveAttempts, waitQuiescent } =
      yield* HostedProcesses;
    const { putBack, failClaimed, finishSend } = yield* ProtocolTurnSettles;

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
        // Storage away mid-dispatch ends this pass as it always did; what it claimed was put back
        // or settled above, once storage answered.
        Effect.orDie,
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
    ): Effect.Effect<"next" | "done", StorageUnavailable> =>
      Effect.gen(function* () {
        const steering = entry.hooks.sharedControl;
        if (steering !== undefined) {
          const decision = yield* steering.decide(turn);
          if (decision.kind === "refuse") {
            yield* failClaimed(entry, attempt, decision.words);
            return "next";
          }
          if (decision.kind === "hand-over") {
            // An agent that cannot say what it runs (a Codex started before shared steering, or
            // Antigravity whose ACP does not list scheduled work) is never stopped for another
            // person's turn on a guess (review 2 of mend#572, P2-1). A same-person login refresh
            // replaces the idle process anyway so it picks up the refreshed token on disk.
            if (decision.refreshLogin !== true && !(yield* entry.adapter.reportsBackgroundWork())) {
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
        /** The queue a hand-over held, given back: its waiting line cleared, the next turn sent. */
        const releaseQueue: Effect.Effect<void> = Effect.suspend(() => {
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
        }).pipe(
          // The queue's own release failing is logged, never silent; the fiber ends either way.
          catchUnlessInterrupted((releaseCause) =>
            Effect.logError("protocol host: a hand-over's queue was not released", releaseCause),
          ),
        );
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
            // Whatever ended it, the queue goes on here: a hand-over that is gone holds no turn.
            // A stop that interrupts it releases the queue as well, and the interrupt goes on.
            Effect.onInterrupt(() => releaseQueue),
            catchUnlessInterrupted((cause) =>
              Effect.logError("protocol host: a hand-over ended unexpectedly").pipe(
                Effect.annotateLogs({ processId: entry.process.id, cause: Cause.pretty(cause) }),
                Effect.andThen(releaseQueue),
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

    return ProtocolTurnDispatch.of({ dispatchNext, dispatchJoined });
  });

  static readonly layerNoDeps: Layer.Layer<
    ProtocolTurnDispatch,
    never,
    | ConversationTurnsRepo
    | ConversationDispatchRepo
    | McpAppsRepo
    | HostedProcesses
    | ProtocolTurnSettles
  > = Layer.effect(this, this.make);
}
