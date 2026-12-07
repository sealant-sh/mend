import {
  accessKeyIdOf,
  BudgetExceeded,
  CurrentUser,
  EmbedFrame,
  EmbedFrameOriginRefused,
  EmbedGrant,
  EmbedLink,
  EmbedLinkRefused,
  MendApi,
  NotFound,
} from "@mend/api-contracts";
import { AuditEventsRepo, CurrentAccessKey, isTicketCredential, SessionEmbedsRepo } from "@mend/db";
import { embedFrameOrigin, NetworkConfig } from "@mend/network";
import { Clock, Effect, Layer, Redacted } from "effect";
import { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess, signInOf } from "../access.ts";
import { budgetMessage, Budgets, overCeiling } from "../budgets.ts";
import { CurrentEmbed } from "../embed-scope.ts";
import { configuredOriginForRequest } from "./devices.ts";
import { currentOrganizationView } from "./organization.ts";

/**
 * A session page another tool frames (docs/adr/0031). `mint` gives a credential that can see the
 * session a one-use link for one frame origin; `redeem` trades the link for a grant the page holds
 * in memory; `frame` names a live row's frame origin, for the web front's `frame-ancestors`.
 */

// No example address: the API's error scrubbing reads a loopback or one-label host as internal.
const FRAME_ORIGIN_WORDS =
  "The frame origin must be exactly the origin of the page that holds the frame: its scheme, host and port, with no path, and not one of Mend's own.";

export const SessionEmbedsHandlers = HttpApiBuilder.group(MendApi, "sessionEmbeds", (handlers) =>
  handlers.handle("mint", ({ params, payload }) =>
    Effect.gen(function* () {
      // A grant never reaches this endpoint (it is not `EmbedAllowed`); refusing here as well keeps
      // a frame from minting even if that ever changed.
      if ((yield* CurrentEmbed) !== null) return yield* new NotFound({ id: params.id });
      const caller = yield* CurrentUser;
      const access = yield* ProjectAccess;
      const session = yield* access.sessionAs(signInOf(caller), params.id);
      const project = yield* access.projectAs(signInOf(caller), session.projectId);
      // Only a credential with a row can stand behind a grant: never the static dev token.
      if (!isTicketCredential(caller.credential)) return yield* new NotFound({ id: params.id });
      const credential = caller.credential;

      const network = yield* NetworkConfig;
      const frameOrigin = embedFrameOrigin(payload.frameOrigin);
      if (frameOrigin === null || network.allowedOrigins.some((own) => own === frameOrigin)) {
        return yield* new EmbedFrameOriginRefused({ message: FRAME_ORIGIN_WORDS });
      }

      const budgets = yield* Budgets;
      const { limits } = budgets;
      const wait = budgets.embedLinks.take(
        caller.user.id,
        limits.accountEmbedLinksPerMinute,
        yield* Clock.currentTimeMillis,
      );
      if (wait !== null) {
        return yield* new BudgetExceeded({
          budget: "accountEmbedLinksPerMinute",
          limit: limits.accountEmbedLinksPerMinute,
          retryAfterSeconds: wait,
          message: budgetMessage("accountEmbedLinksPerMinute", limits.accountEmbedLinksPerMinute),
        });
      }
      const embeds = yield* SessionEmbedsRepo;
      const live = yield* embeds.liveGrants(caller.user.id).pipe(Effect.orDie);
      if (overCeiling(live, limits.accountEmbedGrants)) {
        return yield* new BudgetExceeded({
          budget: "accountEmbedGrants",
          limit: limits.accountEmbedGrants,
          retryAfterSeconds: null,
          message: budgetMessage("accountEmbedGrants", limits.accountEmbedGrants),
        });
      }

      const minted = yield* embeds
        .mint({
          userId: caller.user.id,
          credential,
          organizationId: project.organizationId,
          projectId: project.id,
          sessionId: session.id,
          worktreeId: session.worktreeId,
          frameOrigin,
          client: payload.client ?? "other",
        })
        .pipe(Effect.orDie);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const origin = configuredOriginForRequest(network, request.headers);
      yield* Effect.logInfo("embed link minted").pipe(
        Effect.annotateLogs({ embedId: minted.id, client: payload.client ?? "other" }),
      );
      return new EmbedLink({
        url: `${origin}/embed/${minted.id}#${Redacted.value(minted.link)}`,
        expiresAt: minted.expiresAt,
      });
    }),
  ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "sessionEmbeds">>(),
  Layer.satisfiesErrorType<never>(),
);

export const SessionEmbedExchangeHandlers = HttpApiBuilder.group(
  MendApi,
  "sessionEmbedExchange",
  (handlers) =>
    handlers
      .handle("frame", ({ params }) =>
        Effect.gen(function* () {
          const frameOrigin = yield* (yield* SessionEmbedsRepo)
            .frameOrigin(params.embedId)
            .pipe(Effect.orDie);
          if (frameOrigin === null) return yield* new NotFound({ id: params.embedId });
          return new EmbedFrame({ frameOrigin });
        }),
      )
      .handle("redeem", ({ payload }) =>
        Effect.gen(function* () {
          const { limits } = yield* Budgets;
          const redeemed = yield* (yield* SessionEmbedsRepo)
            .redeem({
              id: payload.embedId,
              link: Redacted.make(payload.link),
              // The ceiling holds at the trade itself, atomically: links minted near it can never
              // add up past it (docs/adr/0031).
              ceiling: limits.accountEmbedGrants,
            })
            .pipe(Effect.orDie);
          if (redeemed === "ceiling") {
            return yield* new BudgetExceeded({
              budget: "accountEmbedGrants",
              limit: limits.accountEmbedGrants,
              retryAfterSeconds: null,
              message: budgetMessage("accountEmbedGrants", limits.accountEmbedGrants),
            });
          }
          if (redeemed === null) return yield* new EmbedLinkRefused();
          const { scope } = redeemed;
          // The grant acts as the credential that minted it: that credential must still see the
          // session now, or the trade answers as a refused link.
          const actor = { userId: scope.userId, credential: scope.credential };
          const access = yield* ProjectAccess;
          const visible = yield* access.sessionAs(actor, scope.sessionId).pipe(
            Effect.flatMap(() => access.projectAs(actor, scope.projectId)),
            Effect.option,
          );
          if (visible._tag === "None") return yield* new EmbedLinkRefused();
          yield* (yield* AuditEventsRepo)
            .record({
              organizationId: scope.organizationId,
              actorUserId: scope.userId,
              action: "session.embed_opened",
              subjectType: "session",
              subjectId: scope.sessionId,
              data: {
                client: scope.client,
                frameOrigin: scope.frameOrigin,
                credential: scope.credential.slice(0, scope.credential.indexOf(":")),
              },
            })
            .pipe(Effect.provideService(CurrentAccessKey, accessKeyIdOf(scope.credential) ?? null));
          const caller = yield* (yield* SessionEmbedsRepo)
            .resolve(redeemed.grant)
            .pipe(Effect.orDie);
          if (caller === null) return yield* new EmbedLinkRefused();
          const viewer = yield* currentOrganizationView.pipe(
            Effect.provideService(CurrentUser, {
              user: caller.user,
              expiresAt: scope.expiresAt,
              credential: scope.credential,
            }),
            Effect.catchTag("NotFound", () => Effect.fail(new EmbedLinkRefused())),
          );
          return new EmbedGrant({
            grant: Redacted.value(redeemed.grant),
            expiresAt: scope.expiresAt,
            sessionId: scope.sessionId,
            frameOrigin: scope.frameOrigin,
            projectName: visible.value.name,
            viewer,
          });
        }),
      ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "sessionEmbedExchange">>(),
  Layer.satisfiesErrorType<never>(),
);
