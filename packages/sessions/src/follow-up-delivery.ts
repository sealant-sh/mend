import {
  ConversationTurnsRepo,
  FollowUpsRepo,
  type FollowUpDeliveryAttempt,
  ReviewCommentsRepo,
  ReviewSlicesRepo,
  WorktreeChangesRepo,
  SessionProcessesRepo,
  SessionsRepo,
} from "@mend/db";
import type { CheckpointId, ReviewCommentId, ReviewSliceId, SessionId } from "@mend/domain";
import {
  type DiffDigest,
  type FollowUp,
  FOLLOW_UP_INSTRUCTION_MAX,
  isLiveAgentProcess,
  noReviewFollowUpLine,
  takesReviewFollowUp,
} from "@mend/domain/workbench";
import { logFailure } from "@mend/telemetry";
import { Clock, Duration, Effect, Layer, Option, Result, Schema } from "effect";
import * as Context from "effect/Context";

import { LaunchActions, type LaunchActionsShape } from "./engine/actions/launch-actions.ts";
import { SessionNotLiveError } from "./engine/errors.ts";
import { isAgentLive } from "./engine/refusals.ts";

export interface DeliverFollowUpInput {
  readonly sessionId: SessionId;
  readonly reviewSliceId: ReviewSliceId;
  readonly checkpointAId: CheckpointId;
  readonly checkpointBId: CheckpointId;
  readonly diffDigest: DiffDigest;
  readonly commentIds: ReadonlyArray<ReviewCommentId>;
  readonly instruction: string;
  readonly idempotencyKey: string;
  /**
   * Who sent the review comments. The follow-up turn is recorded as theirs, so automatic landing
   * (docs/adr/0007-landing.md) lands it only when that is the change's owner.
   */
  readonly author: string | null;
}

export class FollowUpDeliveryInputError extends Schema.TaggedError<FollowUpDeliveryInputError>()(
  "FollowUpDeliveryInputError",
  { message: Schema.String },
) {}

export class FollowUpLauncher extends Context.Service<
  FollowUpLauncher,
  {
    readonly launch: LaunchActionsShape["launchFollowUp"];
  }
>()("@mend/sessions/FollowUpLauncher") {
  static readonly layer: Layer.Layer<FollowUpLauncher, never, LaunchActions> = Layer.effect(
    FollowUpLauncher,
    Effect.gen(function* () {
      const launchActions = yield* LaunchActions;
      return { launch: launchActions.launchFollowUp };
    }),
  );
}

export class FollowUpDelivery extends Context.Service<
  FollowUpDelivery,
  {
    readonly deliver: (
      input: DeliverFollowUpInput,
    ) => Effect.Effect<FollowUp, FollowUpDeliveryInputError>;
  }
>()("@mend/sessions/FollowUpDelivery") {
  static readonly layer: Layer.Layer<
    FollowUpDelivery,
    never,
    | FollowUpsRepo
    | ReviewCommentsRepo
    | ReviewSlicesRepo
    | WorktreeChangesRepo
    | FollowUpLauncher
    | SessionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = Layer.effect(
    FollowUpDelivery,
    Effect.gen(function* () {
      const conversations = yield* ConversationTurnsRepo;
      const followUps = yield* FollowUpsRepo;
      const comments = yield* ReviewCommentsRepo;
      const slices = yield* ReviewSlicesRepo;
      const changes = yield* WorktreeChangesRepo;
      const processes = yield* SessionProcessesRepo;
      const sessions = yield* SessionsRepo;
      const launcher = yield* FollowUpLauncher;

      const missingFollowUp = (sessionId: SessionId) =>
        new FollowUpDeliveryInputError({
          message: `The follow-up for session ${sessionId} no longer exists.`,
        });

      const finalizeCorrelated = Effect.fnUntraced(function* (followUp: FollowUp) {
        const correlated = yield* processes.byLaunchCorrelation(`follow-up:${followUp.id}`);
        if (correlated === null || correlated.sealantRunId === null) return null;
        const delivered = yield* followUps.reconcileDelivered(
          followUp.id,
          correlated.id,
          correlated.sealantRunId,
        );
        yield* comments.markSelectedSent(followUp.commentIds, followUp.sessionId);
        return delivered;
      });

      const finishLaunch = Effect.fnUntraced(function* (
        claimed: FollowUp,
        attemptId: string,
        launchResult: Result.Result<unknown, unknown>,
      ) {
        return yield* followUps.withSessionLock(
          claimed.sessionId,
          Effect.gen(function* () {
            const current = yield* followUps.byId(claimed.id);
            if (current === null) return yield* missingFollowUp(claimed.sessionId);
            const delivered = yield* finalizeCorrelated(current);
            if (delivered !== null) return delivered;
            if (Result.isSuccess(launchResult)) {
              const turn = yield* conversations.byLaunchCorrelation(
                current.sessionId,
                `follow-up:${current.id}`,
              );
              const correlatedProcess =
                turn === null ? null : yield* processes.byId(turn.processId);
              if (correlatedProcess !== null && correlatedProcess.sealantRunId !== null) {
                const reconciled = yield* followUps.reconcileDelivered(
                  current.id,
                  correlatedProcess.id,
                  correlatedProcess.sealantRunId,
                );
                yield* comments.markSelectedSent(current.commentIds, current.sessionId);
                return reconciled;
              }
            }
            if (current.status !== "delivering") return current;
            const currentAttempt = yield* followUps.attemptForFollowUp(current.id);
            if (currentAttempt?.attemptId !== attemptId) return current;

            let outcome:
              | { readonly status: "pending" }
              | { readonly status: "delivery_failed"; readonly message: string };
            if (Result.isFailure(launchResult)) {
              outcome = isAgentLive(launchResult.failure)
                ? { status: "pending" }
                : {
                    status: "delivery_failed",
                    message: errorMessage(launchResult.failure),
                  };
            } else {
              outcome = {
                status: "delivery_failed",
                message:
                  "The platform accepted the process, but Mend could not recover its membership. Retry with the same key.",
              };
            }
            const released = yield* followUps.releaseClaim(current.id, attemptId, outcome);
            return released ?? (yield* followUps.byId(current.id)) ?? current;
          }),
        );
      });

      const prepare = Effect.fnUntraced(function* (
        input: DeliverFollowUpInput,
      ): Effect.fn.Return<DeliveryDecision, FollowUpDeliveryInputError> {
        return yield* followUps.withSessionLock(
          input.sessionId,
          Effect.gen(function* () {
            const session = yield* sessions.byId(input.sessionId).pipe(
              Effect.mapError(
                () =>
                  new FollowUpDeliveryInputError({
                    message: `Session ${input.sessionId} was not found.`,
                  }),
              ),
            );
            // Refused before anything is recorded: no follow-up waits on a launch that cannot start.
            if (!takesReviewFollowUp(session.harness)) {
              return yield* new FollowUpDeliveryInputError({
                message: noReviewFollowUpLine(session.harness),
              });
            }
            const change = yield* changes.bySession(input.sessionId);
            if (change === null) {
              return yield* new FollowUpDeliveryInputError({
                message: "The session has no change to receive Review feedback.",
              });
            }
            const slice = yield* slices.byId(input.reviewSliceId);
            if (
              slice === null ||
              slice.changeId !== change.id ||
              slice.checkpointAId !== input.checkpointAId ||
              slice.checkpointBId !== input.checkpointBId ||
              slice.diffDigest !== input.diffDigest
            ) {
              return yield* new FollowUpDeliveryInputError({
                message: "The follow-up Review inputs do not match one immutable Review slice.",
              });
            }

            const existing = yield* followUps.byIdempotencyKey(
              input.sessionId,
              input.idempotencyKey,
            );
            if (existing !== null && !matchesInput(existing, input)) {
              return yield* new FollowUpDeliveryInputError({
                message:
                  "This follow-up idempotency key was already used for different Review input.",
              });
            }

            if (existing !== null) {
              const delivered = yield* finalizeCorrelated(existing);
              if (delivered !== null) return returnDecision(delivered);
              if (existing.status === "delivered") {
                yield* comments.markSelectedSent(existing.commentIds, input.sessionId);
                return returnDecision(existing);
              }
              if (existing.status === "superseded") {
                return yield* new FollowUpDeliveryInputError({
                  message: "This follow-up was superseded by a newer Review bundle.",
                });
              }
              if (existing.status === "delivering") {
                const attempt = yield* followUps.attemptForFollowUp(existing.id);
                if (
                  attempt === null ||
                  attempt.attemptId === null ||
                  attempt.leaseExpiresAt === null
                ) {
                  return returnDecision(yield* followUps.markPending(existing.id));
                }
                const now = yield* Clock.currentTimeMillis;
                if (attempt.leaseExpiresAt.getTime() > now) return returnDecision(existing);
                const failed = yield* followUps.releaseClaim(existing.id, attempt.attemptId, {
                  status: "delivery_failed",
                  message:
                    "Delivery was interrupted before process membership was recorded. Retry with the same key.",
                });
                return returnDecision(failed ?? existing);
              }
            }

            // A reply goes with the next follow-up like any comment.
            // One message carries the comments on every repository of the worktree.
            const across = yield* changes.acrossWorktree(change.worktreeId);
            const changeComments = (yield* Effect.forEach(across, (each) =>
              Effect.gen(function* () {
                return [
                  ...(yield* comments.listForChange(each.change.id)),
                  ...(yield* comments.listReplies(each.change.id)),
                ];
              }),
            )).flat();
            const selected = new Set(input.commentIds);
            const selectedComments = changeComments.filter((comment) => selected.has(comment.id));
            if (
              selectedComments.length !== input.commentIds.length ||
              selectedComments.some(
                (comment) => comment.state !== "open" || comment.sentToSessionId !== null,
              )
            ) {
              return yield* new FollowUpDeliveryInputError({
                message:
                  "Every selected comment must still be open, unsent, and belong to this change.",
              });
            }

            const followUp =
              existing ??
              (yield* followUps.createOrGet({
                sessionId: input.sessionId,
                changeId: change.id,
                reviewSliceId: input.reviewSliceId,
                checkpointAId: input.checkpointAId,
                checkpointBId: input.checkpointBId,
                diffDigest: input.diffDigest,
                commentIds: input.commentIds,
                instruction: input.instruction,
                idempotencyKey: input.idempotencyKey,
                requestedBy: input.author,
              }));

            const sessionProcesses = yield* processes.listForSession(input.sessionId);
            const hasLiveAgent = sessionProcesses.some(isLiveAgentProcess);
            const liveProtocol = sessionProcesses.find(
              (process) => process.kind === "agent-protocol" && isLiveAgentProcess(process),
            );
            const observedActive =
              session.settledAt === null && ACTIVE_SESSION_STATUSES.has(session.status);
            if ((hasLiveAgent || observedActive) && liveProtocol === undefined) {
              const pending =
                followUp.status === "pending"
                  ? followUp
                  : yield* followUps.markPending(followUp.id);
              return returnDecision(pending);
            }

            const inProgress = yield* followUps.deliveringForSession(input.sessionId);
            if (inProgress !== null && inProgress.followUp.id !== followUp.id) {
              const recovered = yield* finalizeCorrelated(inProgress.followUp);
              if (recovered === null) {
                const now = yield* Clock.currentTimeMillis;
                const leaseActive =
                  inProgress.leaseExpiresAt !== null && inProgress.leaseExpiresAt.getTime() > now;
                if (inProgress.attemptId !== null && leaseActive) {
                  const pending =
                    followUp.status === "pending"
                      ? followUp
                      : yield* followUps.markPending(followUp.id);
                  return returnDecision(pending);
                }
                if (inProgress.attemptId === null) {
                  yield* followUps.markPending(inProgress.followUp.id);
                } else {
                  yield* followUps.releaseClaim(inProgress.followUp.id, inProgress.attemptId, {
                    status: "delivery_failed",
                    message:
                      "Delivery was interrupted before process membership was recorded. Retry with the same key.",
                  });
                }
              }
            }

            const now = yield* Clock.currentTimeMillis;
            const claimed = yield* followUps.claimDelivery(
              followUp.id,
              crypto.randomUUID(),
              new Date(now + Duration.toMillis(DELIVERY_LEASE_DURATION)),
            );
            if (claimed === null) {
              const current = yield* followUps.byId(followUp.id);
              return returnDecision(current ?? followUp);
            }
            return launchDecision(claimed);
          }),
        );
      });

      const deliver = Effect.fn("FollowUpDelivery.deliver")(function* (
        input: DeliverFollowUpInput,
      ) {
        const key = input.idempotencyKey.trim();
        const instruction = input.instruction;
        if (key === "" || key.length > 200) {
          return yield* new FollowUpDeliveryInputError({
            message: "Follow-up idempotency keys must contain between 1 and 200 characters.",
          });
        }
        if (instruction.trim() === "" || instruction.length > FOLLOW_UP_INSTRUCTION_MAX) {
          return yield* new FollowUpDeliveryInputError({
            message: `Follow-up instructions must contain between 1 and ${FOLLOW_UP_INSTRUCTION_MAX} characters.`,
          });
        }
        if (
          input.commentIds.length === 0 ||
          new Set(input.commentIds).size !== input.commentIds.length
        ) {
          return yield* new FollowUpDeliveryInputError({
            message: "Select at least one Review comment, without duplicates.",
          });
        }

        const normalizedInput = { ...input, instruction, idempotencyKey: key };
        const decision = yield* prepare(normalizedInput);
        if (decision.kind === "return") return decision.followUp;

        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const heartbeat = Effect.gen(function* () {
              for (;;) {
                yield* Effect.sleep(DELIVERY_HEARTBEAT_INTERVAL);
                const now = yield* Clock.currentTimeMillis;
                const renewed = yield* followUps
                  .renewClaim(
                    decision.followUp.id,
                    decision.attemptId,
                    new Date(now + Duration.toMillis(DELIVERY_LEASE_DURATION)),
                  )
                  .pipe(
                    Effect.map(Option.some),
                    Effect.catchTag("FollowUpLeaseRenewError", (error) =>
                      Effect.logWarning("follow-up delivery: lease heartbeat failed").pipe(
                        Effect.annotateLogs({
                          followUpId: decision.followUp.id,
                          cause: String(error.cause),
                        }),
                        Effect.as(Option.none<boolean>()),
                      ),
                    ),
                  );
                if (Option.isSome(renewed) && !renewed.value) return;
              }
            });
            const launched = yield* Effect.scoped(
              Effect.gen(function* () {
                // A heartbeat that dies (a bug, a failure the renew does not type) stops renewing
                // the claim while the launch goes on: say so as an error, never silently, since
                // another delivery may take the follow-up once the lease runs out.
                yield* heartbeat.pipe(
                  logFailure("follow-up delivery: the lease heartbeat died", {
                    followUpId: decision.followUp.id,
                  }),
                  Effect.interruptible,
                  Effect.forkScoped,
                );
                return yield* launcher
                  .launch(input.sessionId, instruction, decision.correlationId, input.author)
                  .pipe(Effect.result);
              }),
            );
            return yield* finishLaunch(decision.followUp, decision.attemptId, launched);
          }),
        );
      });

      return { deliver };
    }),
  );
}

const DELIVERY_LEASE_DURATION = Duration.seconds(30);
const DELIVERY_HEARTBEAT_INTERVAL = Duration.seconds(10);
/**
 * Row statuses that mean "an agent is live" even before a process row exists: a launch in
 * flight, a run attached without a process. `idle` is NOT here — shells or Services holding the
 * workspace do not block a follow-up; the fold over processes says whether an agent is live.
 */
const ACTIVE_SESSION_STATUSES = new Set(["starting", "running", "waiting"]);

const sameIds = (left: ReadonlyArray<ReviewCommentId>, right: ReadonlyArray<ReviewCommentId>) =>
  left.length === right.length && left.every((id) => right.includes(id));

const matchesInput = (followUp: FollowUp, input: DeliverFollowUpInput): boolean =>
  followUp.reviewSliceId === input.reviewSliceId &&
  followUp.checkpointAId === input.checkpointAId &&
  followUp.checkpointBId === input.checkpointBId &&
  followUp.diffDigest === input.diffDigest &&
  followUp.instruction === input.instruction &&
  sameIds(followUp.commentIds, input.commentIds);

const errorMessage = (error: unknown): string => {
  if (error instanceof SessionNotLiveError) {
    return "The session needs a live retained workspace before this follow-up can launch.";
  }
  if (error instanceof Error && error.message.trim() !== "") return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = String(error.message);
    if (message.trim() !== "") return message;
  }
  if (typeof error === "object" && error !== null && "_tag" in error) {
    return String(error["_tag"]);
  }
  return String(error);
};

type DeliveryDecision =
  | { readonly kind: "return"; readonly followUp: FollowUp }
  | {
      readonly kind: "launch";
      readonly followUp: FollowUp;
      readonly attemptId: string;
      readonly correlationId: string;
    };

const returnDecision = (followUp: FollowUp): DeliveryDecision => ({ kind: "return", followUp });

const launchDecision = (attempt: FollowUpDeliveryAttempt): DeliveryDecision => {
  if (attempt.attemptId === null) return returnDecision(attempt.followUp);
  return {
    kind: "launch",
    followUp: attempt.followUp,
    attemptId: attempt.attemptId,
    correlationId: `follow-up:${attempt.followUp.id}`,
  };
};
