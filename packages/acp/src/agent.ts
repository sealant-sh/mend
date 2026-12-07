import {
  Cause,
  Context,
  Effect,
  FiberSet,
  type FileSystem,
  Layer,
  type Path,
  Predicate,
  Stream,
} from "effect";
import type { HttpClient } from "effect/http";
import type { Stdio } from "effect/Stdio";

import type { SessionBridge } from "./bridge.ts";
import { Bridges } from "./bridges.ts";
import type { CheckoutCapture } from "./capture.ts";
import { MendApi } from "./mend-api.ts";
import {
  ACP_PROTOCOL_VERSION,
  AUTH_REQUIRED_MESSAGE,
  AUTH_REQUIRED_TERMINAL_MESSAGE,
  AttachParams,
  AuthenticateParams,
  authRequired,
  decodeParams,
  invalidParams,
  ListParams,
  NewSessionParams,
  PromptParams,
  RpcCode,
  RpcFailure,
  type RpcErrorObject,
  SessionRefParams,
  SetConfigOptionParams,
  SetModelParams,
  SetModeParams,
} from "./protocol.ts";
import { type AcpLogin, AcpSettings } from "./settings.ts";
import { AcpWire, type Inbound } from "./wire.ts";

/** The one sign-in method: `mend login`, in a terminal. */
const MEND_LOGIN = {
  id: "mend-login",
  name: "Mend login",
  description: "Run `mend login` in a terminal",
};

/** The same, for a tool that can run the agent's own command in a terminal (ACP terminal auth). */
const MEND_LOGIN_TERMINAL = {
  ...MEND_LOGIN,
  id: "mend-login-terminal",
  type: "terminal",
  args: ["--login"],
};

/** Whether the client said it can run the agent's command in a terminal for sign-in. */
const terminalAuthOf = (params: unknown): boolean => {
  const capabilities = Predicate.hasProperty(params, "clientCapabilities")
    ? params.clientCapabilities
    : null;
  const auth = Predicate.hasProperty(capabilities, "auth") ? capabilities.auth : null;
  return Predicate.hasProperty(auth, "terminal") && auth.terminal === true;
};

/** What `session/new`, `session/load` and `session/resume` answer: the options, and the id when new. */
const sessionResponse = (localId: string | null, bridge: SessionBridge) =>
  bridge.state.pipe(
    Effect.map((state) => ({ ...(localId === null ? {} : { sessionId: localId }), ...state })),
  );

const notInitialized = new RpcFailure({
  code: RpcCode.invalidRequest,
  message: "The connection is not initialized: send initialize first",
});

const make: Effect.Effect<AcpAgent["Service"], never, AcpWire | Bridges | MendApi | AcpSettings> =
  Effect.gen(function* () {
    const wire = yield* AcpWire;
    const bridges = yield* Bridges;
    const mend = yield* MendApi;
    const settings = yield* AcpSettings;
    let initialized = false;
    // The tool runs `mend acp … --login` itself and names that command beside our error.
    let terminalAuth = false;

    /** Our error as the tool shows it: one sign-in command, never two. */
    const wordsOf = (error: RpcErrorObject): RpcErrorObject =>
      terminalAuth && error.code === RpcCode.authRequired
        ? {
            ...error,
            message: error.message.replace(AUTH_REQUIRED_MESSAGE, AUTH_REQUIRED_TERMINAL_MESSAGE),
          }
        : error;

    const initialize = (params: unknown) =>
      Effect.sync(() => {
        initialized = true;
        terminalAuth = terminalAuthOf(params);
        return {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: false, audio: false, embeddedContext: true },
            mcpCapabilities: { http: false, sse: false },
            sessionCapabilities: { list: {}, resume: {} },
          },
          authMethods: terminalAuth ? [MEND_LOGIN, MEND_LOGIN_TERMINAL] : [MEND_LOGIN],
          agentInfo: { name: "mend", title: "Mend", version: settings.version },
        };
      });

    /** One request's answer; an expected failure is a JSON-RPC error with Mend's words. */
    const answer = (method: string, params: unknown): Effect.Effect<unknown, RpcFailure> => {
      if (method === "initialize") return initialize(params);
      if (!initialized) return Effect.fail(notInitialized);
      switch (method) {
        case "authenticate":
          return decodeParams(AuthenticateParams)(params).pipe(
            Effect.andThen(
              mend.reloadLogin.pipe(Effect.mapError((error) => authRequired(error.message))),
            ),
            Effect.andThen(bridges.checkLogin),
            Effect.as({}),
          );
        case "session/new":
          return Effect.gen(function* () {
            const { cwd } = yield* decodeParams(NewSessionParams)(params);
            yield* bridges.checkLogin;
            const bridge = yield* bridges.create(cwd);
            return yield* sessionResponse(bridge.localId, bridge);
          });
        case "session/load":
        case "session/resume":
          return Effect.gen(function* () {
            const { sessionId, cwd } = yield* decodeParams(AttachParams)(params);
            yield* bridges.checkLogin;
            const bridge = yield* bridges.open(
              sessionId,
              cwd,
              method === "session/load" ? "loaded" : "resumed",
            );
            return yield* sessionResponse(null, bridge);
          });
        case "session/list":
          return Effect.gen(function* () {
            const { cwd, cursor } = yield* decodeParams(ListParams)(params);
            // This agent never hands out a cursor: one page holds every session.
            if (cursor !== undefined) return yield* invalidParams("Unknown cursor");
            yield* bridges.checkLogin;
            return { sessions: yield* bridges.list(cwd ?? null) };
          });
        case "session/prompt":
          return Effect.gen(function* () {
            const { sessionId, prompt } = yield* decodeParams(PromptParams)(params);
            const bridge = yield* bridges.get(sessionId);
            return { stopReason: yield* bridge.prompt(prompt) };
          });
        case "session/set_config_option":
          return Effect.gen(function* () {
            const { sessionId, configId, value } =
              yield* decodeParams(SetConfigOptionParams)(params);
            if (typeof value !== "string")
              return yield* invalidParams(`${configId} takes one of its values`);
            const bridge = yield* bridges.get(sessionId);
            return { configOptions: yield* bridge.setConfig(configId, value) };
          });
        case "session/set_mode":
          return Effect.gen(function* () {
            const { sessionId, modeId } = yield* decodeParams(SetModeParams)(params);
            const bridge = yield* bridges.get(sessionId);
            yield* bridge.setConfig("mode", modeId);
            return {};
          });
        case "session/set_model":
          return Effect.gen(function* () {
            const { sessionId, modelId } = yield* decodeParams(SetModelParams)(params);
            const bridge = yield* bridges.get(sessionId);
            yield* bridge.setConfig("model", modelId);
            return {};
          });
        default:
          return Effect.fail(
            new RpcFailure({
              code: RpcCode.methodNotFound,
              message: `Method not found: ${method}`,
            }),
          );
      }
    };

    const notified = (method: string, params: unknown): Effect.Effect<void> => {
      if (method !== "session/cancel") return Effect.void;
      return decodeParams(SessionRefParams)(params).pipe(
        Effect.flatMap(({ sessionId }) => bridges.get(sessionId)),
        Effect.flatMap((bridge) => bridge.cancel),
        Effect.ignore,
      );
    };

    const respondTo = (request: Extract<Inbound, { readonly _tag: "Request" }>) =>
      answer(request.method, request.params).pipe(
        Effect.matchCauseEffect({
          onSuccess: (result) => wire.respond(request.id, result),
          onFailure: (cause) => {
            const failure = Cause.findErrorOption(cause);
            if (failure._tag === "Some")
              return wire.respondError(request.id, wordsOf(failure.value.wire));
            if (Cause.hasInterruptsOnly(cause)) return Effect.void;
            return Effect.logError(`mend acp: ${request.method} failed unexpectedly`, cause).pipe(
              Effect.andThen(
                wire.respondError(request.id, {
                  code: RpcCode.internalError,
                  message: "Internal error",
                }),
              ),
            );
          },
        }),
      );

    const run = Effect.scoped(
      Effect.gen(function* () {
        // Every request runs on its own; the set ends them all when the connection closes.
        const requests = yield* FiberSet.make<void>();
        yield* wire.inbound.pipe(
          Stream.runForEach((message) =>
            message._tag === "Request"
              ? FiberSet.run(requests, respondTo(message)).pipe(Effect.asVoid)
              : notified(message.method, message.params),
          ),
        );
      }),
    );

    return AcpAgent.of({ run });
  });

/**
 * `mend acp` as an ACP agent: it answers the tool's requests over `AcpWire` until stdin closes.
 * Each request runs in its own fiber, so a `session/cancel` is never queued behind the prompt it
 * stops. Closing stdin ends the connection; the Mend sessions it drove keep running.
 */
export class AcpAgent extends Context.Service<
  AcpAgent,
  {
    /** Answer the tool until stdin closes. */
    readonly run: Effect.Effect<void>;
  }
>()("@mend/acp/AcpAgent") {
  static readonly layerNoDeps: Layer.Layer<
    AcpAgent,
    never,
    AcpWire | Bridges | MendApi | AcpSettings
  > = Layer.effect(AcpAgent, make);

  /**
   * The agent with every service of `mend acp` provided: what the CLI runs. Stdio, HTTP, the file
   * system, the login, the settings and the checkout capture are the CLI's to supply.
   */
  static readonly layer: Layer.Layer<
    AcpAgent,
    never,
    | AcpLogin
    | AcpSettings
    | Stdio
    | HttpClient.HttpClient
    | FileSystem.FileSystem
    | Path.Path
    | CheckoutCapture
  > = AcpAgent.layerNoDeps.pipe(
    Layer.provide(Layer.mergeAll(Bridges.layer, MendApi.layer, AcpWire.layer)),
  );
}
