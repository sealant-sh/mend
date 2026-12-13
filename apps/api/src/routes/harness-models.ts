import { CurrentUser, MendApi } from "@mend/api-contracts";
import { HarnessModelsRepo } from "@mend/db";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

/**
 * The server-owned model catalog (docs/models-audit.md), read by every picker. Only the caller’s chosen login can supply additional models.
 */
export const HarnessModelsHandlers = HttpApiBuilder.group(MendApi, "harnessModels", (handlers) =>
  handlers.handle("list", ({ query }) =>
    Effect.gen(function* () {
      const caller = yield* CurrentUser;
      return yield* (yield* HarnessModelsRepo).list(caller.user.id, query.refresh === "true");
    }),
  ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "harnessModels">>(),
  Layer.satisfiesErrorType<never>(),
);
