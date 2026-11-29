/**
 * One client for Mend's server-sent event streams (`GET /api/events`, `GET /api/sessions/:id/stream`),
 * for every client app: web, desktop, CLI, VS Code, the t3 gateway and mobile. It imports nothing
 * but `effect`, and takes the `fetch` to use, so it runs anywhere a streaming `fetch` does: a
 * browser, Node, or React Native's `expo/fetch`. A caller that speaks HTTP through Effect's
 * `HttpClient` hands it `connect` instead.
 *
 * It reconnects on its own, after a jittered exponential wait that starts again from the shortest
 * once a frame arrives. Every reconnect sends `Last-Event-ID`: the last frame's id, or `0` when no
 * frame had one yet, so the server always says (`resync`) when the client may have missed
 * something. It stops when the server refuses the stream (a 4xx other than 408 and 429), when the
 * caller interrupts it, or when the caller's `AbortSignal` fires.
 */
import { type Duration, Effect, Fiber, Ref, Result, Schedule, Schema, Stream } from "effect";
import { Sse } from "effect/encoding";

/** What the client reads of a `fetch` response; the platform's and `expo/fetch`'s both fit. */
export interface SseResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly body: ReadableStream<Uint8Array> | null;
}

/** The `fetch` the client opens each connection with. */
export type SseFetch = (
  url: string,
  init: { readonly headers: Record<string, string>; readonly signal: AbortSignal },
) => Promise<SseResponse>;

/** One connection's request: where, and every header it must carry. */
export interface SseRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** One connection's answer: its status, and its body as bytes when it has one. */
export interface SseOpened {
  readonly status: number;
  readonly body: Stream.Stream<Uint8Array, SseConnectionError> | null;
}

/**
 * Opens one connection, in place of `fetch`: for a caller whose HTTP goes through Effect (its
 * tracing, its test doubles). Interrupting the effect, or the body, closes the connection.
 */
export type SseConnect = (request: SseRequest) => Effect.Effect<SseOpened, SseConnectionError>;

export type SseHeaders = Readonly<Record<string, string>>;

/**
 * What happened beneath the frames, for a client that shows whether it is connected:
 *
 * - `opened`: the server answered and the stream is being read.
 * - `heard`: bytes arrived on it, a heartbeat comment included.
 * - `lost`: it ended, failed or went quiet; it is opened again after a wait.
 */
export type SseConnectionEvent =
  | { readonly _tag: "opened" }
  | { readonly _tag: "heard" }
  | { readonly _tag: "lost" };

export interface SseOptions<A> {
  readonly url: string;
  /** How each frame's `data:` decodes, from its JSON: `MendEvent`, `ConversationEvent`. */
  readonly schema: Schema.Decoder<A>;
  /** Defaults to the global `fetch`. */
  readonly fetch?: SseFetch | undefined;
  /** Opens each connection instead of `fetch`, when given. */
  readonly connect?: SseConnect | undefined;
  /** Sent on every connection; an effect is run again for each one (a token that rotates). */
  readonly headers?: SseHeaders | Effect.Effect<SseHeaders> | undefined;
  /** Where to resume from on the first connection. */
  readonly lastEventId?: string | undefined;
  /** The first wait before a reconnect (default 500 ms), doubled up to `maxDelay` (15 s). */
  readonly baseDelay?: Duration.Input | undefined;
  readonly maxDelay?: Duration.Input | undefined;
  /**
   * A connection that answers nothing for this long, not even a heartbeat, is dropped and opened
   * again: a laptop that slept or changed networks leaves one open that nothing will ever close.
   * Set it above the server's heartbeat (25 s on `/api/events`, 20 s on a conversation). None by
   * default.
   */
  readonly idleTimeout?: Duration.Input | undefined;
  /** A frame whose data did not decode; it is dropped. Logged as a warning by default. */
  readonly onMalformed?: ((frame: SseMalformed) => Effect.Effect<void>) | undefined;
  /** Each change of the connection beneath the frames. */
  readonly onConnection?: ((event: SseConnectionEvent) => Effect.Effect<void>) | undefined;
}

/** One decoded frame: its `id:`, when the server sent one, and its data. */
export interface SseMessage<A> {
  readonly id: string | undefined;
  readonly data: A;
}

export interface SseMalformed {
  readonly id: string | undefined;
  readonly event: string;
  readonly data: string;
  readonly error: Schema.SchemaError;
}

/** The server answered with a status that reconnecting would not change. */
export class SseRefusedError extends Schema.TaggedError<SseRefusedError>()("SseRefusedError", {
  status: Schema.Number,
}) {
  override get message() {
    return `the event stream was refused with status ${this.status}`;
  }
}

/** The connection could not be opened, or broke while it was read; it is opened again. */
export class SseConnectionError extends Schema.TaggedError<SseConnectionError>()(
  "SseConnectionError",
  { cause: Schema.Defect() },
) {}

/** The server ended the stream, or it went quiet; it is opened again. Never seen outside. */
class SseEnded extends Schema.TaggedError<SseEnded>()("SseEnded", {}) {}

/** Why a stream stopped for good: refused, or a frame larger than the parser allows. */
export type SseStreamError = SseRefusedError | Sse.SseError;

type Attempt = SseStreamError | SseConnectionError | SseEnded | Sse.Retry;

/** 408 and 429 ask the client to come back; every other 4xx says the stream is not theirs. */
const refuses = (status: number) =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;

const isFinal = (error: Attempt): error is SseStreamError =>
  error._tag === "SseRefusedError" || error._tag === "SseError";

const globalFetch: SseFetch = (url, init) => globalThis.fetch(url, init);

/** `connect` over a `fetch`: the body read until it ends or the stream is interrupted. */
export const connectWithFetch =
  (fetch: SseFetch): SseConnect =>
  (request) =>
    Effect.tryPromise({
      try: (signal) => fetch(request.url, { headers: { ...request.headers }, signal }),
      catch: (cause) => new SseConnectionError({ cause }),
    }).pipe(
      Effect.map((response): SseOpened => {
        const body = response.body;
        return {
          status: response.status,
          body:
            !response.ok || body === null
              ? null
              : Stream.fromReadableStream({
                  evaluate: () => body,
                  onError: (cause) => new SseConnectionError({ cause }),
                }),
        };
      }),
    );

/**
 * The stream's frames, decoded, across as many connections as it takes. It ends only when it is
 * interrupted, or fails with `SseStreamError`.
 */
export const sseStream = <A>(
  options: SseOptions<A>,
): Stream.Stream<SseMessage<A>, SseStreamError> => {
  const connect = options.connect ?? connectWithFetch(options.fetch ?? globalFetch);
  const decodeData = Schema.decodeUnknownResult(Schema.fromJsonString(options.schema));
  const onMalformed =
    options.onMalformed ??
    ((frame: SseMalformed) =>
      Effect.logWarning("an event stream frame did not decode; dropped").pipe(
        Effect.annotateLogs({ url: options.url, event: frame.event, issue: frame.error.message }),
      ));
  const tell = options.onConnection ?? (() => Effect.void);
  const headersOf: Effect.Effect<SseHeaders> =
    options.headers === undefined
      ? Effect.succeed({})
      : Effect.isEffect(options.headers)
        ? options.headers
        : Effect.succeed(options.headers);
  const reconnect = Schedule.min([
    Schedule.exponential(options.baseDelay ?? "500 millis"),
    Schedule.spaced(options.maxDelay ?? "15 seconds"),
  ]).pipe(Schedule.jittered);
  const idle = options.idleTimeout;
  const quiet = (cause: string) => Effect.fail(new SseConnectionError({ cause }));

  return Stream.unwrap(
    Effect.gen(function* () {
      const lastEventId = yield* Ref.make(options.lastEventId);
      // Once a connection has been read, every later one says where it got to.
      const openedOnce = yield* Ref.make(false);
      const open = Stream.unwrap(
        Effect.gen(function* () {
          const heardTo = yield* Ref.get(lastEventId);
          const resumeFrom = heardTo ?? ((yield* Ref.get(openedOnce)) ? "0" : undefined);
          const headers: Record<string, string> = {
            accept: "text/event-stream",
            "cache-control": "no-cache",
            ...(yield* headersOf),
            ...(resumeFrom === undefined ? {} : { "last-event-id": resumeFrom }),
          };
          const connecting = connect({ url: options.url, headers });
          const response = yield* idle === undefined
            ? connecting
            : connecting.pipe(
                Effect.timeoutOrElse({
                  duration: idle,
                  orElse: () => quiet("no answer"),
                }),
              );
          if (refuses(response.status))
            return yield* new SseRefusedError({ status: response.status });
          const body = response.body;
          if (response.status < 200 || response.status >= 300 || body === null)
            return yield* new SseConnectionError({ cause: `status ${response.status}` });
          yield* Ref.set(openedOnce, true);
          yield* tell({ _tag: "opened" });
          const heard = body.pipe(Stream.tap(() => tell({ _tag: "heard" })));
          // A body that goes quiet ends, and is opened again like one the server ended.
          return idle === undefined ? heard : heard.pipe(Stream.timeout(idle));
        }),
      ).pipe(
        Stream.decodeText,
        Stream.pipeThroughChannel(Sse.decode()),
        Stream.tap((frame) =>
          frame.id === undefined ? Effect.void : Ref.set(lastEventId, frame.id),
        ),
        Stream.concat(Stream.fail(new SseEnded())),
      );
      return open.pipe(
        Stream.retry(($) =>
          $(reconnect).pipe(
            Schedule.tap(({ input }: { readonly input: Attempt }) =>
              isFinal(input) ? Effect.fail(input) : tell({ _tag: "lost" }),
            ),
          ),
        ),
      );
    }),
  ).pipe(
    // The schedule never runs out, so only a final error leaves the retry.
    Stream.catch((error: Attempt) => (isFinal(error) ? Stream.fail(error) : Stream.die(error))),
    Stream.filterMapEffect((frame) => {
      const decoded = decodeData(frame.data);
      return decoded._tag === "Success"
        ? Effect.succeed(Result.succeed<SseMessage<A>>({ id: frame.id, data: decoded.success }))
        : onMalformed({ ...frame, error: decoded.failure }).pipe(Effect.as(Result.fail(frame)));
    }),
  );
};

export interface SseSubscription {
  /** Ends the stream now; the same as aborting the `signal` it was given. */
  readonly close: () => void;
  /** Settles once the stream has stopped: closed, refused, or after `onError`. */
  readonly done: Promise<void>;
}

/**
 * `sseStream` for code outside Effect (a React effect, a CLI loop). `onMessage` runs for each frame
 * in order; `onError` once, when the stream stops for good. Aborting `signal`, or `close()`, ends
 * it without calling `onError`.
 */
export const subscribeSse = <A>(
  options: Omit<SseOptions<A>, "onConnection"> & {
    readonly signal?: AbortSignal | undefined;
    readonly onMessage: (message: SseMessage<A>) => void;
    readonly onError?: ((error: SseStreamError) => void) | undefined;
    readonly onConnection?: ((event: SseConnectionEvent) => void) | undefined;
  },
): SseSubscription => {
  const onConnection = options.onConnection;
  const fiber = Effect.runFork(
    sseStream({
      ...options,
      onConnection:
        onConnection === undefined ? undefined : (event) => Effect.sync(() => onConnection(event)),
    }).pipe(
      Stream.runForEach((message) => Effect.sync(() => options.onMessage(message))),
      Effect.catch((error) => Effect.sync(() => options.onError?.(error))),
    ),
  );
  const close = () => {
    Effect.runFork(Fiber.interrupt(fiber));
  };
  if (options.signal?.aborted === true) close();
  else options.signal?.addEventListener("abort", close, { once: true });
  const done = new Promise<void>((resolve) => {
    fiber.addObserver(() => {
      options.signal?.removeEventListener("abort", close);
      resolve();
    });
  });
  return { close, done };
};
