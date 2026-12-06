import { CurrentUser, MendApi } from "@mend/api-contracts";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { signInOf } from "../access.ts";
import { ConversationImport } from "../conversation-import.ts";

export const ConversationsHandlers = HttpApiBuilder.group(MendApi, "conversations", (handlers) =>
  handlers
    .handle("lookup", ({ params, query }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const imports = yield* ConversationImport;
        return yield* imports.lookupAs(signInOf(caller), params.id, query);
      }),
    )
    .handle("import", ({ params, query, payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const imports = yield* ConversationImport;
        return yield* imports.importAs(signInOf(caller), params.id, query, payload);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "conversations">>(),
  Layer.satisfiesErrorType<never>(),
);
