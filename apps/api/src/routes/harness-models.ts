import { MendApi } from "@mend/api-contracts";
import { HarnessModelsRepo } from "@mend/db";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

/**
 * The server-owned model catalog (docs/models-audit.md), read by every picker. One list for every
 * signed-in account: which models a harness takes is a fact about the machine, not about a person
 * or a project.
 */
export const HarnessModelsHandlers = HttpApiBuilder.group(MendApi, "harnessModels", (handlers) =>
  handlers.handle("list", () => Effect.flatMap(HarnessModelsRepo, (repo) => repo.list())),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "harnessModels">>(),
  Layer.satisfiesErrorType<never>(),
);
