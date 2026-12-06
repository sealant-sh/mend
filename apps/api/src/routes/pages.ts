import { CurrentUser, MendApi, NotFound, PageFrame, PageViewRefused } from "@mend/api-contracts";
import { SessionPagesRepo } from "@mend/db";
import { isPageViewTarget, PAGE_VIEW_PATH, PAGE_VIEW_TOKEN_PARAM } from "@mend/network";
import { Effect, Redacted, Layer } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../access.ts";
import { pageDocument } from "../page-document.ts";
import { PageViewTokens } from "../page-view-tokens.ts";

export const PagesHandlers = HttpApiBuilder.group(MendApi, "pages", (handlers) =>
  handlers
    .handle("listForSession", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        return yield* (yield* SessionPagesRepo).listForSession(params.id).pipe(Effect.orDie);
      }),
    )
    .handle("frame", ({ params, query }) =>
      Effect.gen(function* () {
        const page = yield* (yield* SessionPagesRepo).refById(params.id).pipe(Effect.orDie);
        if (page === null) return yield* new NotFound({ id: params.id });
        yield* (yield* ProjectAccess)
          .session(page.sessionId)
          .pipe(Effect.catchTag("NotFound", () => Effect.fail(new NotFound({ id: params.id }))));
        const caller = yield* CurrentUser;
        const issued = yield* (yield* PageViewTokens).issue({
          pageId: page.id,
          accountId: caller.user.id,
          appearance: query.appearance,
        });
        const url = `${PAGE_VIEW_PATH}?${new URLSearchParams({ [PAGE_VIEW_TOKEN_PARAM]: Redacted.value(issued.token) })}`;
        return new PageFrame({ url, expiresAt: issued.expiresAt });
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "pages">>(),
  Layer.satisfiesErrorType<never>(),
);

// The router also matches this route spelt in another case, with doubled slashes, with
// percent-escapes or with a `;` suffix, and every header policy keys on the exact path, so only
// that spelling serves.
export const PageViewHandlers = HttpApiBuilder.group(MendApi, "pageView", (handlers) =>
  handlers.handle("view", ({ query }) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!isPageViewTarget(request.url)) return yield* new PageViewRefused();
      const grant = yield* (yield* PageViewTokens).read(Redacted.make(query.view));
      if (grant === null) return yield* new PageViewRefused();
      const page = yield* (yield* SessionPagesRepo).byId(grant.pageId).pipe(Effect.orDie);
      if (page === null) return yield* new PageViewRefused();
      yield* (yield* ProjectAccess)
        .sessionAsMember(grant.accountId, page.sessionId)
        .pipe(Effect.catchTag("NotFound", () => Effect.fail(new PageViewRefused())));
      return HttpServerResponse.text(pageDocument(page.html, grant.appearance), {
        contentType: "text/html; charset=utf-8",
      });
    }),
  ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "pageView">>(),
  Layer.satisfiesErrorType<never>(),
);
