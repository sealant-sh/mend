import {
  type HandoffReceived,
  type HandoffTerms,
  LaunchRequest,
  makeMendApiClient,
  type MendApiClient,
  type RespondAgentRequest,
  type SendSessionMessageRequest,
} from "@mend/api-contracts";
import { ConversationEvent } from "@mend/api-contracts/conversation-events";
import { type SseOpened, SseConnectionError, sseStream } from "@mend/api-contracts/sse";
import type { AgentRequestId, AgentTurnId, ProjectId, SessionId } from "@mend/domain";
import type {
  AgentItem,
  AgentRequest,
  ConversationTurn,
  HarnessModelCatalog,
  Project,
  PermissionMode,
  Session,
  SessionMessageResult,
  SessionProcess,
} from "@mend/domain/workbench";
import { lastPermissionMode } from "@mend/domain/workbench";
import {
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Redacted,
  Ref,
  Schema,
  Stream,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { AcpLogin, type MendLogin } from "./settings.ts";

/** Mend says this login is not signed in, or there is no login to send. */
export class MendAuthRequired extends Schema.TaggedError<MendAuthRequired>()("MendAuthRequired", {
  message: Schema.String,
}) {}

/** Mend answered and refused: `message` is Mend's words, or ours when it sent none. */
export class MendRefused extends Schema.TaggedError<MendRefused>()("MendRefused", {
  operation: Schema.String,
  /** The contract's tag for the refusal (`NotFound`, `ProtocolSessionNotLive`), when it had one. */
  tag: Schema.NullOr(Schema.String),
  message: Schema.String,
}) {}

/** Mend could not be reached, or its answer could not be read. */
export class MendUnreachable extends Schema.TaggedError<MendUnreachable>()("MendUnreachable", {
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export type MendError = MendAuthRequired | MendRefused | MendUnreachable;

/** What `mend acp` reads of an adopted project. */
export type ProjectFacts = Pick<Project, "id" | "name" | "originUrl" | "defaultBranch">;

/** What `mend acp` reads of a session. */
export interface SessionFacts {
  readonly id: SessionId;
  readonly worktreeId: string | null;
  /** The commit the session's worktree started from. */
  readonly baseSha: string;
  readonly harness: string;
  readonly mode: "conversation" | "terminal" | null;
  readonly label: string | null;
  readonly updatedAt: Date;
  /**
   * The permission mode the session's newest agent launched with; null when no agent says, or
   * when read from a list that carries no processes.
   */
  readonly launchPermission: PermissionMode | null;
}

/** What a handoff made. */
export interface HandoffFacts {
  readonly sessionId: SessionId;
  readonly worktreeId: string | null;
  readonly worktreeName: string;
  /** The same snapshot arrived before; this is the session it made then. */
  readonly replayed: boolean;
}

/** What `mend acp` reads of a turn. */
export type TurnFacts = Pick<
  ConversationTurn,
  "id" | "ordinal" | "origin" | "input" | "status" | "error" | "createdAt" | "selection"
>;

const sessionFactsOf = (
  session: Session,
  processes: ReadonlyArray<SessionProcess> = [],
): SessionFacts => ({
  id: session.id,
  worktreeId: session.worktreeId,
  baseSha: session.baseSha,
  harness: session.harness,
  mode: session.mode ?? null,
  label: session.label,
  updatedAt: session.updatedAt,
  launchPermission: lastPermissionMode(processes) ?? null,
});

/** What a launch in conversation mode takes beside the session: no prompt, see `Bridges`. */
export interface ConversationLaunch {
  readonly model: string | null;
  readonly effort: LaunchRequest["effort"] | null;
  readonly permissionMode: LaunchRequest["permissionMode"];
}

/**
 * Mend's HTTP API as `mend acp` uses it: the typed client of `@mend/api-contracts` with this
 * machine's login, and one session's conversation stream. Every failure is one of three: signed
 * out, refused in Mend's words, or unreachable.
 */
export interface MendApiShape {
  /** Read the login again; the next call signs in with it. */
  readonly reloadLogin: Effect.Effect<void, MendAuthRequired>;
  /** The page of one session in Mend's web app, for a link in the tool. */
  readonly sessionUrl: (sessionId: SessionId) => Effect.Effect<string, MendAuthRequired>;
  readonly projects: Effect.Effect<ReadonlyArray<ProjectFacts>, MendError>;
  readonly projectSessions: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<SessionFacts>, MendError>;
  readonly handoffTerms: (projectId: ProjectId) => Effect.Effect<HandoffTerms, MendError>;
  /** Hand a checkout's bundle off into a new session held with no agent. */
  readonly handOff: (
    projectId: ProjectId,
    harness: string,
    bundle: Uint8Array,
  ) => Effect.Effect<HandoffFacts, MendError>;
  readonly launchConversation: (
    sessionId: SessionId,
    launch: ConversationLaunch,
  ) => Effect.Effect<void, MendError>;
  readonly session: (sessionId: SessionId) => Effect.Effect<SessionFacts, MendError>;
  /** Send a turn; a message Mend took as a steer instead is refused. */
  readonly sendTurn: (
    sessionId: SessionId,
    message: SendSessionMessageRequest,
  ) => Effect.Effect<TurnFacts, MendError>;
  readonly interruptTurn: (turnId: AgentTurnId) => Effect.Effect<void, MendError>;
  readonly turns: (sessionId: SessionId) => Effect.Effect<ReadonlyArray<TurnFacts>, MendError>;
  /** One page of the item change feed after `after` (`seq`), at most `limit` items. */
  readonly items: (
    sessionId: SessionId,
    after: number,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<AgentItem>, MendError>;
  readonly requests: (
    sessionId: SessionId,
  ) => Effect.Effect<ReadonlyArray<AgentRequest>, MendError>;
  readonly respond: (
    requestId: AgentRequestId,
    answer: RespondAgentRequest,
  ) => Effect.Effect<AgentRequest, MendError>;
  readonly models: Effect.Effect<ReadonlyArray<HarnessModelCatalog>, MendError>;
  /**
   * One session's conversation as it happens (`GET /api/sessions/:id/stream`). It reconnects by
   * itself with `Last-Event-ID`, says `resync` when it missed something, and fails only when Mend
   * refuses it.
   */
  readonly conversation: (
    sessionId: SessionId,
  ) => Stream.Stream<ConversationEvent, MendAuthRequired | MendRefused>;
}

/** How long a conversation stream may say nothing before it is opened again; Mend says something every 20 s. */
const STREAM_IDLE = Duration.seconds(45);

const isTagged = (value: unknown): value is { readonly _tag: string } =>
  Predicate.hasProperty(value, "_tag") && Predicate.isString(value._tag);

const messageOf = (value: unknown): string | null =>
  Predicate.hasProperty(value, "message") &&
  Predicate.isString(value.message) &&
  value.message !== ""
    ? value.message
    : null;

const statusOf = (value: unknown): number | null => {
  if (!Predicate.hasProperty(value, "response")) return null;
  const response = value.response;
  return Predicate.hasProperty(response, "status") && Predicate.isNumber(response.status)
    ? response.status
    : null;
};

/** One typed call's failure as one of `MendError`. */
const failureOf =
  (operation: string, server: string) =>
  (error: unknown): MendError => {
    if (!isTagged(error))
      return new MendUnreachable({
        operation,
        message: `Mend at ${server} did not answer`,
        cause: error,
      });
    if (error._tag === "Unauthorized" || statusOf(error) === 401)
      return new MendAuthRequired({
        message: messageOf(error) ?? "Mend did not accept this login",
      });
    if (error._tag === "HttpClientError")
      return new MendUnreachable({
        operation,
        message: `Mend at ${server} did not answer · is the server up, and is MEND_URL or mend login pointing at it?`,
        cause: error,
      });
    if (error._tag === "SchemaError")
      return new MendUnreachable({
        operation,
        message: `Mend at ${server} answered ${operation} in a shape this mend cannot read · update mend`,
        cause: error,
      });
    return new MendRefused({
      operation,
      tag: error._tag,
      message: messageOf(error) ?? `${operation} was refused (${error._tag})`,
    });
  };

const baseUrlOf = (login: MendLogin): string => login.url.replace(/\/+$/, "");

const make: Effect.Effect<MendApiShape, never, AcpLogin | HttpClient.HttpClient> = Effect.gen(
  function* () {
    const acpLogin = yield* AcpLogin;
    const http = yield* HttpClient.HttpClient;
    const current = yield* Ref.make<Option.Option<{ login: MendLogin; client: MendApiClient }>>(
      Option.none(),
    );

    const signIn = (login: MendLogin) =>
      makeMendApiClient({
        // The contract's paths begin with /api.
        baseUrl: baseUrlOf(login),
        transformClient: (client) =>
          login.token === null
            ? client
            : HttpClient.mapRequest(
                client,
                HttpClientRequest.bearerToken(Redacted.value(login.token)),
              ),
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.tap((client) => Ref.set(current, Option.some({ login, client }))),
        Effect.map((client) => ({ login, client })),
      );

    const reloadLogin = Effect.fn("MendApi.reloadLogin")(function* () {
      // A login read again replaces the last: one that fails leaves no credential to fall back on.
      yield* Ref.set(current, Option.none());
      const login = yield* acpLogin.read.pipe(
        Effect.mapError((error) => new MendAuthRequired({ message: error.message })),
      );
      // No token is no login, whatever the server URL says and whether it answers.
      if (login.token === null || Redacted.value(login.token).trim() === "")
        return yield* new MendAuthRequired({ message: "this machine has no Mend login" });
      return yield* signIn(login);
    });

    const signedIn = Effect.flatMap(Ref.get(current), (held) =>
      Option.isSome(held) ? Effect.succeed(held.value) : reloadLogin(),
    );

    /** One typed call, its failure as `MendError`. */
    const call = <A>(
      operation: string,
      run: (client: MendApiClient) => Effect.Effect<A, unknown>,
    ): Effect.Effect<A, MendError> =>
      signedIn.pipe(
        Effect.flatMap(({ client, login }) =>
          run(client).pipe(Effect.mapError(failureOf(operation, baseUrlOf(login)))),
        ),
      );

    const sessionUrl = (sessionId: SessionId) =>
      signedIn.pipe(Effect.map(({ login }) => `${baseUrlOf(login)}/sessions/${sessionId}`));

    const conversation = (sessionId: SessionId) =>
      Stream.unwrap(
        signedIn.pipe(
          Effect.map(({ login }) =>
            sseStream({
              url: `${baseUrlOf(login)}/api/sessions/${encodeURIComponent(sessionId)}/stream`,
              schema: ConversationEvent,
              headers:
                login.token === null
                  ? {}
                  : { authorization: `Bearer ${Redacted.value(login.token)}` },
              idleTimeout: STREAM_IDLE,
              connect: (request) =>
                http
                  .execute(
                    HttpClientRequest.get(request.url).pipe(
                      HttpClientRequest.setHeaders(request.headers),
                    ),
                  )
                  .pipe(
                    Effect.map(
                      (response): SseOpened => ({
                        status: response.status,
                        body: response.stream.pipe(
                          Stream.mapError((cause) => new SseConnectionError({ cause })),
                        ),
                      }),
                    ),
                    Effect.mapError((cause) => new SseConnectionError({ cause })),
                  ),
            }),
          ),
        ),
      ).pipe(
        Stream.map((message) => message.data),
        Stream.mapError((error) =>
          error instanceof MendAuthRequired
            ? error
            : error._tag === "SseRefusedError" && error.status === 401
              ? new MendAuthRequired({ message: "Mend did not accept this login" })
              : error._tag === "SseRefusedError"
                ? new MendRefused({
                    operation: "conversation stream",
                    tag: null,
                    message: `Mend refused the conversation stream (${error.status})`,
                  })
                : new MendRefused({
                    operation: "conversation stream",
                    tag: null,
                    message: "The conversation stream sent a frame too large to read",
                  }),
        ),
      );

    return {
      reloadLogin: reloadLogin().pipe(Effect.asVoid),
      sessionUrl,
      projects: call("projects", (client) => client.projects.list()),
      projectSessions: (projectId) =>
        call("project detail", (client) =>
          client.projects.detail({ params: { id: projectId }, query: {} }),
        ).pipe(Effect.map((detail) => detail.sessions.map((session) => sessionFactsOf(session)))),
      handoffTerms: (projectId) =>
        call("handoff terms", (client) => client.handoffs.terms({ params: { id: projectId } })),
      handOff: (projectId, harness, bundle) =>
        call("handoff", (client) =>
          client.handoffs.receive({
            params: { id: projectId },
            query: { harness, hold: "true" },
            payload: bundle,
          }),
        ).pipe(
          Effect.map(
            (received: HandoffReceived): HandoffFacts => ({
              sessionId: received.session.id,
              worktreeId: received.worktree.id,
              worktreeName: received.worktree.name,
              replayed: received.replayed,
            }),
          ),
        ),
      launchConversation: (sessionId, launch) =>
        call("launch", (client) =>
          client.sessions.launch({
            params: { id: sessionId },
            payload: new LaunchRequest({
              mode: "protocol",
              ...(launch.model === null ? {} : { model: launch.model }),
              ...(launch.effort === null ? {} : { effort: launch.effort }),
              ...(launch.permissionMode === undefined
                ? {}
                : { permissionMode: launch.permissionMode }),
            }),
          }),
        ).pipe(Effect.asVoid),
      session: (sessionId) =>
        call("session", (client) =>
          client.sessions.detail({ params: { id: sessionId }, query: { resources: "omit" } }),
        ).pipe(Effect.map((detail) => sessionFactsOf(detail.session, detail.processes))),
      sendTurn: (sessionId, message) =>
        call("message", (client) =>
          client.sessions.sendMessage({ params: { id: sessionId }, payload: message }),
        ).pipe(
          Effect.flatMap((result: SessionMessageResult) =>
            result._tag === "Turn"
              ? Effect.succeed(result.turn)
              : Effect.fail(
                  new MendRefused({
                    operation: "message",
                    tag: "Steer",
                    message: result.explanation,
                  }),
                ),
          ),
        ),
      interruptTurn: (turnId) =>
        call("interrupt", (client) => client.sessions.interruptTurn({ params: { id: turnId } })),
      turns: (sessionId) =>
        call("turns", (client) => client.sessions.listTurns({ params: { id: sessionId } })),
      items: (sessionId, after, limit) =>
        call("items", (client) =>
          client.sessions.listItems({
            params: { id: sessionId },
            query: { after: String(after), limit: String(limit) },
          }),
        ),
      requests: (sessionId) =>
        call("requests", (client) =>
          client.sessions.listAgentRequests({ params: { id: sessionId }, query: {} }),
        ),
      respond: (requestId, answer) =>
        call("respond", (client) =>
          "decision" in answer
            ? client.sessions.respondAgentRequest({
                params: { id: requestId },
                payload: { decision: answer.decision },
              })
            : client.sessions.respondAgentRequest({
                params: { id: requestId },
                payload: { answers: answer.answers },
              }),
        ),
      models: call("models", (client) => client.harnessModels.list()),
      conversation,
    } satisfies MendApiShape;
  },
);

export class MendApi extends Context.Service<MendApi, MendApiShape>()("@mend/acp/MendApi") {
  static readonly layer: Layer.Layer<MendApi, never, AcpLogin | HttpClient.HttpClient> =
    Layer.effect(MendApi, make);
}
