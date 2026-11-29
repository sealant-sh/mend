import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Effect, Exit, Schema, Stream } from "effect";

import {
  type SseConnectionEvent,
  type SseFetch,
  type SseMalformed,
  type SseResponse,
  SseRefusedError,
  sseStream,
  subscribeSse,
} from "./sse.ts";

const Tick = Schema.Struct({ type: Schema.Literal("tick"), n: Schema.Number });

const bytes = new TextEncoder();

/** A response whose body sends `chunks`, then ends, or stays open (`open`) like a live stream. */
const respond = (
  chunks: ReadonlyArray<string | Uint8Array>,
  options: { readonly open?: boolean; readonly onCancel?: () => void } = {},
): SseResponse => ({
  ok: true,
  status: 200,
  body: new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(typeof chunk === "string" ? bytes.encode(chunk) : chunk);
      if (options.open !== true) controller.close();
    },
    cancel() {
      options.onCancel?.();
    },
  }),
});

const status = (code: number): SseResponse => ({ ok: false, status: code, body: null });

/** A `fetch` that answers each connection in turn, and keeps the headers each one sent. */
const scripted = (answers: ReadonlyArray<SseResponse>) => {
  const sent: Array<Record<string, string>> = [];
  const fetch: SseFetch = (_url, init) => {
    sent.push(init.headers);
    const answer = answers[sent.length - 1];
    return answer === undefined
      ? new Promise<SseResponse>(() => undefined)
      : Promise.resolve(answer);
  };
  return { fetch, sent };
};

const fast = { baseDelay: "1 millis", maxDelay: "5 millis" } as const;

describe("the shared event stream client", () => {
  it.live(
    "reads frames split across chunks, multi-line data and comments, and drops bad data",
    () =>
      Effect.gen(function* () {
        const e = bytes.encode("é");
        const malformed: Array<SseMalformed> = [];
        const { fetch } = scripted([
          respond(
            [
              ": keepalive\n\n",
              "id: 1\nda",
              'ta: {"type":"tick","n":1}\n\n',
              'event: named\nid: 2\ndata: {"type":"tick",\n',
              'data: "n":2}\n\n',
              "id: 3\ndata: not json\n\n",
              // A character split between chunks.
              'id: 4\ndata: {"type":"tick","n":4,"note":"',
              e.slice(0, 1),
              e.slice(1),
              '"}\r\n\r\n',
            ],
            { open: true },
          ),
        ]);
        const messages = yield* sseStream({
          url: "http://mend.test/api/events",
          schema: Tick,
          fetch,
          onMalformed: (frame) => Effect.sync(() => malformed.push(frame)),
        }).pipe(Stream.take(3), Stream.runCollect);
        expect(messages).toEqual([
          { id: "1", data: { type: "tick", n: 1 } },
          { id: "2", data: { type: "tick", n: 2 } },
          { id: "4", data: { type: "tick", n: 4 } },
        ]);
        expect(malformed.map((frame) => [frame.id, frame.data])).toEqual([["3", "not json"]]);
      }),
  );

  it.live("reconnects after the stream ends or fails, resuming from the last id it heard", () =>
    Effect.gen(function* () {
      const { fetch, sent } = scripted([
        respond(['id: 7\ndata: {"type":"tick","n":7}\n\n']),
        status(503),
        respond(['id: 8\ndata: {"type":"tick","n":8}\n\n'], { open: true }),
      ]);
      const messages = yield* sseStream({
        url: "http://mend.test/api/events",
        schema: Tick,
        fetch,
        lastEventId: "5",
        headers: Effect.succeed({ authorization: "Bearer token" }),
        ...fast,
      }).pipe(Stream.take(2), Stream.runCollect);
      expect(messages.map((message) => message.id)).toEqual(["7", "8"]);
      expect(sent.map((headers) => headers["last-event-id"])).toEqual(["5", "7", "7"]);
      expect(sent.every((headers) => headers.authorization === "Bearer token")).toBe(true);
      expect(sent[0]?.accept).toBe("text/event-stream");
    }),
  );

  it.live("says where it got to on every reconnect, 0 before any frame had an id", () =>
    Effect.gen(function* () {
      const { fetch, sent } = scripted([
        respond([": ping\n\n"]),
        respond(['id: 1\ndata: {"type":"tick","n":1}\n\n'], { open: true }),
      ]);
      yield* sseStream({ url: "http://mend.test/api/events", schema: Tick, fetch, ...fast }).pipe(
        Stream.take(1),
        Stream.runDrain,
      );
      expect(sent.map((headers) => headers["last-event-id"])).toEqual([undefined, "0"]);
    }),
  );

  it.live("drops a connection that goes quiet past its idle timeout, and tells each change", () =>
    Effect.gen(function* () {
      const events: Array<SseConnectionEvent["_tag"]> = [];
      const { fetch, sent } = scripted([
        respond(['id: 1\ndata: {"type":"tick","n":1}\n\n'], { open: true }),
        respond(['id: 2\ndata: {"type":"tick","n":2}\n\n'], { open: true }),
      ]);
      const messages = yield* sseStream({
        url: "http://mend.test/api/events",
        schema: Tick,
        fetch,
        idleTimeout: "30 millis",
        onConnection: (event) => Effect.sync(() => events.push(event._tag)),
        ...fast,
      }).pipe(Stream.take(2), Stream.runCollect);
      expect(messages.map((message) => message.id)).toEqual(["1", "2"]);
      expect(sent.map((headers) => headers["last-event-id"])).toEqual([undefined, "1"]);
      expect(events).toEqual(["opened", "heard", "lost", "opened", "heard"]);
    }),
  );

  it.live("opens each connection through `connect` when it is given one", () =>
    Effect.gen(function* () {
      const requests: Array<string> = [];
      const messages = yield* sseStream({
        url: "http://mend.test/api/events",
        schema: Tick,
        connect: (request) =>
          Effect.sync(() => {
            requests.push(`${request.url} ${request.headers.accept ?? ""}`);
            return {
              status: 200,
              body: Stream.make(bytes.encode('id: 3\ndata: {"type":"tick","n":3}\n\n')).pipe(
                Stream.concat(Stream.never),
              ),
            };
          }),
      }).pipe(Stream.take(1), Stream.runCollect);
      expect(messages).toEqual([{ id: "3", data: { type: "tick", n: 3 } }]);
      expect(requests).toEqual(["http://mend.test/api/events text/event-stream"]);
    }),
  );

  it.live("stops for good when the server refuses the stream", () =>
    Effect.gen(function* () {
      const { fetch, sent } = scripted([status(404), respond([])]);
      const exit = yield* sseStream({
        url: "http://mend.test/x",
        schema: Tick,
        fetch,
        ...fast,
      }).pipe(Stream.runDrain, Effect.exit);
      expect(exit).toEqual(Exit.fail(new SseRefusedError({ status: 404 })));
      expect(sent).toHaveLength(1);
    }),
  );

  it.live("ends when its signal aborts, and closes the connection", () =>
    Effect.gen(function* () {
      const cancelled = { body: false };
      const { fetch } = scripted([
        respond(['id: 1\ndata: {"type":"tick","n":1}\n\n'], {
          open: true,
          onCancel: () => {
            cancelled.body = true;
          },
        }),
      ]);
      const controller = new AbortController();
      const heard: Array<number> = [];
      const errors: Array<unknown> = [];
      const first = Promise.withResolvers<void>();
      const subscription = subscribeSse({
        url: "http://mend.test/api/events",
        schema: Tick,
        fetch,
        signal: controller.signal,
        onMessage: (message) => {
          heard.push(message.data.n);
          first.resolve();
        },
        onError: (error) => errors.push(error),
      });
      yield* Effect.promise(() => first.promise);
      controller.abort();
      yield* Effect.promise(() => subscription.done);
      expect(heard).toEqual([1]);
      expect(errors).toEqual([]);
      expect(cancelled.body).toBe(true);
    }),
  );
});
