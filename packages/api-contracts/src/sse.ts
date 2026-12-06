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
import {
  Cause,
  type Duration,
  Effect,
  Option,
  Ref,
  Result,
  Schedule,
  Schema,
  Stream,
} from "effect";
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

/**
 * A subscription stopped on a defect: a throw in its own callback, or a bug in the client. It is
 * logged where it happens and told to `onError`, never swallowed.
 */
export class SseStoppedUnexpectedly extends Schema.TaggedError<SseStoppedUnexpectedly>()(
  "SseStoppedUnexpectedly",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "the event stream stopped unexpectedly";
  }
}

/** What `subscribeSse` tells `onError`: the stream stopped for good, or on a defect. */
export type SseSubscriptionError = SseStreamError | SseStoppedUnexpectedly;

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
 * in order; `onError` once, when the stream stops for good: refused, a frame too large, or a defect
 * (a throw in `onMessage`, a bug here), each logged too. Only aborting `signal`, or `close()`, ends
 * it without calling `onError`: a subscription never stops unseen.
 */
export const subscribeSse = <A>(
  options: Omit<SseOptions<A>, "onConnection"> & {
    readonly signal?: AbortSignal | undefined;
    readonly onMessage: (message: SseMessage<A>) => void;
    readonly onError?: ((error: SseSubscriptionError) => void) | undefined;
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
      Effect.catchCause((cause) => {
        // Closed by its caller: nothing to tell.
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const failure = Cause.findErrorOption(cause);
        const error: SseSubscriptionError = Option.isSome(failure)
          ? failure.value
          : new SseStoppedUnexpectedly({ cause: Cause.squash(cause) });
        const logged = Option.isSome(failure)
          ? Effect.logWarning("an event stream stopped", { cause: error.message })
          : Effect.logError("an event stream stopped on a defect", { cause: Cause.pretty(cause) });
        return logged.pipe(
          Effect.annotateLogs({ url: options.url }),
          Effect.andThen(Effect.sync(() => options.onError?.(error))),
        );
      }),
      // A throw in `onError` itself is logged, not lost with the fiber.
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logError("an event stream's onError threw", {
              url: options.url,
              cause: Cause.pretty(cause),
            }),
      ),
    ),
  );
  // A DOM callback, outside any fiber: interrupt the stream's fiber directly, without
  // forking a second fiber to do it.
  const close = () => {
    fiber.interruptUnsafe();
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

/**
 * The waits before `followSse` subscribes again after a stop, the last repeated: long enough that
 * a server refusing the stream is not asked twice a second, short enough that a sign-in made good
 * or a server back from a restart is followed again within half a minute.
 */
export const RESUBSCRIBE_MS: ReadonlyArray<number> = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];

export interface SseFollow {
  /** Ends it for good; the same as aborting the `signal` it was given. */
  readonly close: () => void;
  /**
   * The app is back (focus, online, foreground): a stopped subscription is made again now rather
   * than after its wait. With `restart`, an open one is too: a connection held across a sleep can
   * be dead without knowing it.
   */
  readonly wake: (options?: { readonly restart?: boolean }) => void;
}

/**
 * `subscribeSse` that does not stay stopped. A stream that stops for good (refused, a frame too
 * large, a defect) is told to `onStopped` and subscribed again after a growing wait
 * (`RESUBSCRIBE_MS`), or at once on `wake`. Each later subscription says where the last got to in
 * `Last-Event-ID` (`0` before any frame had an id), so the server replays what was missed or says
 * `resync`. Only `close()`, or aborting `signal`, ends it.
 */
export const followSse = <A>(
  options: Omit<Parameters<typeof subscribeSse<A>>[0], "onError"> & {
    readonly onStopped?: ((error: SseSubscriptionError) => void) | undefined;
    /** The waits between subscriptions; defaults to `RESUBSCRIBE_MS`. */
    readonly retryMs?: ReadonlyArray<number> | undefined;
  },
): SseFollow => {
  const { signal, onStopped, retryMs = RESUBSCRIBE_MS, onMessage, ...rest } = options;
  let running = true;
  let current: SseSubscription | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let lastEventId = options.lastEventId;
  let subscribedBefore = false;
  // Which subscription is the live one: a callback of any other is stale.
  let generation = 0;

  const open = () => {
    if (!running) return;
    timer = null;
    const mine = ++generation;
    const resumeFrom = lastEventId ?? (subscribedBefore ? "0" : undefined);
    subscribedBefore = true;
    let stopped = false;
    const subscription = subscribeSse({
      ...rest,
      lastEventId: resumeFrom,
      onConnection:
        rest.onConnection === undefined
          ? undefined
          : (event) => {
              if (mine === generation) rest.onConnection?.(event);
            },
      onMessage: (message) => {
        if (mine !== generation) return;
        attempt = 0;
        if (message.id !== undefined) lastEventId = message.id;
        onMessage(message);
      },
      onError: (error) => {
        if (!running || mine !== generation) return;
        stopped = true;
        current = null;
        onStopped?.(error);
        const delay = retryMs[Math.min(attempt, retryMs.length - 1)] ?? 1_000;
        attempt += 1;
        timer = setTimeout(open, delay);
      },
    });
    if (!stopped && mine === generation) current = subscription;
  };

  const close = () => {
    running = false;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    generation += 1;
    current?.close();
    current = null;
  };

  const wake = (wakeOptions?: { readonly restart?: boolean }) => {
    if (!running) return;
    if (current !== null && wakeOptions?.restart !== true) return;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const old = current;
    current = null;
    generation += 1;
    old?.close();
    attempt = 0;
    open();
  };

  if (signal?.aborted === true) running = false;
  else {
    signal?.addEventListener("abort", close, { once: true });
    open();
  }
  return { close, wake };
};
