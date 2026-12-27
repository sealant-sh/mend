import { CurrentUser, MendApi, PullRequestReadFailed } from "@mend/api-contracts";
import { ProjectRepositories } from "@mend/db";
import { githubRepositoryOf } from "@mend/landing";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../access.ts";
import { ProjectPullRequests } from "../project-pull-requests.ts";

/** Project visibility is checked before the caller's GitHub account is used. */
export const PullRequestsHandlers = HttpApiBuilder.group(MendApi, "pullRequests", (handlers) =>
  handlers
    .handle("identity", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* (yield* ProjectPullRequests).identity(caller.user.id);
      }),
    )
    .handle("list", ({ params, payload }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).project(params.id);
        const { originUrl } = yield* (yield* ProjectRepositories).ofProject(project);
        const repository = originUrl === null ? null : githubRepositoryOf(originUrl);
        if (repository === null)
          return yield* new PullRequestReadFailed({
            message: "This project has no GitHub origin.",
          });
        const caller = yield* CurrentUser;
        return yield* (yield* ProjectPullRequests).list(caller.user.id, repository.slug, payload);
      }),
    )
    .handle("detail", ({ params, query }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).project(params.id);
        const caller = yield* CurrentUser;
        return yield* (yield* ProjectPullRequests).detail(
          caller.user.id,
          query.repository,
          params.number,
        );
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "pullRequests">>(),
  Layer.satisfiesErrorType<never>(),
);
