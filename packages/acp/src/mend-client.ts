import { makeMendApiClient, type MendApiClient } from "@mend/api-contracts";
import { redactUrlCredentials } from "@mend/domain/workbench";
import { Effect, Option, Predicate, Redacted, Ref, Schema } from "effect";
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
  /** The refusal's own reason, when it names one (`HandoffRefused`'s `base-unknown`). */
  reason: Schema.optionalKey(Schema.String),
  message: Schema.String,
}) {}

/** Mend could not be reached, or its answer could not be read. */
export class MendUnreachable extends Schema.TaggedError<MendUnreachable>()("MendUnreachable", {
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export type MendError = MendAuthRequired | MendRefused | MendUnreachable;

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

/** Mend's own words, with the user name and password of any URL in them taken out. */
const said = (text: string | null) => (text === null ? null : redactUrlCredentials(text));

/**
 * One typed call's failure as one of `MendError`. Every message names the server without the user
 * name or password a login URL may carry, and so does any URL in Mend's own words: a tool shows these
 * messages and may keep them (pi writes them into its session file).
 */
const failureOf =
  (operation: string, loginServer: string) =>
  (error: unknown): MendError => {
    const server = redactUrlCredentials(loginServer);
    if (!isTagged(error))
      return new MendUnreachable({
        operation,
        message: `Mend at ${server} did not answer`,
        cause: error,
      });
    if (error._tag === "Unauthorized" || statusOf(error) === 401)
      return new MendAuthRequired({
        message: said(messageOf(error)) ?? "Mend did not accept this login",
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
      ...(Predicate.hasProperty(error, "reason") && Predicate.isString(error.reason)
        ? { reason: error.reason }
        : {}),
      message: said(messageOf(error)) ?? `${operation} was refused (${error._tag})`,
    });
  };

export const baseUrlOf = (login: MendLogin): string => login.url.replace(/\/+$/, "");

/** The login a call signs in with, and the typed client signed in with it. */
export interface SignedIn {
  readonly login: MendLogin;
  readonly client: MendApiClient;
}

/**
 * This machine's login turned into typed calls on Mend's HTTP API, shared by the services that
 * read Mend (`MendApi`, `StatusSource`). The login is read on the first call and kept until
 * `reloadLogin`; every failure is one of `MendError`.
 */
export interface MendCaller {
  /** Read the login again; the next call signs in with it. */
  readonly reloadLogin: Effect.Effect<SignedIn, MendAuthRequired>;
  /** The login held, read first when none is. */
  readonly signedIn: Effect.Effect<SignedIn, MendAuthRequired>;
  /** One typed call, its failure as `MendError`. */
  readonly call: <A>(
    operation: string,
    run: (client: MendApiClient) => Effect.Effect<A, unknown>,
  ) => Effect.Effect<A, MendError>;
}

export const makeMendCaller: Effect.Effect<MendCaller, never, AcpLogin | HttpClient.HttpClient> =
  Effect.gen(function* () {
    const acpLogin = yield* AcpLogin;
    const http = yield* HttpClient.HttpClient;
    const current = yield* Ref.make<Option.Option<SignedIn>>(Option.none());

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
        Effect.map((client): SignedIn => ({ login, client })),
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

    const call = <A>(
      operation: string,
      run: (client: MendApiClient) => Effect.Effect<A, unknown>,
    ): Effect.Effect<A, MendError> =>
      signedIn.pipe(
        Effect.flatMap(({ client, login }) =>
          run(client).pipe(Effect.mapError(failureOf(operation, baseUrlOf(login)))),
        ),
      );

    return { reloadLogin: reloadLogin(), signedIn, call };
  });
