/**
 * One client for Mend's server-sent event streams (`GET /api/events`, `GET /api/sessions/:id/stream`),
 * for every client app: web, desktop, CLI, VS Code, the t3 gateway and mobile. It imports nothing
 * but `effect`, and takes the `fetch` to use, so it runs anywhere a streaming `fetch` does: a
 * browser, Node, or React Native's `expo/fetch`.
 *
 * It reconnects on its own, sending the last frame's id as `Last-Event-ID`, after a jittered
 * exponential wait that starts again from the shortest once a frame arrives. It stops when the
 * server refuses the stream (a 4xx other than 408 and 429), when the caller interrupts it, or when
 * the caller's `AbortSignal` fires.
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

export type SseHeaders = Readonly<Record<string, string>>;

export interface SseOptions<A> {
  readonly url: string;
  /** How each frame's `data:` decodes, from its JSON: `MendEvent`, `ConversationEvent`. */
  readonly schema: Schema.Decoder<A>;
  /** Defaults to the global `fetch`. */
  readonly fetch?: SseFetch | undefined;
  /** Sent on every connection; an effect is run again for each one (a token that rotates). */
  readonly headers?: SseHeaders | Effect.Effect<SseHeaders> | undefined;
  /** Where to resume from on the first connection. */
  readonly lastEventId?: string | undefined;
  /** The first wait before a reconnect (default 500 ms), doubled up to `maxDelay` (15 s). */
  readonly baseDelay?: Duration.Input | undefined;
  readonly maxDelay?: Duration.Input | undefined;
  /** A frame whose data did not decode; it is dropped. Logged as a warning by default. */
  readonly onMalformed?: ((frame: SseMalformed) => Effect.Effect<void>) | undefined;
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

/** The server ended the stream; it is opened again. Never seen outside this module. */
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

/**
 * The stream's frames, decoded, across as many connections as it takes. It ends only when it is
 * interrupted, or fails with `SseStreamError`.
 */
export const sseStream = <A>(
  options: SseOptions<A>,
): Stream.Stream<SseMessage<A>, SseStreamError> => {
  const fetch = options.fetch ?? globalFetch;
  const decodeData = Schema.decodeUnknownResult(Schema.fromJsonString(options.schema));
  const onMalformed =
    options.onMalformed ??
    ((frame: SseMalformed) =>
      Effect.logWarning("an event stream frame did not decode; dropped").pipe(
        Effect.annotateLogs({ url: options.url, event: frame.event, issue: frame.error.message }),
      ));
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

  return Stream.unwrap(
    Effect.map(Ref.make(options.lastEventId), (lastEventId) => {
      const open = Stream.unwrap(
        Effect.gen(function* () {
          const resumeFrom = yield* Ref.get(lastEventId);
          const headers: Record<string, string> = {
            accept: "text/event-stream",
            "cache-control": "no-cache",
            ...(yield* headersOf),
            ...(resumeFrom === undefined ? {} : { "last-event-id": resumeFrom }),
          };
          const response = yield* Effect.tryPromise({
            try: (signal) => fetch(options.url, { headers, signal }),
            catch: (cause) => new SseConnectionError({ cause }),
          });
          if (refuses(response.status))
            return yield* new SseRefusedError({ status: response.status });
          const body = response.body;
          if (!response.ok || body === null)
            return yield* new SseConnectionError({ cause: `status ${response.status}` });
          return Stream.fromReadableStream({
            evaluate: () => body,
            onError: (cause) => new SseConnectionError({ cause }),
          });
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
              isFinal(input) ? Effect.fail(input) : Effect.void,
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
  options: SseOptions<A> & {
    readonly signal?: AbortSignal | undefined;
    readonly onMessage: (message: SseMessage<A>) => void;
    readonly onError?: ((error: SseStreamError) => void) | undefined;
  },
): SseSubscription => {
  const fiber = Effect.runFork(
    sseStream(options).pipe(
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
