import {
  CurrentUser,
  type EmbedSocket,
  EmbedTickets,
  MendApi,
  RemovalInProgress,
  UpgradeTicket,
  UpgradeTicketInvalid,
  UpgradeTicketRefused,
  type UpgradeTicketRequest,
} from "@mend/api-contracts";
import { ACCESS_KEY_PREFIX, type Auth } from "@mend/auth";
import {
  type OrganizationMembersRepo,
  ProjectsRepo,
  SessionProcessesRepo,
  SessionsRepo,
  type SignIn,
  type TicketCredential,
  UPGRADE_RENEWAL_TTL_MS,
  UPGRADE_TICKET_TTL_MS,
  UpgradeTicketsRepo,
  upgradeTicketScope,
  type UpgradeTicketTarget,
} from "@mend/db";
import { type OrganizationId, SessionId, SessionProcessId } from "@mend/domain";
import { REMOVED_PROJECT_START_REFUSED } from "@mend/domain/workbench";
import { Config, Effect, Layer, Option, Schema } from "effect";
import * as Context from "effect/Context";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess, signInOf } from "../access.ts";

/**
 * Upgrade tickets (docs/adr/0004-access-without-a-private-network.md, "Upgrade tickets"; MEND-08).
 * Minting is an ordinary authenticated call. Spending happens in the three WebSocket routes and in
 * the embed exchange, through `resolveUpgradeCaller` below.
 */

/** The addressing parameters each target reads. Anything else in a request is not part of its scope. */
const SCOPE_KEYS: Readonly<Record<UpgradeTicketTarget, ReadonlyArray<string>>> = {
  tty: ["process", "session"],
  "tty-embed": ["process", "session"],
  "tty-renew": ["process", "session"],
  "service-tunnel": ["service"],
  "keys-bridge": ["host"],
  screen: ["session"],
  "screen-embed": ["session"],
  "screen-renew": ["session"],
  preview: ["preview", "origin"],
};

/** What each embed page trades its URL's ticket for, and what it renews with. */
const EMBEDS: Readonly<
  Record<
    EmbedSocket,
    {
      readonly embed: UpgradeTicketTarget;
      readonly socket: UpgradeTicketTarget;
      readonly renew: UpgradeTicketTarget;
    }
  >
> = {
  tty: { embed: "tty-embed", socket: "tty", renew: "tty-renew" },
  screen: { embed: "screen-embed", socket: "screen", renew: "screen-renew" },
};

export const scopeOf = (
  target: UpgradeTicketTarget,
  params: Readonly<Record<string, string | null | undefined>>,
): string =>
  upgradeTicketScope(Object.fromEntries(SCOPE_KEYS[target].map((key) => [key, params[key]])));

const expiresInSeconds = Math.floor(UPGRADE_TICKET_TTL_MS / 1000);

const addressed = (request: UpgradeTicketRequest): boolean => {
  switch (request.target) {
    case "tty":
    case "tty-embed":
      // Exactly one of the two address forms, as the terminal route reads them.
      return (request.process === undefined) !== (request.session === undefined);
    case "screen":
    case "screen-embed":
      return request.session !== undefined && request.session !== "";
    case "service-tunnel":
      return request.service !== undefined && request.service !== "";
    case "keys-bridge":
      return true;
  }
};

export const UpgradeTicketsHandlers = HttpApiBuilder.group(MendApi, "upgradeTickets", (handlers) =>
  handlers.handle("mint", ({ payload }) =>
    Effect.gen(function* () {
      if (!addressed(payload)) {
        return yield* new UpgradeTicketInvalid({
          message: `a ${payload.target} ticket needs ${SCOPE_KEYS[payload.target].join(" or ")}`,
        });
      }
      const caller = yield* CurrentUser;
      const tickets = yield* UpgradeTicketsRepo;
      // The target route authorizes the ticket's account against the session or service exactly
      // as it would a header, when the ticket is spent. A screen ticket is also minted only for
      // someone who can see the session (ADR 0020, D2); one they cannot see answers as a missing
      // one, so the mint says nothing of what exists.
      if (payload.target === "screen" || payload.target === "screen-embed") {
        const session = SessionId.make(payload.session ?? "");
        yield* (yield* ProjectAccess).sessionAs(signInOf(caller), session);
      }
      // The socket spends a ticket without the original HTTP headers. Bind it to the
      // process's organization and recheck that membership when the ticket is spent.
      let projectOrganizationId: OrganizationId | undefined;
      if (
        caller.projectScope === "account" &&
        payload.target === "tty" &&
        payload.process !== undefined
      ) {
        const access = yield* ProjectAccess;
        const { session } = yield* access.process(SessionProcessId.make(payload.process));
        projectOrganizationId = (yield* access.project(session.projectId)).organizationId;
      }
      const minted = yield* tickets
        .mint({
          userId: caller.user.id,
          ...(projectOrganizationId === undefined ? {} : { projectOrganizationId }),
          // Bound to the sign-in or device that asked: signing out, or revoking the device, ends
          // every ticket it minted, renewals included.
          credential: caller.credential ?? null,
          target: payload.target,
          scope: scopeOf(payload.target, {
            process: payload.process,
            session: payload.session,
            service: payload.service,
            host: payload.host,
          }),
        })
        .pipe(
          Effect.catchTag(
            "RemovedProjectError",
            () => new RemovalInProgress({ message: REMOVED_PROJECT_START_REFUSED }),
          ),
        );
      return new UpgradeTicket({ ticket: minted.ticket, expiresInSeconds });
    }),
  ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "upgradeTickets">>(),
  Layer.satisfiesErrorType<never>(),
);

/** The address an embed page trades its ticket for: one terminal, by process or by session. */
interface TerminalAddress {
  readonly process?: string | undefined;
  readonly session?: string | undefined;
}

/** Whether a terminal's session belongs to a listed project: a removed one opens nothing. */
export class TerminalProjects extends Context.Service<
  TerminalProjects,
  { readonly listed: (address: TerminalAddress) => Effect.Effect<boolean> }
>()("@mend/api-server/routes/TerminalProjects") {
  static readonly layer: Layer.Layer<
    TerminalProjects,
    never,
    SessionsRepo | ProjectsRepo | SessionProcessesRepo
  > = Layer.effect(
    TerminalProjects,
    Effect.gen(function* () {
      const projects = yield* ProjectsRepo;
      const processes = yield* SessionProcessesRepo;
      const sessions = yield* SessionsRepo;
      const listed = Effect.fnUntraced(function* (address: TerminalAddress) {
        const sessionId =
          address.session !== undefined
            ? SessionId.make(address.session)
            : address.process !== undefined
              ? ((yield* processes.byId(SessionProcessId.make(address.process)))?.sessionId ?? null)
              : null;
        if (sessionId === null) return false;
        const session = yield* sessions
          .byId(sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (session === null) return false;
        return yield* projects.byId(session.projectId).pipe(
          Effect.as(true),
          Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(false)),
        );
      });
      return { listed };
    }),
  );
}

export const UpgradeTicketExchangeHandlers = HttpApiBuilder.group(
  MendApi,
  "upgradeTicketExchange",
  (handlers) =>
    handlers.handle("exchange", ({ payload }) =>
      Effect.gen(function* () {
        const tickets = yield* UpgradeTicketsRepo;
        const kind = EMBEDS[payload.socket ?? "tty"];
        const scope = scopeOf(kind.embed, { process: payload.process, session: payload.session });
        // The page's first trade spends the ticket from its URL and is handed a renewal ticket;
        // later trades show that renewal. It is kept, not spent: a reply lost on the way back
        // would otherwise leave the page holding a dead ticket. It lives in the page's memory,
        // travels only in a body, opens this one terminal, and ends twelve hours after the app
        // minted the URL or with the credential that minted it, whichever is first.
        const first = yield* tickets.consume({
          ticket: payload.ticket,
          target: kind.embed,
          scope,
        });
        const shown =
          first ??
          (yield* tickets.consume({
            ticket: payload.ticket,
            target: kind.renew,
            scope,
            keep: true,
          }));
        if (shown === null || !(yield* (yield* TerminalProjects).listed(payload)))
          return yield* new UpgradeTicketRefused();
        const { userId, credential } = shown;
        // A removal that committed since the read above refuses each mint under the project's
        // row lock (migration 0167), so no ticket outlives it into a Restore.
        return yield* Effect.gen(function* () {
          const minted = yield* tickets.mint({ userId, credential, target: kind.socket, scope });
          const renew =
            first === null
              ? payload.ticket
              : (yield* tickets.mint({
                  userId,
                  credential,
                  target: kind.renew,
                  scope,
                  // The HTTP mint always gives an embed ticket thirty seconds. Recover that
                  // original mint time from its immutable expiry, without reading another clock.
                  expiresAt: new Date(
                    first.expiresAt.getTime() - UPGRADE_TICKET_TTL_MS + UPGRADE_RENEWAL_TTL_MS,
                  ),
                })).ticket;
          return new EmbedTickets({ ticket: minted.ticket, renew, expiresInSeconds });
        }).pipe(Effect.catchTag("RemovedProjectError", () => new UpgradeTicketRefused()));
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "upgradeTicketExchange">>(),
  Layer.satisfiesErrorType<never>(),
);

/**
 * `MEND_URL_BEARERS`: whether a session or device bearer is still read from `?token=`. `accept`
 * keeps first-party clients older than tickets working and logs every use; `refuse` answers 400.
 * `accept` is an open item of the public exposure gate.
 */
export class UrlBearers extends Context.Service<
  UrlBearers,
  { readonly mode: "accept" | "refuse" }
>()("@mend/api-server/routes/UrlBearers") {
  static readonly layer: Layer.Layer<UrlBearers, Config.ConfigError> = Layer.effect(
    UrlBearers,
    Effect.gen(function* () {
      const mode = yield* Config.schema(
        Schema.Literals(["accept", "refuse"]),
        "MEND_URL_BEARERS",
      ).pipe(Config.withDefault("accept" as const));
      return { mode };
    }),
  );
}

export interface UpgradeCaller {
  readonly userId: string;
  /** The sign-in or paired device the caller proved; null for one with no row (the dev token). */
  readonly credential: TicketCredential | null;
  readonly organizationId: string | null;
  /** Re-checked right after the socket registers, so a removal in between still closes it. */
  readonly stillAdmitted: Effect.Effect<boolean>;
}

/**
 * Who is upgrading, or the response that refuses them. In order:
 *
 * 1. `?ticket=`: spent atomically for exactly this target and these parameters.
 * 2. an `Authorization` header or the session cookie.
 * 3. `?token=`: a long-lived bearer in a URL. Refused with 400 under `MEND_URL_BEARERS=refuse`;
 *    otherwise accepted and logged, never with its value.
 *
 * A query credential is never combined with a header one: a request that carries both is judged
 * by the ticket alone, so a stale header cannot rescue a spent ticket.
 */
export const resolveUpgradeCaller = (input: {
  readonly auth: Auth["Service"];
  readonly tickets: UpgradeTicketsRepo["Service"];
  readonly organizations: OrganizationMembersRepo["Service"];
  readonly urlBearers: UrlBearers["Service"];
  readonly headers: Headers;
  readonly url: URL;
  readonly target: UpgradeTicketTarget;
}): Effect.Effect<UpgradeCaller | HttpServerResponse.HttpServerResponse> =>
  Effect.gen(function* () {
    const { auth, tickets, organizations, urlBearers, headers, url, target } = input;
    const admittedIn = (
      signIn: SignIn,
      stands: Effect.Effect<boolean>,
      projectOrganizationId?: OrganizationId,
    ) =>
      Effect.gen(function* () {
        const readMembership =
          projectOrganizationId === undefined
            ? organizations.activeMembership(signIn)
            : organizations.membershipIn(projectOrganizationId, signIn.userId);
        const organizationId = (yield* readMembership)?.organization.id ?? null;
        if (projectOrganizationId !== undefined && organizationId === null)
          return HttpServerResponse.empty({ status: 401 });
        const caller: UpgradeCaller = {
          ...signIn,
          organizationId,
          ...(projectOrganizationId === undefined ? {} : { projectScope: "account" as const }),
          stillAdmitted: Effect.all([stands, readMembership]).pipe(
            Effect.map(
              ([standing, membership]) =>
                standing &&
                (organizationId === null || membership?.organization.id === organizationId),
            ),
          ),
        };
        return caller;
      });
    const ticket = url.searchParams.get("ticket");
    if (ticket !== null) {
      // The scope is read the way the route reads its address (`get`: the first value), and a
      // repeated parameter is refused outright, so a ticket never opens a parameter it was not
      // minted for, however the query is spelled.
      const bound = [...SCOPE_KEYS[target], "ticket"];
      if (bound.some((key) => url.searchParams.getAll(key).length > 1)) {
        return HttpServerResponse.text("a repeated parameter is refused", { status: 400 });
      }
      const params = Object.fromEntries(
        SCOPE_KEYS[target].map((key) => [key, url.searchParams.get(key)]),
      );
      const spent = yield* tickets.consume({ ticket, target, scope: scopeOf(target, params) });
      if (spent === null) return HttpServerResponse.empty({ status: 401 });
      // A ticket carries no session to re-read: what is re-checked is what revocation and
      // removal take away, the credential that minted it and the membership.
      return yield* admittedIn(
        { userId: spent.userId, credential: spent.credential },
        tickets.credentialStands(spent.credential),
        spent.projectOrganizationId,
      );
    }
    const token = url.searchParams.get("token");
    if (token !== null && !headers.has("authorization")) {
      // An access key is read only from an Authorization header (docs/adr/0023, decision 4).
      if (token.startsWith(ACCESS_KEY_PREFIX)) {
        return HttpServerResponse.text(
          "an access key in the URL is refused; send it as Authorization: Bearer",
          { status: 400 },
        );
      }
      if (urlBearers.mode === "refuse") {
        return HttpServerResponse.text(
          "a bearer in the URL is refused; mint an upgrade ticket (POST /api/upgrade-tickets)",
          { status: 400 },
        );
      }
      yield* Effect.logWarning(
        "a bearer arrived in a URL; this client predates upgrade tickets",
      ).pipe(Effect.annotateLogs({ target }));
      headers.set("authorization", `Bearer ${token}`);
    }
    const session = yield* auth.getSession(headers);
    if (Option.isNone(session)) return HttpServerResponse.empty({ status: 401 });
    return yield* admittedIn(
      { userId: session.value.user.id, credential: session.value.credential ?? null },
      auth.getSession(headers).pipe(Effect.map(Option.isSome)),
    );
  });

export const isUpgradeCaller = (
  resolved: UpgradeCaller | HttpServerResponse.HttpServerResponse,
): resolved is UpgradeCaller => "userId" in resolved;
