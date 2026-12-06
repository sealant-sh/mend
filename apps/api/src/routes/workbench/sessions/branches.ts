import { MendApi, CurrentUser, NotFound, StoreFailure } from "@mend/api-contracts";
import { SessionMergeBacksRepo, SessionRollbacksRepo } from "@mend/db";
import { SessionCreateActions, ChangeActions } from "@mend/sessions";
import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { ProjectAccess } from "../../../access.ts";
import { withinCheckpointLimit } from "../session-changes.ts";

/** The sessions group's branches of a session: fork, merge back, rollback and checkpoints. */

export const forkHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "fork",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const caller = yield* CurrentUser;
      return yield* (yield* SessionCreateActions).forkSession({
        actor: caller.user.id,
        commandId: payload.commandId,
        request: {
          sourceSessionId: params.id,
          at: payload.at,
          title: payload.title,
          ...(payload.clientTarget === undefined ? {} : { clientTarget: payload.clientTarget }),
          ...(payload.clientSource === undefined ? {} : { clientSource: payload.clientSource }),
        },
      });
    }),
);

export const mergeBackHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "mergeBack",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const caller = yield* CurrentUser;
      return yield* (yield* SessionMergeBacksRepo).mergeBack({
        actorId: caller.user.id,
        commandId: payload.commandId,
        sourceSessionId: params.id,
        targetSessionId: payload.targetSessionId,
        at: payload.at,
      });
    }),
);

export const rollbackHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "rollback",
  ({ params, payload }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      const caller = yield* CurrentUser;
      return yield* (yield* ChangeActions).rollbackSession({
        actor: caller.user.id,
        commandId: payload.commandId,
        request: {
          sessionId: params.id,
          at: payload.at,
          expected: payload.expected,
          ...(payload.restoreFiles === undefined ? {} : { restoreFiles: payload.restoreFiles }),
        },
      });
    }),
);

export const rollbackReceiptHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "rollbackReceipt",
  ({ params }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      const receipt = yield* (yield* SessionRollbacksRepo).rollback(params.operationId);
      if (receipt === null || receipt.intent.sessionId !== params.id)
        return yield* new NotFound({ id: params.operationId });
      return receipt;
    }),
);

export const recoverRollbackHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "recoverRollback",
  ({ params, payload }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      const receipt = yield* (yield* SessionRollbacksRepo).rollback(params.operationId);
      if (receipt === null || receipt.intent.sessionId !== params.id)
        return yield* new NotFound({ id: params.operationId });
      const caller = yield* CurrentUser;
      return yield* (yield* ChangeActions).recoverRollback({
        actor: caller.user.id,
        operationId: params.operationId,
        ...payload,
      });
    }),
);

export const checkpointHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "checkpoint",
  ({ params, payload }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      const changeActions = yield* ChangeActions;
      return yield* changeActions.checkpointNow(params.id, payload.trigger).pipe(
        Effect.catchTag("SessionNotFoundError", () => Effect.fail(new NotFound({ id: params.id }))),
        Effect.catchTag("ProjectNotFoundError", () => Effect.fail(new NotFound({ id: params.id }))),
        Effect.catchTag("GitError", (error) =>
          Effect.fail(new StoreFailure({ message: error.stderr })),
        ),
        withinCheckpointLimit("The checkpoint"),
      );
    }),
);

export const restoreCheckpointHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "restoreCheckpoint",
  ({ params }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      const caller = yield* CurrentUser;
      return yield* (yield* ChangeActions).restoreCheckpoint(
        params.id,
        params.checkpointId,
        caller.user.id,
      );
    }),
);
