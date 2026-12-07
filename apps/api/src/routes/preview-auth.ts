import { Auth } from "@mend/auth";
import { PreviewId } from "@mend/domain";
import { previewAuthTarget } from "@mend/domain/workbench";
import { isEmbedAttempt } from "@mend/network/embed-credential";
import { Effect, Option, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { previewExchangeUrl } from "../preview-host.ts";
import { PreviewIdentity } from "../preview-identity.ts";
import {
  answer,
  parsePreviewPath,
  type PreviewAnswer,
  queryOf,
  redirect,
  refusalAnswer,
  strictQuery,
} from "../preview-requests.ts";

const toResponse = (reply: PreviewAnswer) =>
  HttpServerResponse.text(reply.body, { status: reply.status, headers: reply.headers });

export const answerPreviewAuth = (input: {
  readonly method: string;
  readonly target: string;
  readonly cookie: string | undefined;
  /** The request's `Authorization`: an embed grant's attempt never opens a preview here. */
  readonly authorization?: string | undefined;
}) =>
  Effect.gen(function* () {
    if (input.method !== "GET") return answer(405, "Method not allowed.", { allow: "GET" });
    // A preview opens in the browser, as the person (docs/adr/0031): a request that attempts an
    // embed grant is refused before anything is read or issued, whatever cookie rides beside it.
    if (isEmbedAttempt(input.authorization)) {
      return answer(401, "This view's grant does not open a preview. Open it in the browser.");
    }
    const query = strictQuery(queryOf(input.target), ["preview", "path"]);
    const preview = query?.get("preview") ?? "";
    const path = parsePreviewPath(query?.get("path") ?? "/");
    if (query === null || preview === "" || path === null) return answer(400, "Bad request.");
    const previewId = PreviewId.make(preview);
    const auth = yield* Auth;
    const session = yield* auth.getSession(
      new Headers(input.cookie === undefined ? {} : { cookie: input.cookie }),
    );
    const credential = Option.isSome(session) ? session.value.credential : undefined;
    if (Option.isNone(session) || credential === undefined) {
      return redirect(302, `/login?next=${encodeURIComponent(previewAuthTarget(previewId, path))}`);
    }
    const identity = yield* PreviewIdentity;
    return yield* identity
      .issueTicket({ previewId, opener: { userId: session.value.user.id, credential } })
      .pipe(
        Effect.match({
          onFailure: refusalAnswer,
          onSuccess: (issued) => redirect(302, previewExchangeUrl(issued, path)),
        }),
      );
  });

export const PreviewAuthRoutes = HttpRouter.use((router) =>
  router.add("*", "/api/preview-auth", (request) =>
    answerPreviewAuth({
      method: request.method,
      target: request.url,
      cookie: request.headers["cookie"],
      authorization: request.headers["authorization"],
    }).pipe(Effect.map(toResponse)),
  ),
).pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<never>());
