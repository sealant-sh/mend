import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { NotFound } from "./accounts.ts";
import { AuthMiddleware } from "./common.ts";
import { SealantUnavailable } from "./system.ts";

/**
 * Short-lived, single-use loopback attach tickets (ADR 0030 §7, SLNT-1587).
 * Issued by Mend for a live workspace running on the caller's own paired computer (`mend node`),
 * pushed as a SHA-256 hash grant to that node over Sealant's `NodeWssHub`, and consumed once on
 * `127.0.0.1:<port>` for low-latency local PTY, Service forwarding, or Remote-SSH.
 */
export const LocalAttachTicketKind = Schema.Literals(["tty", "service", "ssh"]);
export type LocalAttachTicketKind = typeof LocalAttachTicketKind.Type;

export class IssueLocalTicketRequest extends Schema.Class<IssueLocalTicketRequest>(
  "IssueLocalTicketRequest",
)({
  kind: LocalAttachTicketKind,
  /** Optional supporting process id (for example, a shell PTY) when `kind === "tty"`. */
  processId: Schema.optional(Schema.NonEmptyString),
  /** Stable Service id (or attempt id) when `kind === "service"`. */
  serviceId: Schema.optional(Schema.NonEmptyString),
  /** Optional explicit target descriptor (e.g. `"tty"`, `"ssh"`, or `"port:<n>"`). */
  target: Schema.optional(Schema.NonEmptyString),
}) {}

export class IssuedLocalTicket extends Schema.Class<IssuedLocalTicket>("IssuedLocalTicket")({
  ticketId: Schema.NonEmptyString,
  /** Shown once. Sent to `127.0.0.1:<port>/{tty,service,ssh}?ticket=<ticket>`. */
  ticket: Schema.NonEmptyString,
  nodeId: Schema.NonEmptyString,
  sessionId: Schema.NonEmptyString,
  workspaceId: Schema.NonEmptyString,
  kind: LocalAttachTicketKind,
  target: Schema.NonEmptyString,
  expiresAt: Schema.NonEmptyString,
  /** Fail-closed SSH key re-validation deadline (<= 60s) when `kind === "ssh"`. */
  leaseExpiresAt: Schema.optional(Schema.NonEmptyString),
}) {}

export class RenewLocalTicketRequest extends Schema.Class<RenewLocalTicketRequest>(
  "RenewLocalTicketRequest",
)({
  ticketId: Schema.NonEmptyString,
}) {}

export class RenewedLocalTicket extends Schema.Class<RenewedLocalTicket>("RenewedLocalTicket")({
  renewed: Schema.Boolean,
  ticketId: Schema.NonEmptyString,
  leaseExpiresAt: Schema.NonEmptyString,
}) {}

export class LocalTicketBadRequest extends Schema.TaggedError<LocalTicketBadRequest>()(
  "LocalTicketBadRequest",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class LocalTicketForbidden extends Schema.TaggedError<LocalTicketForbidden>()(
  "LocalTicketForbidden",
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

export class LocalTicketNotLocal extends Schema.TaggedError<LocalTicketNotLocal>()(
  "LocalTicketNotLocal",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

const sessionParams = Schema.Struct({ id: Schema.NonEmptyString });

export const localTicketsGroup = HttpApiGroup.make("localTickets")
  .add(
    HttpApiEndpoint.post("issue", "/sessions/:id/local-ticket", {
      params: sessionParams,
      payload: IssueLocalTicketRequest,
      success: IssuedLocalTicket,
      error: [
        LocalTicketBadRequest,
        LocalTicketForbidden,
        NotFound,
        LocalTicketNotLocal,
        SealantUnavailable,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("renew", "/sessions/:id/local-ticket/renew", {
      params: sessionParams,
      payload: RenewLocalTicketRequest,
      success: RenewedLocalTicket,
      error: [
        LocalTicketBadRequest,
        LocalTicketForbidden,
        NotFound,
        LocalTicketNotLocal,
        SealantUnavailable,
      ],
    }),
  )
  .middleware(AuthMiddleware);
