import { makeMendApiClient, type MendApiClient } from "@mend/api-contracts";
import { MendEvent } from "@mend/api-contracts/events";
import { SseConnectionError, type SseOpened, sseStream } from "@mend/api-contracts/sse";
import { WorktreeId } from "@mend/domain";
import { redactUrlCredentials } from "@mend/domain/workbench";
import {
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Redacted,
  Ref,
  Result,
  Schema,
  Stream,
} from "effect";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

import { AcpLogin } from "../settings.ts";
import {
  MirrorSource,
  type MirrorSourceShape,
  NoCaptureYet,
  RawBusy,
  type RawError,
  RawMissing,
  RawPreparing,
  RawTooLarge,
  type SourceEvent,
  SourceUnavailable,
  WorktreeGone,
} from "./source.ts";

/**
 * `MirrorSource` over Mend's HTTP API: the typed client for the listing and the worktree, and
 * plain requests for the two streams the typed client does not stream (`raw` and `/api/events`).
 * `mend acp` builds it from its own signed-in client, so the copy reads with the same login as
 * the chat.
 */
export interface SignedIn {
  /** The server's URL, without a trailing slash: `http://localhost:3105`. */
  readonly server: string;
  /** The headers that sign a plain request in (`authorization`). */
  readonly headers: Readonly<Record<string, string>>;
  /** The typed client, signed in the same way. */
  readonly client: MendApiClient;
}

export interface HttpSourceInput {
  /** The login as it is now: read again for each request, so a new `mend login` is picked up. */
  readonly signIn: Effect.Effect<SignedIn, SourceUnavailable>;
  readonly http: HttpClient.HttpClient;
}

/** How long the events stream may say nothing before it is opened again; Mend says something every 20 s. */
const EVENTS_IDLE = Duration.seconds(45);

/** The words Mend gave for a no-capture-yet listing (`StoreFailure`). */
const NO_CAPTURE = /no registered capture yet/;

const tagOf = (error: unknown): string | null =>
  Predicate.hasProperty(error, "_tag") && Predicate.isString(error._tag) ? error._tag : null;

const messageOf = (error: unknown): string =>
  Predicate.hasProperty(error, "message") && Predicate.isString(error.message)
    ? error.message
    : String(error);

/** Every message names the server without its credentials, and so does any URL in an error. */
const unavailable = (operation: string, server: string) => (error: unknown) =>
  new SourceUnavailable({
    operation,
    message: redactUrlCredentials(
      tagOf(error) === "HttpClientError"
        ? `Mend at ${server} did not answer`
        : tagOf(error) === "Unauthorized"
          ? "Mend did not accept this login"
          : messageOf(error),
    ),
  });

const ErrorBody = Schema.Struct({ _tag: Schema.String });
const decodeErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBody));

/** A refused raw read as the copy's error, by status and the contract's tag in the body. */
const rawRefusal = (
  response: HttpClientResponse.HttpClientResponse,
  server: string,
): Effect.Effect<never, RawError> =>
  Effect.gen(function* () {
    const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    const body = decodeErrorBody(text);
    const tag = body._tag === "Some" ? body.value._tag : null;
    if (tag === "RawFilePreparing") return yield* new RawPreparing();
    // A budget the server keeps per person (`BudgetExceeded`) is a wait, the same as busy.
    if (tag === "RawFileBusy" || tag === "BudgetExceeded" || response.status === 429)
      return yield* new RawBusy();
    if (tag === "RawFileTooLarge" || response.status === 413) return yield* new RawTooLarge();
    if (tag === "RawFileNotFound" || tag === "WorktreeNotFound") return yield* new RawMissing();
    return yield* new SourceUnavailable({
      operation: "raw",
      message:
        response.status === 401
          ? "Mend did not accept this login"
          : redactUrlCredentials(`Mend at ${server} answered a file read with ${response.status}`),
    });
  });

export const makeHttpMirrorSource = (input: HttpSourceInput): MirrorSourceShape => {
  const { http } = input;

  const changedFiles: MirrorSourceShape["changedFiles"] = (worktreeId, from) =>
    input.signIn.pipe(
      Effect.flatMap(({ client, server }) =>
        client.worktrees
          .changedFiles({ params: { id: WorktreeId.make(worktreeId) }, query: { from } })
          .pipe(
            Effect.catchTags({
              WorktreeNotFound: () => Effect.fail(new WorktreeGone({ worktreeId })),
              StoreFailure: (error) =>
                Effect.fail(
                  NO_CAPTURE.test(error.message)
                    ? new NoCaptureYet({ worktreeId })
                    : new SourceUnavailable({ operation: "listing", message: error.message }),
                ),
            }),
            Effect.mapError((error) =>
              error instanceof WorktreeGone ||
              error instanceof NoCaptureYet ||
              error instanceof SourceUnavailable
                ? error
                : unavailable("listing", server)(error),
            ),
          ),
      ),
    );

  const baseSha: MirrorSourceShape["baseSha"] = (worktreeId) =>
    input.signIn.pipe(
      Effect.flatMap(({ client, server }) =>
        client.worktrees.detail({ params: { id: WorktreeId.make(worktreeId) } }).pipe(
          Effect.map((detail) => detail.worktree.baseSha),
          Effect.catchTag("WorktreeNotFound", () => Effect.fail(new WorktreeGone({ worktreeId }))),
          Effect.mapError((error) =>
            error instanceof WorktreeGone || error instanceof SourceUnavailable
              ? error
              : unavailable("worktree", server)(error),
          ),
        ),
      ),
    );

  const raw: MirrorSourceShape["raw"] = (worktreeId, path, captureId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { headers, server } = yield* input.signIn;
        const query = new URLSearchParams({ path, capture: captureId });
        const response = yield* HttpClient.withScope(http)
          .execute(
            HttpClientRequest.get(
              `${server}/api/worktrees/${encodeURIComponent(worktreeId)}/raw?${query}`,
            ).pipe(HttpClientRequest.setHeaders(headers)),
          )
          .pipe(Effect.mapError(unavailable("raw", server)));
        if (response.status !== 200) return yield* rawRefusal(response, server);
        return response.stream.pipe(Stream.mapError(unavailable("raw", server)));
      }),
    );

  const events: MirrorSourceShape["events"] = Stream.unwrap(
    input.signIn.pipe(
      Effect.map(({ headers, server }) =>
        sseStream({
          url: `${server}/api/events`,
          schema: MendEvent,
          headers,
          idleTimeout: EVENTS_IDLE,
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
    Stream.filterMap((message): Result.Result<SourceEvent, null> => {
      const event = message.data;
      if (event.type === "worktree-capture")
        return Result.succeed({ _tag: "Capture", worktreeId: event.worktreeId });
      // A first connection's `opened`, or a reconnect's `resync`: something may have been missed.
      if (event.type === "resync" || event.type === "opened")
        return Result.succeed({ _tag: "Resync" });
      return Result.fail(null);
    }),
    Stream.mapError((error) =>
      error instanceof SourceUnavailable
        ? error
        : new SourceUnavailable({
            operation: "events",
            message:
              error._tag === "SseRefusedError"
                ? `Mend refused the event stream (${error.status})`
                : "The event stream sent a frame too large to read",
          }),
    ),
  );

  return {
    // As `mirror.json` keeps it: never with credentials in it.
    server: Effect.map(input.signIn, (signedIn) => redactUrlCredentials(signedIn.server)),
    changedFiles,
    raw,
    baseSha,
    events,
  };
};

/**
 * The copy's reads with this machine's `mend` login (`AcpLogin`), read again for every request as
 * `MendApi` does. The typed client is made once per login and kept until the login changes.
 */
export const layer: Layer.Layer<MirrorSource, never, AcpLogin | HttpClient.HttpClient> =
  Layer.effect(
    MirrorSource,
    Effect.gen(function* () {
      const login = yield* AcpLogin;
      const http = yield* HttpClient.HttpClient;
      const held = yield* Ref.make<
        Option.Option<{ readonly key: string; readonly signedIn: SignedIn }>
      >(Option.none());
      const signIn = Effect.gen(function* () {
        const read = yield* login.read.pipe(
          Effect.mapError(
            (error) => new SourceUnavailable({ operation: "login", message: error.message }),
          ),
        );
        const server = read.url.replace(/\/+$/, "");
        const token = read.token === null ? null : Redacted.value(read.token);
        const key = `${server} ${token ?? ""}`;
        const cached = yield* Ref.get(held);
        if (Option.isSome(cached) && cached.value.key === key) return cached.value.signedIn;
        const headers: Record<string, string> =
          token === null ? {} : { authorization: `Bearer ${token}` };
        const client = yield* makeMendApiClient({
          // The contract's paths begin with /api.
          baseUrl: server,
          transformClient: (inner) =>
            HttpClient.mapRequest(inner, HttpClientRequest.setHeaders(headers)),
        }).pipe(Effect.provideService(HttpClient.HttpClient, http));
        const signedIn: SignedIn = { server, headers, client };
        yield* Ref.set(held, Option.some({ key, signedIn }));
        return signedIn;
      });
      return MirrorSource.of(makeHttpMirrorSource({ signIn, http }));
    }),
  );
