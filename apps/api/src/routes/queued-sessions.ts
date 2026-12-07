import { CurrentUser, deviceIdOf, MendApi } from "@mend/api-contracts";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { signInOf } from "../access.ts";
import { QueuedSessions } from "../queued-sessions.ts";

/** Sessions started while their project still clones (SLNT-1099). */
export const QueuedSessionsHandlers = HttpApiBuilder.group(MendApi, "queuedSessions", (handlers) =>
  handlers
    .handle("queue", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* (yield* QueuedSessions).queue(
          signInOf(caller),
          payload,
          deviceIdOf(caller.credential) ?? null,
        );
      }),
    )
    .handle("list", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* (yield* QueuedSessions).list(signInOf(caller));
      }),
    )
    .handle("read", ({ params }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* (yield* QueuedSessions).read(signInOf(caller), params.id);
      }),
    )
    .handle("start", ({ params, payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* (yield* QueuedSessions).start(signInOf(caller), params.id, payload);
      }),
    )
    .handle("cancel", ({ params }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* (yield* QueuedSessions).cancel(signInOf(caller), params.id);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "queuedSessions">>(),
  Layer.satisfiesErrorType<never>(),
);
