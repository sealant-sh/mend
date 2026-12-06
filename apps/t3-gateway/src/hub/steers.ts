import { randomUUID } from "node:crypto";

import { AuthSessionId, type OrchestrationMessageContext } from "@mend/t3-contracts";
import { logFailure } from "@mend/telemetry";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { turnInputOf } from "../images.ts";
import { MendUnavailable } from "../mend-client.ts";
import { turnSelectionOfOptions } from "../model-options.ts";
import * as Queueing from "../queue.ts";
import { threadModelOptionsOf } from "../shell.ts";
import type { BearerSession } from "../state.ts";
import * as Steering from "../steering.ts";
import type { HubBase, HubHooks } from "./context.ts";
import { type ThreadCommandFailure, ThreadCommandRefused } from "./errors.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptQueues } from "./kept-queues.ts";
import { ANSWERED } from "./model.ts";
import type { PublishAll } from "./publish-all.ts";
import type { QueueKeeping } from "./queue-keeping.ts";
import { refused, STOPPED_BEFORE_SENT, answerOf } from "./refusals.ts";
import type { ThreadSources } from "./thread-sources.ts";
import type { TurnDelivery } from "./turn-delivery.ts";

/**
 * Steering a running turn (`steering.ts`): a claim on a message, kept before its worker starts, the
 * worker that delivers it, and what each read of the session settles.
 */
export const makeSteers = (
  h: HubBase &
    KeptQueues &
    KeptChoices &
    HubState &
    ThreadSources &
    PublishAll &
    QueueKeeping &
    TurnDelivery,
) => {
  const {
    cells,
    archived,
    changeKept,
    conversations,
    holdDispatchUntilLaterRead,
    hubScope,
    invocationOf,
    keepSentImages,
    keepUntilKept,
    locked,
    mend,
    nativeHistories,
    placeImages,
    publishAll,
    queueOf,
    queues,
    releaseOnLaterRead,
    requestRefresh,
    sentChange,
    sentSteers,
    sourceOf,
    steerWorkers,
    timings,
    tokens,
    authState,
  } = h;
  const currentSteer = (sessionId: string, clientSteerId: string) =>
    queueOf(sessionId).steers.find((record) => record.clientSteerId === clientSteerId);
  const tokenOfSender = (sender: string): Effect.Effect<string | null> =>
    authState.findSessionById(AuthSessionId.make(sender)).pipe(
      Effect.map((found) =>
        Option.isSome(found) && found.value.revokedAt === null ? found.value.deviceToken : null,
      ),
      Effect.orElseSucceed(() => null),
    );
  /** Claim → how many requests wait on its outcome: a refusal hands one of them the draft. */
  const steerCallers = new Map<string, number>();
  /** Claim → the read generation after which a read checks its unconfirmed POST. */
  const steerCheckedAfter = new Map<string, number>();
  /**
   * What `steerStep` chose for one steer, and how to carry it out on its queue. The words a step
   * puts back in the queue go as their sender: a promotion as whoever queued it, a composer
   * message with the caller's own token when there is one.
   */
  const stepSteer = (
    sessionId: string,
    clientSteerId: string,
    event: Steering.SteerEvent,
    token: string | null = null,
  ) =>
    Effect.gen(function* () {
      const record = currentSteer(sessionId, clientSteerId);
      if (record === undefined) return null;
      const step = Steering.steerStep(record, event, {
        sessionId,
        turns: conversations.get(sessionId)?.turns ?? [],
        caller: (steerCallers.get(clientSteerId) ?? 0) > 0,
      });
      const requeueToken =
        step.kind === "settled" && step.requeue
          ? record.promotion === null && token !== null
            ? token
            : yield* tokenOfSender(record.promotion?.entry.sender ?? record.sender)
          : null;
      const carry = (queue: Queueing.ThreadQueue): boolean => {
        switch (step.kind) {
          case "unchanged":
            return false;
          case "changed":
          case "post":
            queue.steers = queue.steers.map((candidate) =>
              candidate.clientSteerId === clientSteerId ? step.record : candidate,
            );
            return true;
          case "settled":
            queue.steers = queue.steers.filter(
              (candidate) => candidate.clientSteerId !== clientSteerId,
            );
            if (step.kept !== null) sentChange(sessionId, clientSteerId, step.kept);
            if (step.requeue) Queueing.requeueSteer(queue, record, requeueToken);
            return true;
        }
      };
      return { record, step, carry };
    });
  /** Carries a step out in memory and writes it until kept: Mend's answer is never undone. */
  const carryOutSteer = (
    sessionId: string,
    stepped: Effect.Success<ReturnType<typeof stepSteer>>,
  ) =>
    stepped !== null && stepped.carry(queueOf(sessionId)) ? keepUntilKept(sessionId) : Effect.void;
  const stopKept = (sessionId: string, clientSteerId: string, reason: string) =>
    locked(
      Effect.gen(function* () {
        const stepped = yield* stepSteer(sessionId, clientSteerId, { kind: "stopped", reason });
        yield* carryOutSteer(sessionId, stepped);
      }),
    );
  /** A request waiting on a claim's outcome; while it waits, a refusal can hand it the draft. */
  const awaitSteer = (
    clientSteerId: string,
    done: Deferred.Deferred<number, ThreadCommandFailure>,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(() =>
        steerCallers.set(clientSteerId, (steerCallers.get(clientSteerId) ?? 0) + 1),
      ),
      () => Deferred.await(done),
      () =>
        Effect.sync(() => {
          const left = (steerCallers.get(clientSteerId) ?? 1) - 1;
          if (left > 0) steerCallers.set(clientSteerId, left);
          else steerCallers.delete(clientSteerId);
        }),
    );
  /**
   * A request for a message that is already a steer: it waits for the claim's outcome while one
   * is on its way, is refused for one that failed, taking its words back when Mend cannot hold
   * them, and is otherwise answered as sent.
   */
  const replaySteer = (
    sessionId: string,
    steer: { readonly clientSteerId: string } & (
      | { readonly kind: "working" }
      | { readonly kind: "settled"; readonly outcome: Steering.SteerOutcome }
    ),
  ) =>
    Effect.gen(function* () {
      const running = steerWorkers.get(steer.clientSteerId);
      if (running !== undefined)
        return { kind: "wait" as const, clientSteerId: steer.clientSteerId, done: running.done };
      if (steer.kind === "settled" && steer.outcome.kind === "failed") {
        if (!steer.outcome.uncertain) {
          sentChange(sessionId, steer.clientSteerId, null);
          yield* keepUntilKept(sessionId);
          yield* publishAll;
        }
        return yield* refused(steer.outcome.reason);
      }
      return ANSWERED;
    });
  /** The steer a message id names, on its way or settled; one whose words went back is none. */
  const steerOfMessage = (sessionId: string, messageId: string) => {
    const working = queueOf(sessionId).steers.find((record) => record.messageId === messageId);
    if (working !== undefined) return { ...working, kind: "working" as const };
    const settled = Array.from(sentSteers.get(sessionId)?.values() ?? []).find(
      (steer) => steer.messageId === messageId && steer.outcome.kind !== "returned",
    );
    return settled === undefined ? undefined : { ...settled, kind: "settled" as const };
  };
  const deliverSteer = (
    sessionId: string,
    clientSteerId: string,
    token: string,
    done: Deferred.Deferred<number, ThreadCommandFailure>,
  ): Effect.Effect<number, ThreadCommandFailure> =>
    Effect.gen(function* () {
      const claimed = currentSteer(sessionId, clientSteerId);
      if (claimed === undefined) return yield* refused(STOPPED_BEFORE_SENT);
      let posting = claimed;
      if (claimed.phase.kind === "preparing") {
        // A durable prepare can resume before optional projection history loads after restart.
        const current =
          nativeHistories.get(sessionId)?.view ??
          (yield* mend
            .nativeHistory(token, sessionId)
            .pipe(Effect.catch(() => Effect.succeed(null))));
        if (
          claimed.historyPosition == null ||
          current == null ||
          current.fence != null ||
          current.position?.historyRevision !== claimed.historyPosition.historyRevision ||
          current.position.worktreeEpoch !== claimed.historyPosition.worktreeEpoch
        )
          return yield* refused(Queueing.HISTORY_HELD);
        const prepared = yield* Effect.gen(function* () {
          const text = yield* invocationOf(sessionId, {
            text: claimed.text,
            context: claimed.context,
            token,
          });
          const placed = yield* placeImages(sessionId, { imageIds: claimed.imageIds, token });
          return {
            input: turnInputOf(text, placed),
            images: placed.map(({ imageId, path }) => ({ imageId, path })),
            processId: sourceOf(sessionId)?.agent.id ?? null,
          };
        }).pipe(Effect.result);
        if (prepared._tag === "Failure") return yield* refused(prepared.failure.message);
        const frozen = yield* locked(
          Effect.gen(function* () {
            if (archived.has(sessionId))
              return yield* refused("The thread was archived before the message was sent.");
            const stepped = yield* stepSteer(sessionId, clientSteerId, {
              kind: "prepared",
              ...prepared.success,
            });
            if (stepped?.step.kind !== "post") return null;
            yield* keepSentImages(stepped.record.messageId, prepared.success.images);
            // Kept before it is posted: a restart must POST these exact bytes, or nothing.
            yield* changeKept(sessionId, stepped.carry);
            return stepped.step.record;
          }),
        );
        if (frozen === null) return yield* refused(STOPPED_BEFORE_SENT);
        posting = frozen;
      }
      if (posting.phase.kind !== "posting") return cells.sequence;
      const answer = yield* mend
        .steerTurn(token, posting.targetTurnId, {
          input: posting.phase.input,
          clientSteerId,
          ...(posting.historyPosition == null ? {} : { historyPosition: posting.historyPosition }),
          ...(posting.selection == null ? {} : { selection: posting.selection }),
        })
        .pipe(
          Effect.timeoutOrElse({
            duration: "30 seconds",
            orElse: () =>
              Effect.fail(
                new MendUnavailable({
                  operation: "POST /api/turns/:id/steer",
                  status: null,
                  cause: null,
                }),
              ),
          }),
          Effect.result,
        );
      const left = yield* locked(
        Effect.gen(function* () {
          const stepped = yield* stepSteer(
            sessionId,
            clientSteerId,
            { kind: "answered", answer: answerOf(answer) },
            token,
          );
          yield* carryOutSteer(sessionId, stepped);
          const now = currentSteer(sessionId, clientSteerId);
          if (now !== undefined) holdDispatchUntilLaterRead(sessionId);
          yield* publishAll;
          const refusal = stepped?.step.kind === "settled" ? stepped.step.refusal : null;
          if (refusal === null) yield* Deferred.succeed(done, cells.sequence);
          else
            yield* Deferred.fail(
              done,
              answer._tag === "Failure" && answer.failure._tag === "MendDeviceRefused"
                ? answer.failure
                : new ThreadCommandRefused({ reason: refusal, authorization: false }),
            );
          return now;
        }),
      );
      if (left?.phase.kind === "posting") {
        // Its answer settled nothing: a read after this wait decides whether it goes again.
        yield* Effect.sleep(
          Math.min(timings.retryMaxMs, timings.retryBaseMs * 2 ** (left.phase.unconfirmed - 1)),
        );
        yield* locked(
          Effect.sync(() => {
            steerCheckedAfter.set(clientSteerId, cells.readGeneration);
            if (steerWorkers.get(clientSteerId)?.done === done) steerWorkers.delete(clientSteerId);
          }),
        );
      }
      yield* requestRefresh(`conversation:${sessionId}`);
      return cells.sequence;
    });
  const startSteerWorker = (sessionId: string, clientSteerId: string, token: string) =>
    Effect.gen(function* () {
      const done = yield* Deferred.make<number, ThreadCommandFailure>();
      const claim: { readonly done: typeof done; fiber: Fiber.Fiber<unknown> | null } = {
        done,
        fiber: null,
      };
      steerWorkers.set(clientSteerId, claim);
      claim.fiber = yield* Effect.forkIn(
        deliverSteer(sessionId, clientSteerId, token, done).pipe(
          Effect.catch((error) =>
            stopKept(sessionId, clientSteerId, error.message).pipe(
              Effect.andThen(Effect.fail(error)),
            ),
          ),
          // A refusal is kept on the steer above; anything else is a bug, and a worker resumed by
          // a read has nobody awaiting `done` to see it.
          logFailure("t3 gateway: a steer's delivery stopped unexpectedly", { clientSteerId }),
          Effect.onExit((exit) =>
            locked(
              Effect.gen(function* () {
                if (steerWorkers.get(clientSteerId) === claim) steerWorkers.delete(clientSteerId);
                if (!Exit.hasInterrupts(exit)) yield* publishAll;
                yield* Deferred.done(done, exit);
              }),
            ),
          ),
          Effect.exit,
          Effect.interruptible,
        ),
        hubScope,
      );
      return done;
    });
  /** What a read of a session hands its steers (installed as `HubHooks.steersRead`). */
  const steersRead: HubHooks["steersRead"] = (sessionId, generation) =>
    Effect.gen(function* () {
      releaseOnLaterRead(sessionId, generation);
      for (const record of queues.get(sessionId)?.steers ?? []) {
        const checked =
          !steerWorkers.has(record.clientSteerId) &&
          generation > (steerCheckedAfter.get(record.clientSteerId) ?? -1);
        const stepped = yield* stepSteer(sessionId, record.clientSteerId, {
          kind: "read",
          checked,
        });
        yield* carryOutSteer(sessionId, stepped);
        if (stepped?.step.kind !== "post") continue;
        const token = yield* tokenOfSender(record.sender);
        if (token === null || tokens.isRefused(token))
          yield* carryOutSteer(
            sessionId,
            yield* stepSteer(sessionId, record.clientSteerId, {
              kind: "stopped",
              reason: Queueing.SENDER_GONE,
            }),
          );
        else yield* startSteerWorker(sessionId, record.clientSteerId, token);
      }
    });
  /** A claim on a message for the target's turn: kept before its worker starts. */
  const claimSteer = (
    threadId: string,
    session: BearerSession,
    delivery: Extract<Steering.Delivery, { readonly kind: "steer" }>,
    words: {
      readonly messageId: string;
      readonly text: string;
      readonly context?: OrchestrationMessageContext | undefined;
      readonly imageIds: ReadonlyArray<string>;
    },
    queued: Queueing.QueueEntry | null,
  ) =>
    Effect.gen(function* () {
      const queue = queueOf(threadId);
      const stored = queued === null ? undefined : Queueing.storedEntryOf(queued);
      const source = sourceOf(threadId);
      const position =
        queued === null ? nativeHistories.get(threadId)?.view?.position : queued.post?.position;
      if (
        position == null ||
        nativeHistories.get(threadId)?.view?.fence != null ||
        queued?.post?.uncertain
      )
        return yield* refused(Queueing.HISTORY_HELD);
      const record: Steering.SteerRecord = {
        historyPosition: position,
        clientSteerId: randomUUID(),
        messageId: words.messageId,
        runId: queued?.runId ?? `t3-run:${randomUUID()}`,
        selection:
          queued === null
            ? source === null
              ? null
              : turnSelectionOfOptions(threadModelOptionsOf(source))
            : queued.selection,
        targetTurnId: delivery.target.id,
        targetRunId: delivery.targetRunId,
        text: words.text,
        context: words.context,
        imageIds: words.imageIds,
        requestedAt: queued?.requestedAt ?? DateTime.formatIso(yield* DateTime.now),
        sender: session.sessionId,
        author: session.mendUser.id,
        intent: queued === null ? "steer" : "promoted_queued_to_steer",
        promotion:
          stored === undefined || queued === null
            ? null
            : {
                entry: { ...stored, workspacePreparation: null },
                successors: Queueing.promotionSuccessors(queue, queued.runId),
              },
        phase: { kind: "preparing" },
      };
      yield* changeKept(threadId, (changed) => {
        changed.entries = changed.entries.filter((entry) => entry !== queued);
        changed.steers = [...changed.steers, record];
        return true;
      });
      const done = yield* startSteerWorker(threadId, record.clientSteerId, session.deviceToken);
      yield* publishAll;
      return { kind: "wait" as const, clientSteerId: record.clientSteerId, done };
    });
  return {
    awaitSteer,
    carryOutSteer,
    claimSteer,
    replaySteer,
    startSteerWorker,
    steerOfMessage,
    steersRead,
    stepSteer,
    tokenOfSender,
  };
};

export type Steers = ReturnType<typeof makeSteers>;
