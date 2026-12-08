import {
  CurrentUser,
  MendApi,
  MoveSessionResponse,
  NotFound,
  SessionMoveRefused,
} from "@mend/api-contracts";
import { SessionMoves } from "@mend/sessions";
import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { ProjectAccess } from "../../../access.ts";

/** Planned PC <-> server session moves (`POST /api/sessions/:id/move`, ADR 0030 §5.B, SLNT-1588). */
export const moveHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "move",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const caller = yield* CurrentUser;
      const access = yield* ProjectAccess;
      yield* access.session(params.id);
      const moves = yield* SessionMoves;
      const result = yield* moves
        .move({
          sessionId: params.id,
          actorUserId: caller.user.id,
          targetPlacement: payload.targetPlacement,
          ...(payload.force === undefined ? {} : { force: payload.force }),
        })
        .pipe(
          Effect.catchTags({
            SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
            SessionMoveRefusedError: (error) =>
              Effect.fail(
                new SessionMoveRefused({
                  sessionId: error.sessionId,
                  reason: error.reason,
                  message: error.message,
                }),
              ),
          }),
        );
      return new MoveSessionResponse(result);
    }),
);
