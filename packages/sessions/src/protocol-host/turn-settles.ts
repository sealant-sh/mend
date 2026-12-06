import { ConversationTurnsRepo, ConversationDispatchRepo, type StorageUnavailable } from "@mend/db";
import { DispatchAttemptId } from "@mend/domain";
import type { AgentTurn } from "@mend/domain/workbench";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { retried } from "../storage-retry.ts";
import { HostedProcesses } from "./registry.ts";
import {
  type TurnCompleted,
  type DispatchPhase,
  sendWatch,
  type HostedProcess,
  claimOf,
  released,
  SETTLED,
  AGAIN,
  isSettled,
} from "./shared.ts";

/** How a claimed turn's send and its end settle on its row. */
export interface ProtocolTurnSettlesShape {
  /** Puts back the claimed, unsent turn; the harness turn waiting for the process takes it. */
  readonly putBack: (
    entry: HostedProcess,
    attempt: DispatchAttemptId,
    bound?: string | null,
  ) => Effect.Effect<AgentTurn | null, StorageUnavailable>;
  /** Fails the claimed, unsent turn with `words` and says so; true when it did. */
  readonly failClaimed: (
    entry: HostedProcess,
    attempt: DispatchAttemptId,
    words: string,
    bound?: string | null,
  ) => Effect.Effect<boolean, StorageUnavailable>;
  /** A turn's end, matched by its provider turn id only; null when no turn has that id. */
  readonly applyCompletion: (
    entry: HostedProcess,
    ended: TurnCompleted,
  ) => Effect.Effect<AgentTurn | null, StorageUnavailable>;
  /** A turn's end, held while a send that may own it is out, or recorded for a waiting harness turn. */
  readonly settleCompletion: (
    entry: HostedProcess,
    ended: TurnCompleted,
  ) => Effect.Effect<void, StorageUnavailable>;
  /** Records the turn the harness took for this send, again until it lands, then the ends it held. */
  readonly finishSend: (
    entry: HostedProcess,
    phase: Extract<DispatchPhase, { readonly _tag: "Writing" }>,
    providerTurnId: string,
  ) => Effect.Effect<void, StorageUnavailable>;
}

/** How a claimed turn's send and its end settle on its row (turn-dispatch model). */
export class ProtocolTurnSettles extends Context.Service<
  ProtocolTurnSettles,
  ProtocolTurnSettlesShape
>()("@mend/sessions/protocol-host/ProtocolTurnSettles") {
  static readonly make: Effect.Effect<
    ProtocolTurnSettlesShape,
    never,
    ConversationTurnsRepo | ConversationDispatchRepo | HostedProcesses
  > = Effect.gen(function* () {
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationDispatch = yield* ConversationDispatchRepo;
    const { turnTraces, waitingHarness, reportEnded } = yield* HostedProcesses;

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
    const settleCompletion = (
      entry: HostedProcess,
      ended: TurnCompleted,
    ): Effect.Effect<void, StorageUnavailable> =>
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

    return ProtocolTurnSettles.of({
      putBack,
      failClaimed,
      applyCompletion,
      settleCompletion,
      finishSend,
    });
  });

  static readonly layerNoDeps: Layer.Layer<
    ProtocolTurnSettles,
    never,
    ConversationTurnsRepo | ConversationDispatchRepo | HostedProcesses
  > = Layer.effect(this, this.make);
}
