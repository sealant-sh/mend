import { type Cause, Context, Effect, Layer, Option, Queue, Schema, Sink, Stream } from "effect";
import * as Stdio from "effect/Stdio";

/** One message `mend acp` wrote, parsed. */
const Written = Schema.Record(Schema.String, Schema.Unknown);
export type Written = typeof Written.Type;
const writtenOf = Schema.decodeUnknownOption(Written);

/** A scripted ACP client on the other end of `mend acp`'s stdin and stdout. */
export interface TestClientShape {
  /** Write one line to the agent's stdin, as the client would. */
  readonly send: (message: Readonly<Record<string, unknown>>) => Effect.Effect<void>;
  readonly sendRaw: (text: string) => Effect.Effect<void>;
  /** The next message the agent wrote. */
  readonly next: Effect.Effect<Written>;
  /**
   * Send a request and read until its answer: every message before it (updates, the agent's own
   * requests) comes back beside it, in order.
   */
  readonly request: (
    method: string,
    params: unknown,
  ) => Effect.Effect<{ readonly answer: Written; readonly before: ReadonlyArray<Written> }>;
  /** Send a request without waiting for its answer; its id. */
  readonly start: (method: string, params: unknown) => Effect.Effect<number>;
  /** Read until a message `found` matches; the messages before it come back beside it. */
  readonly until: (
    found: (message: Written) => boolean,
  ) => Effect.Effect<{ readonly message: Written; readonly before: ReadonlyArray<Written> }>;
  /** Close stdin, as a tool that quits does. */
  readonly close: Effect.Effect<void>;
}

export class TestClient extends Context.Service<TestClient, TestClientShape>()(
  "@mend/acp/test/TestClient",
) {}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A stdin the test writes and a stdout it reads, behind `Stdio`, and the client that drives them. */
export const layerTestClient: Layer.Layer<Stdio.Stdio | TestClient> = Layer.effectContext(
  Effect.gen(function* () {
    const stdin = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const out = yield* Queue.unbounded<Written>();
    let nextId = 0;
    let partial = "";
    const stdio = Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.fromQueue(stdin),
      stdout: () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.suspend(() => {
            partial += typeof chunk === "string" ? chunk : decoder.decode(chunk);
            const lines = partial.split("\n");
            partial = lines.pop() ?? "";
            return Effect.forEach(
              lines.filter((line) => line !== ""),
              (line) => Queue.offer(out, Option.getOrThrow(writtenOf(JSON.parse(line)))),
              { discard: true },
            );
          }),
        ),
      stderr: () => Sink.drain,
    });
    const sendRaw = (text: string) => Queue.offer(stdin, encoder.encode(text)).pipe(Effect.asVoid);
    const send = (message: Readonly<Record<string, unknown>>) =>
      sendRaw(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const next = Queue.take(out);
    const start = (method: string, params: unknown) =>
      Effect.suspend(() => {
        nextId += 1;
        const id = nextId;
        return send({ id, method, params }).pipe(Effect.as(id));
      });
    const until = (found: (message: Written) => boolean) =>
      Effect.gen(function* () {
        const before: Array<Written> = [];
        for (;;) {
          const message = yield* next;
          if (found(message)) return { message, before };
          before.push(message);
        }
      });
    const request = (method: string, params: unknown) =>
      Effect.gen(function* () {
        const id = yield* start(method, params);
        const { message, before } = yield* until(
          (candidate) => candidate["id"] === id && !("method" in candidate),
        );
        return { answer: message, before };
      });
    const client: TestClientShape = {
      send,
      sendRaw,
      next,
      request,
      start,
      until,
      close: Queue.end(stdin).pipe(Effect.asVoid),
    };
    return Context.make(Stdio.Stdio, stdio).pipe(Context.add(TestClient, TestClient.of(client)));
  }),
);

/** The `update` of every `session/update` among `messages`. */
export const updatesIn = (messages: ReadonlyArray<Written>): ReadonlyArray<Written> =>
  messages.flatMap((message) => {
    if (message["method"] !== "session/update") return [];
    const params = writtenOf(message["params"]);
    return Option.toArray(Option.flatMap(params, (value) => writtenOf(value["update"])));
  });
