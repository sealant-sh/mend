import {
  ConversationTurnsRepo,
  ConversationDispatchRepo,
  ConversationSteersRepo,
  ConversationRequestsRepo,
  ConversationAdmissionsRepo,
  type AgentRequestAlreadyResolvedError,
  type AgentRequestNotFoundError,
  SessionProcessesRepo,
  type WaitingTurnLaunch,
} from "@mend/db";
import { type AgentTurnId, type SessionId, type SessionProcessId } from "@mend/domain";
import type { HistoryAdmissionRefusedError, TurnSelection } from "@mend/domain/workbench";
import type {
  AgentApprovalDecision,
  AgentInputAnswers,
  AgentInputQuestion,
  AgentRequest,
  AgentTurn,
} from "@mend/domain/workbench";
import {
  type SendMessageInput,
  type SessionMessageResult,
  type MessageChoice,
  type MessageTurnReason,
  type AgentTurnSteer,
  type TurnSteerQueueReason,
} from "@mend/domain/workbench";
import { forkSealantBackground } from "@mend/sealant";
import { Cause, Effect, Exit, Layer, Scope } from "effect";
import * as Context from "effect/Context";

import { memoizedLayer } from "../engine/memoized-layer.ts";
import { SessionScopeRegistry } from "../engine/session-scope-registry.ts";
import { onAnyFailure } from "../engine/unrecorded.ts";
import { failureDetail, makeTurnSteering, type SteerTurnInput } from "../protocol-steer.ts";
import { retried } from "../storage-retry.ts";
import { ProtocolHostInternalsLayer } from "./internals.ts";
import { HostedProcesses } from "./registry.ts";
import {
  ProtocolHostNotLiveError,
  type TurnSteerError,
  type MessageSendError,
  type HostedProcess,
  type ProtocolHostRequirements,
} from "./shared.ts";
import { ProtocolTurnDispatch } from "./turn-dispatch.ts";

/** What a tool of Mend's asks a person, in the conversation of the agent that called it. */
export interface MendAsk {
  /** Names the ask within the running turn: asked again with the same key, it is the same request. */
  readonly key: string;
  readonly title: string;
  readonly detail: unknown;
  readonly questions: ReadonlyArray<AgentInputQuestion>;
}

/** A request Mend's own tools opened: the agent's harness never heard of it, so no answer goes there. */
const MEND_ASK_PREFIX = "mend-ask:";
const askedByMend = (request: AgentRequest): boolean =>
  request.providerRequestId.startsWith(MEND_ASK_PREFIX);

/** A conversation's turns, messages, steers, interrupts and answers, delivered to its hosted process. */
export interface ProtocolTurnsShape {
  readonly submitTurn: (
    sessionId: SessionId,
    input: string,
    author: string | null,
    launchCorrelationId?: string | null,
    selection?: TurnSelection,
  ) => Effect.Effect<AgentTurn, ProtocolHostNotLiveError | HistoryAdmissionRefusedError>;
  /**
   * `waitingFor`: the launch the session's conversation is starting with, a first start
   * (SLNT-1237) or a resume (SLNT-1666). With no process of it hosted yet, the message waits on
   * the server as a waiting turn for the process that comes up, in place of a refusal.
   */
  readonly sendMessage: (
    input: SendMessageInput,
    choice: MessageChoice,
    waitingFor?: WaitingTurnLaunch | null,
  ) => Effect.Effect<SessionMessageResult, MessageSendError>;
  readonly steerTurn: (input: SteerTurnInput) => Effect.Effect<AgentTurnSteer, TurnSteerError>;
  readonly interruptTurn: (turnId: AgentTurnId) => Effect.Effect<void, ProtocolHostNotLiveError>;
  /**
   * Ask a person something for a tool of Mend's: an ordinary waiting request of the turn that runs,
   * so it shows and is answered wherever the agent's own questions are. Null when no turn of the
   * session runs in a conversation here (its agent is in a terminal, or its turn ended).
   */
  readonly askPerson: (sessionId: SessionId, ask: MendAsk) => Effect.Effect<AgentRequest | null>;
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
}

/**
 * A conversation's turns and what is said into them: queued on the process that runs it (or the
 * conversation, between processes), dispatched by the host, steered, interrupted and answered.
 */
export class ProtocolTurns extends Context.Service<ProtocolTurns, ProtocolTurnsShape>()(
  "@mend/sessions/protocol-host/ProtocolTurns",
) {
  static readonly make: Effect.Effect<
    ProtocolTurnsShape,
    never,
    | ConversationTurnsRepo
    | ConversationDispatchRepo
    | ConversationSteersRepo
    | ConversationRequestsRepo
    | ConversationAdmissionsRepo
    | SessionProcessesRepo
    | Scope.Scope
    | HostedProcesses
    | ProtocolTurnDispatch
  > = Effect.gen(function* () {
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationDispatch = yield* ConversationDispatchRepo;
    const conversationSteers = yield* ConversationSteersRepo;
    const conversationRequests = yield* ConversationRequestsRepo;
    const conversationAdmissions = yield* ConversationAdmissionsRepo;
    const processes = yield* SessionProcessesRepo;
    const scope = yield* Effect.scope;
    const { hosted, handingOver, takeQueuedTurns } = yield* HostedProcesses;
    const { dispatchNext, dispatchJoined } = yield* ProtocolTurnDispatch;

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

    const submitTurn = Effect.fn("ProtocolTurns.submitTurn")(function* (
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
        // Answered as it stands, so the failure goes no further than this log.
        yield* Effect.logWarning(
          "protocol host: a turn's dispatch failed after another dispatch took it",
        ).pipe(Effect.annotateLogs({ turnId: turn.id, ...failureDetail(dispatched.cause) }));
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
      waitingFor: WaitingTurnLaunch,
    ) {
      const admitted = yield* conversationAdmissions.admitTurnMessage(
        input,
        null,
        reason,
        waitingFor,
      );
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
      waitingFor: WaitingTurnLaunch | null = null,
    ) {
      const place = yield* placeTurn(input.sessionId);
      if (place === null && waitingFor !== null)
        return yield* waitForStart(input, reason, waitingFor);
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
        Effect.annotateLogs({ turnId: turn.id, ...failureDetail(dispatched.cause) }),
      );
      // Withdrawn, the receipt says not sent. Otherwise another dispatch took the turn, and the
      // receipt says what became of it: never a failure the sender would send again.
      yield* withdraw;
      return yield* receipt;
    });

    const sendMessage = Effect.fn("ProtocolTurns.sendMessage")(function* (
      input: SendMessageInput,
      choice: MessageChoice,
      waitingFor: WaitingTurnLaunch | null = null,
    ) {
      const steered =
        choice._tag === "Steer"
          ? steerMessage(input, choice.turnId).pipe(
              Effect.catchTags({
                AgentTurnNotFoundError: () =>
                  sendTurnMessage(input, "no-own-running-turn", waitingFor),
                TurnSteerForbiddenError: () =>
                  sendTurnMessage(input, "no-own-running-turn", waitingFor),
              }),
            )
          : sendTurnMessage(input, choice.reason, waitingFor);
      return yield* steered.pipe(
        Effect.catchTag("SessionStoppingError", () =>
          Effect.fail(new ProtocolHostNotLiveError({ processId: input.sessionId })),
        ),
      );
    });

    const interruptTurn = Effect.fn("ProtocolTurns.interruptTurn")(function* (turnId: AgentTurnId) {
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
        const turn = yield* conversationTurns.byTurnId(turnId).pipe(Effect.orDie);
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

    const askPerson = Effect.fn("ProtocolTurns.askPerson")(function* (
      sessionId: SessionId,
      ask: MendAsk,
    ) {
      const turns = yield* conversationTurns.openTurns(sessionId);
      const turn = turns.find((each) => each.status === "running" && hosted.has(each.processId));
      const entry = turn === undefined ? undefined : hosted.get(turn.processId);
      if (turn === undefined || entry === undefined) return null;
      const request = yield* conversationRequests.openRequest({
        sessionId,
        processId: turn.processId,
        turnId: turn.id,
        kind: "user-input",
        providerRequestId: `${MEND_ASK_PREFIX}${turn.id}:${ask.key}`,
        providerItemId: null,
        providerTurnId: turn.providerTurnId ?? turn.id,
        title: ask.title,
        detail: ask.detail,
        questions: ask.questions,
      });
      // Asked again after it was answered: the row keeps its answer, and nothing waits.
      if (request.status !== "pending") return request;
      yield* entry.hooks.onRequestChanged(sessionId);
      yield* entry.live({ type: "approval.requested", request });
      return request;
    });

    const respondRequest = Effect.fn("ProtocolTurns.respondRequest")(function* (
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
      const sendResponse = askedByMend(request)
        ? Effect.void
        : "decision" in response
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
            const turn = yield* conversationTurns.byTurnId(request.turnId).pipe(Effect.orDie);
            if (turn !== null && turn.status !== "running" && turn.status !== "queued") {
              yield* conversationDispatch.cancelOpenForTurn(request.turnId);
            }
            yield* entry.hooks.onRequestChanged(request.sessionId);
          }),
        ),
      );
      const resolved = yield* conversationRequests.completeRequestResponse(request.id);
      yield* entry.hooks.onRequestChanged(request.sessionId);
      // A harness says itself that its request was answered; nobody else says it of Mend's own.
      if (askedByMend(request))
        yield* entry.live({
          type: "approval.resolved",
          processId: request.processId,
          providerRequestId: request.providerRequestId,
          disposition: "answered",
        });
      return resolved;
    });

    return ProtocolTurns.of({
      submitTurn,
      sendMessage,
      steerTurn,
      interruptTurn,
      askPerson,
      respondRequest,
    });
  });

  /** The turns with the session scope registry left open, over the host's own parts. */
  static readonly layerNoDeps: Layer.Layer<
    ProtocolTurns,
    never,
    ProtocolHostRequirements | SessionScopeRegistry
  > = memoizedLayer(() =>
    Layer.effect(this, this.make).pipe(Layer.provide(ProtocolHostInternalsLayer)),
  );

  /** The registry is the engine's too: within one graph both provide this const, and share it. */
  static readonly layer: Layer.Layer<ProtocolTurns, never, ProtocolHostRequirements> =
    memoizedLayer(() => this.layerNoDeps.pipe(Layer.provide(SessionScopeRegistry.layer)));
}
