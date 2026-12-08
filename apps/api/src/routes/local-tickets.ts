import {
  CurrentUser,
  IssuedLocalTicket,
  LocalTicketBadRequest,
  LocalTicketForbidden,
  LocalTicketNotLocal,
  MendApi,
  NotFound,
  RenewedLocalTicket,
  SealantUnavailable,
} from "@mend/api-contracts";
import { LocalAttachTickets, type LocalAttachTicketError } from "@mend/sessions";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

const mapLocalTicketError = (
  sessionId: string,
  error: LocalAttachTicketError,
):
  | LocalTicketBadRequest
  | LocalTicketForbidden
  | NotFound
  | LocalTicketNotLocal
  | SealantUnavailable => {
  switch (error._tag) {
    case "LocalAttachTicketBadRequestError":
      return new LocalTicketBadRequest({ message: error.message });
    case "LocalAttachTicketUnauthorizedError":
      return new LocalTicketForbidden({ message: error.message });
    case "LocalAttachTicketNotFoundError":
      return new NotFound({ id: sessionId });
    case "LocalAttachTicketNotLocalError":
      return new LocalTicketNotLocal({ message: error.message });
    case "LocalAttachTicketUnavailableError":
      return new SealantUnavailable({ code: error.code, message: error.message });
  }
};

/**
 * Local loopback attach ticket issuance and SSH lease renewal (ADR 0030 §7, SLNT-1587).
 * Every request is authenticated as the signed-in caller; `LocalAttachTickets` enforces
 * single-owner authorization against the paired node and pushes the SHA-256 grant to the node
 * over Sealant's `NodeWssHub`.
 */
export const LocalTicketsHandlers = HttpApiBuilder.group(MendApi, "localTickets", (handlers) =>
  handlers
    .handle("issue", ({ params, payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const tickets = yield* LocalAttachTickets;
        const issued = yield* tickets
          .issue({
            accountId: caller.user.id,
            sessionId: params.id,
            kind: payload.kind,
            ...(payload.processId === undefined ? {} : { processId: payload.processId }),
            ...(payload.serviceId === undefined ? {} : { serviceId: payload.serviceId }),
            ...(payload.target === undefined ? {} : { target: payload.target }),
          })
          .pipe(Effect.mapError((error) => mapLocalTicketError(params.id, error)));
        return new IssuedLocalTicket(issued);
      }),
    )
    .handle("renew", ({ params, payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const tickets = yield* LocalAttachTickets;
        const renewed = yield* tickets
          .renew({
            accountId: caller.user.id,
            sessionId: params.id,
            ticketId: payload.ticketId,
          })
          .pipe(Effect.mapError((error) => mapLocalTicketError(params.id, error)));
        return new RenewedLocalTicket(renewed);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "localTickets">>(),
  Layer.satisfiesErrorType<never>(),
);
