import type { AgentSession } from "@mend/agent-protocol";
import {
  AgentTurnNotFoundError,
  type ConversationAdmissionsRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type StorageUnavailable,
} from "@mend/db";
import type { AgentTurnId, SessionProcessId } from "@mend/domain";
import { selectionMatches, type TurnSelection } from "@mend/domain/workbench";
import {
  turnSteerSender,
  TurnSteerForbiddenError,
  type SendMessageInput,
  type HistoryPosition,
  type AgentTurn,
  type AgentTurnSteer,
  type SessionProcess,
  type TurnSteerQueueReason,
} from "@mend/domain/workbench";
import { failureByName } from "@mend/telemetry";
import { Cause, Deferred, Effect, Exit, Fiber, Option, Schema, type Scope } from "effect";
import type * as Semaphore from "effect/Semaphore";

export { TurnSteerForbiddenError } from "@mend/domain/workbench";

export class InvalidTurnSteerError extends Schema.TaggedError<InvalidTurnSteerError>()(
  "InvalidTurnSteerError",
  { message: Schema.String },
) {}

export class TurnSteerKeyConflictError extends Schema.TaggedError<TurnSteerKeyConflictError>()(
  "TurnSteerKeyConflictError",
  { clientSteerId: Schema.String, message: Schema.String },
) {}

export interface SteerTurnInput {
  readonly historyPosition?: HistoryPosition;
  readonly selection?: TurnSelection;
  readonly turnId: AgentTurnId;
  readonly input: string;
  readonly sender: string;
  readonly clientSteerId?: string | null;
}

const STEER_REPLAY_WAIT = "5 seconds";

export interface SteerableProcess {
  readonly process: SessionProcess;
  readonly adapter: AgentSession;
  readonly steerPermit: Semaphore.Semaphore;
  readonly steerGate: Deferred.Deferred<void> | null;
  readonly stopping: boolean;
  readonly handingOverTo: string | null;
  steerHolds: number;
}

export interface TurnSteeringHost<P extends SteerableProcess, E> {
  readonly admissions: ConversationAdmissionsRepo["Service"];
  readonly steers: ConversationSteersRepo["Service"];
  readonly turns: ConversationTurnsRepo["Service"];
  readonly hosted: (processId: SessionProcessId) => P | undefined;
  /** `placed` also accepts a conversation between processes, which queues the words. */
  readonly requireLive: (turn: AgentTurn, needs: "hosted" | "placed") => Effect.Effect<void, E>;
  readonly carryToNextTurn: (
    steer: AgentTurnSteer,
    reason: TurnSteerQueueReason,
  ) => Effect.Effect<AgentTurnSteer>;
  readonly released: (entry: P) => Effect.Effect<void>;
  readonly scope: Scope.Scope;
}

type SteerTarget<P> =
  | { readonly _tag: "Carry"; readonly reason: TurnSteerQueueReason }
  | { readonly _tag: "Running"; readonly turn: AgentTurn; readonly entry: P };

/** A failure named for a log, never quoted: a query error's message carries a person's words. */
export const failureName = (cause: Cause.Cause<unknown>): string => {
  const failure = Cause.squash(cause);
  if (typeof failure !== "object" || failure === null) return typeof failure;
  if ("_tag" in failure && typeof failure._tag === "string") return failure._tag;
  if ("name" in failure && typeof failure.name === "string") return failure.name;
  return "unknown";
};

/**
 * What a log says of a failed dispatch: its name always, and for a defect, a bug, where in the code
 * it happened too. Never its message: a query's error quotes its parameters, a person's words.
 */
export const failureDetail = (
  cause: Cause.Cause<unknown>,
): { readonly failure: string; readonly at?: string } =>
  Cause.hasDies(cause) ? failureByName(cause) : { failure: failureName(cause) };

export const makeTurnSteering = <P extends SteerableProcess, E>(host: TurnSteeringHost<P, E>) => {
  const { admissions, steers, turns } = host;

  const steerTarget = (
    steer: AgentTurnSteer,
    entry: P | undefined,
  ): Effect.Effect<SteerTarget<P>, StorageUnavailable> =>
    turns.byTurnId(steer.turnId).pipe(
      Effect.map((turn): SteerTarget<P> => {
        if (turn === null || turn.status !== "running") {
          return {
            _tag: "Carry",
            reason: turn?.status === "queued" ? "not-running" : "turn-ended",
          };
        }
        if (
          entry === undefined ||
          entry.stopping ||
          host.hosted(entry.process.id) !== entry ||
          turn.processId !== entry.process.id
        ) {
          return { _tag: "Carry", reason: "not-running" };
        }
        if (entry.handingOverTo !== null) return { _tag: "Carry", reason: "handing-over" };
        return { _tag: "Running", turn, entry };
      }),
    );

  const sendSteer = Effect.fn("ProtocolHost.sendSteer")(function* (
    steer: AgentTurnSteer,
    entry: P,
  ) {
    let turn = yield* turns.byTurnId(steer.turnId);
    for (
      let attempt = 0;
      turn?.status === "running" && turn.providerTurnId === null && attempt < 60;
      attempt += 1
    ) {
      if (entry.stopping || host.hosted(entry.process.id) !== entry) break;
      yield* Effect.sleep("50 millis");
      turn = yield* turns.byTurnId(steer.turnId);
    }
    const target = yield* steerTarget(steer, entry);
    if (target._tag === "Carry") return yield* host.carryToNextTurn(steer, target.reason);
    const providerTurnId = target.turn.providerTurnId;
    if (providerTurnId === null) return yield* host.carryToNextTurn(steer, "not-acknowledged");
    if (!entry.adapter.activeSteering.supported)
      return yield* host.carryToNextTurn(steer, "unsupported");
    const result = yield* entry.adapter
      .steer({ id: steer.id, expectedTurnId: providerTurnId, input: steer.input })
      .pipe(Effect.result);
    if (result._tag === "Success") {
      return yield* steers.settleTurnSteer(steer.id, {
        _tag: "Accepted",
        evidence:
          result.success._tag === "ProviderAcknowledged"
            ? "provider-acknowledged"
            : "transport-written",
      });
    }
    const error = result.failure;
    if (error._tag === "AgentSteerRefusedError")
      return yield* host.carryToNextTurn(steer, error.reason);
    if (error.certainty === "not-written") return yield* host.carryToNextTurn(steer, "not-written");
    return yield* steers.settleTurnSteer(steer.id, {
      _tag: "Unknown",
      reason: "uncertain",
    });
  });

  const deliverSteer = Effect.fn("ProtocolHost.deliverSteer")(function* (
    steer: AgentTurnSteer,
    entry: P | undefined,
  ) {
    let target = yield* steerTarget(steer, entry);
    if (target._tag === "Carry") return yield* host.carryToNextTurn(steer, target.reason);
    const gate = target.entry.steerGate;
    if (gate !== null) {
      const ready = yield* Deferred.await(gate).pipe(Effect.timeoutOption(STEER_REPLAY_WAIT));
      if (Option.isNone(ready)) return yield* host.carryToNextTurn(steer, "replaying");
      target = yield* steerTarget(steer, entry);
      if (target._tag === "Carry") return yield* host.carryToNextTurn(steer, target.reason);
    }
    const running = target.entry;
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        running.steerHolds += 1;
      }),
      () => sendSteer(steer, running),
      () =>
        Effect.suspend(() => {
          running.steerHolds -= 1;
          return host.released(running);
        }),
    );
  });

  const deliverNewSteer = (steer: AgentTurnSteer, entry: P | undefined) =>
    deliverSteer(steer, entry).pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
          ? steers.settleTurnSteer(steer.id, { _tag: "Unknown", reason: "failed" }).pipe(
              Effect.ignoreCause({
                log: "Warn",
                message: "protocol host: a steer that failed was not settled",
              }),
            )
          : Effect.void,
      ),
    );

  const steerMessage = Effect.fnUntraced(function* (input: SendMessageInput, turnId: AgentTurnId) {
    const turn = yield* turns.byTurnId(turnId).pipe(Effect.orDie);
    if (turn === null) return yield* new AgentTurnNotFoundError({ turnId });
    const entry = host.hosted(turn.processId);
    const attempt = Effect.gen(function* () {
      yield* host.requireLive(turn, "placed");
      const admitted = yield* admissions.admitSteerMessage(input, turnId);
      if (admitted._tag === "Replay") return admitted.result;
      const { steer, messageId } = admitted.result;
      // Storage briefly unreachable leaves the steer settled `failed`, and the message stands. A
      // defect is a bug and fails the send.
      yield* deliverNewSteer(steer, entry).pipe(
        Effect.catchTag("StorageUnavailable", (error) =>
          Effect.logError("protocol host: a message's steer delivery failed").pipe(
            Effect.annotateLogs({ steerId: steer.id, failure: error._tag }),
          ),
        ),
      );
      return yield* admissions.messageById(messageId).pipe(Effect.orDie);
    });
    const fiber = yield* Effect.forkIn(
      entry === undefined ? attempt : entry.steerPermit.withPermit(attempt),
      host.scope,
    );
    return yield* Fiber.join(fiber);
  });

  const steerTurn = Effect.fn("ProtocolHost.steerTurn")(function* (input: SteerTurnInput) {
    if (input.input.trim().length === 0)
      return yield* new InvalidTurnSteerError({ message: "A steer must contain words." });
    const turn = yield* turns.byTurnId(input.turnId).pipe(Effect.orDie);
    if (turn === null) return yield* new AgentTurnNotFoundError({ turnId: input.turnId });
    const sender = turnSteerSender(turn);
    if (sender !== input.sender)
      return yield* new TurnSteerForbiddenError({
        turnId: turn.id,
        reason: sender === null ? "no-sender" : "not-sender",
        message:
          sender === null
            ? "This turn has no recorded sender."
            : "Only this turn's sender may steer it.",
      });
    const clientSteerId = input.clientSteerId?.toLowerCase() ?? null;
    const firstReceiptOrConflict = (existing: AgentTurnSteer) =>
      existing.turnId === turn.id &&
      existing.input === input.input &&
      selectionMatches(input.selection, existing.selection)
        ? Effect.succeed(existing)
        : Effect.fail(
            new TurnSteerKeyConflictError({
              clientSteerId: existing.clientSteerId ?? clientSteerId ?? "",
              message: "This steer key was already used for other words or another turn.",
            }),
          );
    if (clientSteerId !== null) {
      const existing = yield* steers.steerByClientId(input.sender, clientSteerId);
      if (existing !== null) return yield* firstReceiptOrConflict(existing);
    }
    yield* host.requireLive(turn, "hosted");
    const entry = host.hosted(turn.processId);
    const attempt = Effect.gen(function* () {
      const admitted = yield* steers.admitTurnSteer({
        turnId: turn.id,
        author: input.sender,
        input: input.input,
        clientSteerId,
        ...(input.historyPosition === undefined ? {} : { historyPosition: input.historyPosition }),
        ...(input.selection === undefined ? {} : { selection: input.selection }),
      });
      if (!admitted.created) return yield* firstReceiptOrConflict(admitted.steer);
      // Its sender waits on the steer itself: storage that did not answer fails the request, and
      // nothing here carries on past it.
      return yield* deliverNewSteer(admitted.steer, entry).pipe(Effect.orDie);
    });
    const fiber = yield* Effect.forkIn(
      entry === undefined ? attempt : entry.steerPermit.withPermit(attempt),
      host.scope,
    );
    return yield* Fiber.join(fiber);
  });

  return { steerTurn, steerMessage };
};
