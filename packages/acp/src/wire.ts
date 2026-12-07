import { createNdjsonDecoder } from "@mend/agent-protocol";
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Queue,
  Result,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { Stdio } from "effect/Stdio";

import { type Incoming, incomingOf, RpcCode, type RpcErrorObject, type RpcId } from "./protocol.ts";

/** A request this agent sent the client got no answer: the client refused it, or went away. */
export class AcpPeerError extends Schema.TaggedError<AcpPeerError>()("AcpPeerError", {
  method: Schema.String,
  reason: Schema.Literals(["refused", "gone"]),
  message: Schema.String,
}) {}

/** A message the agent receives and acts on: a request to answer, or a notification. */
export type Inbound = Extract<Incoming, { readonly _tag: "Request" | "Notification" }>;

/** How long a closing connection waits for the lines it has written to reach stdout. */
const FLUSH_WITHIN = Duration.seconds(2);

/**
 * The longest line read from a client. A prompt with an embedded file is the largest message a
 * tool sends; a line past this is answered as an invalid request and skipped, never buffered.
 */
export const ACP_MAX_LINE_BYTES = 16 * 1024 * 1024;

/**
 * Lines waiting for stdout. A tool that stops reading makes `send` wait here rather than grow
 * memory without bound.
 */
const OUTPUT_LINES = 1024;

/** One decoded line of stdin, or a line too long to keep. */
type Framed = { readonly _tag: "Line"; readonly line: string } | { readonly _tag: "TooLong" };

const make: Effect.Effect<AcpWire["Service"], never, Stdio | Scope.Scope> = Effect.gen(
  function* () {
    const stdio = yield* Stdio;
    const lines = yield* Queue.bounded<string, Cause.Done>(OUTPUT_LINES);
    const pending = new Map<string, Deferred.Deferred<unknown, AcpPeerError>>();
    let nextId = 0;
    // Set once stdin closed: nothing will answer a request asked after it.
    let closed = false;
    // Set once stdout failed: the connection is over, whatever stdin still says.
    const broken = yield* Deferred.make<void>();
    let writing = true;

    const writer = yield* Stream.fromQueue(lines).pipe(
      Stream.run(stdio.stdout()),
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logError(
              "mend acp could not write to stdout · closing the connection",
              cause,
            ).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  writing = false;
                  // Nothing reads the queue now: a send waiting on it ends with it.
                  return Queue.shutdown(lines).pipe(
                    Effect.andThen(Deferred.succeed(broken, undefined)),
                  );
                }),
              ),
            ),
      ),
      Effect.forkScoped,
    );
    // Runs before the writer's own interruption: what was written reaches stdout first.
    yield* Effect.addFinalizer(() =>
      Queue.end(lines).pipe(
        Effect.andThen(Fiber.await(writer)),
        Effect.timeout(FLUSH_WITHIN),
        Effect.ignore,
      ),
    );

    const send = (message: Readonly<Record<string, unknown>>): Effect.Effect<void> =>
      Effect.suspend(() =>
        writing
          ? Queue.offer(lines, `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).pipe(
              Effect.asVoid,
            )
          : Effect.void,
      );

    const respond = (id: RpcId, result: unknown) => send({ id, result });
    const respondError = (id: RpcId | null, error: RpcErrorObject) => send({ id, error });
    const notify = (method: string, params: unknown) => send({ method, params });

    const request = Effect.fn("AcpWire.request")(function* (method: string, params: unknown) {
      if (closed)
        return yield* new AcpPeerError({ method, reason: "gone", message: "stdin closed" });
      nextId += 1;
      const id = `mend-${nextId}`;
      const answer = yield* Deferred.make<unknown, AcpPeerError>();
      pending.set(id, answer);
      yield* send({ id, method, params });
      return yield* Deferred.await(answer).pipe(
        Effect.ensuring(Effect.sync(() => pending.delete(id))),
      );
    });

    const settle = (incoming: Extract<Incoming, { readonly _tag: "Response" }>) =>
      Effect.suspend(() => {
        const waiting = pending.get(String(incoming.id));
        if (waiting === undefined) return Effect.void;
        return incoming.error === null
          ? Deferred.succeed(waiting, incoming.result)
          : Deferred.fail(
              waiting,
              new AcpPeerError({
                method: "response",
                reason: "refused",
                message: incoming.error.message,
              }),
            );
      }).pipe(Effect.asVoid);

    const goneAll = Effect.suspend(() => {
      closed = true;
      return Effect.forEach(
        [...pending.values()],
        (waiting) =>
          Deferred.fail(
            waiting,
            new AcpPeerError({ method: "request", reason: "gone", message: "stdin closed" }),
          ),
        { discard: true },
      );
    });

    const inbound: Stream.Stream<Inbound> = Stream.suspend(() => {
      const decoder = createNdjsonDecoder({ maxLineBytes: ACP_MAX_LINE_BYTES });
      const framed = (decoded: ReadonlyArray<string>): ReadonlyArray<Framed> => [
        ...decoded.map((line): Framed => ({ _tag: "Line", line })),
        // A line over the cap is dropped by the decoder and answered here, never lost unseen.
        ...decoder.takeDropped().map((): Framed => ({ _tag: "TooLong" })),
      ];
      return stdio.stdin.pipe(
        Stream.flatMap((bytes) => Stream.fromIterable(framed(decoder.push(bytes)))),
        Stream.concat(Stream.suspend(() => Stream.fromIterable(framed(decoder.finish())))),
        // A stdin that fails is a stdin that closed: the connection ends either way.
        Stream.catchCause((cause) =>
          Stream.fromEffect(Effect.logWarning("mend acp could not read stdin", cause)).pipe(
            Stream.drain,
          ),
        ),
      );
    }).pipe(
      Stream.map(
        (frame): Incoming =>
          frame._tag === "Line"
            ? incomingOf(frame.line)
            : { _tag: "Malformed", id: null, code: RpcCode.invalidRequest },
      ),
      Stream.filterMapEffect((incoming): Effect.Effect<Result.Result<Inbound, Incoming>> => {
        switch (incoming._tag) {
          case "Request":
          case "Notification":
            return Effect.succeed(Result.succeed(incoming));
          case "Response":
            return settle(incoming).pipe(Effect.as(Result.fail(incoming)));
          case "Malformed":
            return respondError(incoming.id, {
              code: incoming.code,
              message: incoming.code === RpcCode.parseError ? "Parse error" : "Invalid request",
            }).pipe(Effect.as(Result.fail(incoming)));
        }
      }),
      // Once stdout is gone nothing can be answered: the connection ends here too.
      Stream.interruptWhen(Deferred.await(broken)),
      Stream.ensuring(goneAll),
    );

    return AcpWire.of({ inbound, respond, respondError, notify, request });
  },
);

/**
 * The agent's end of one ACP connection: JSON-RPC 2.0, one message per line, read from stdin and
 * written to stdout. Nothing but ACP messages ever reaches stdout; logs go to stderr. Lines that
 * are not JSON-RPC are answered here (`-32700`, `-32600`) and never reach the agent.
 */
export class AcpWire extends Context.Service<
  AcpWire,
  {
    /**
     * The client's requests and notifications, in the order they arrived. It ends when stdin
     * closes, or when stdout can no longer be written. Answers to `request` are taken out on the
     * way; read it once.
     */
    readonly inbound: Stream.Stream<Inbound>;
    readonly respond: (id: RpcId, result: unknown) => Effect.Effect<void>;
    readonly respondError: (id: RpcId | null, error: RpcErrorObject) => Effect.Effect<void>;
    readonly notify: (method: string, params: unknown) => Effect.Effect<void>;
    /** Ask the client something and wait for its answer: `session/request_permission`. */
    readonly request: (method: string, params: unknown) => Effect.Effect<unknown, AcpPeerError>;
  }
>()("@mend/acp/AcpWire") {
  static readonly layer: Layer.Layer<AcpWire, never, Stdio> = Layer.effect(AcpWire, make);
}
