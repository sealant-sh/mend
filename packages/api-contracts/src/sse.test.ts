import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Effect, Exit, Schema, Stream } from "effect";

import {
  followSse,
  type SseConnectionEvent,
  type SseFetch,
  type SseMalformed,
  type SseResponse,
  SseRefusedError,
  SseStoppedUnexpectedly,
  type SseSubscriptionError,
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

  it.live("tells onError, rather than stopping unseen, when a defect ends the subscription", () =>
    Effect.gen(function* () {
      const { fetch } = scripted([
        respond(['id: 1\ndata: {"type":"tick","n":1}\n\n'], { open: true }),
      ]);
      const errors: Array<SseSubscriptionError> = [];
      const subscription = subscribeSse({
        url: "http://mend.test/api/events",
        schema: Tick,
        fetch,
        onMessage: () => {
          throw new Error("a page's handler broke");
        },
        onError: (error) => errors.push(error),
      });
      yield* Effect.promise(() => subscription.done);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(SseStoppedUnexpectedly);
    }),
  );

  it.live("tells onError the stream's own failure: a refusal", () =>
    Effect.gen(function* () {
      const { fetch } = scripted([status(401)]);
      const errors: Array<SseSubscriptionError> = [];
      const subscription = subscribeSse({
        url: "http://mend.test/api/events",
        schema: Tick,
        fetch,
        onMessage: () => undefined,
        onError: (error) => errors.push(error),
        ...fast,
      });
      yield* Effect.promise(() => subscription.done);
      expect(errors).toEqual([new SseRefusedError({ status: 401 })]);
    }),
  );
});

/** One frame with an id, as the server sends it. */
const tick = (id: string, n: number) => `id: ${id}\ndata: {"type":"tick","n":${n}}\n\n`;

describe("following a stream that does not stay stopped", () => {
  /** A `fetch` that answers each connection in turn and notes when each was opened. */
  const timed = (answers: ReadonlyArray<SseResponse>) => {
    const { fetch, sent } = scripted(answers);
    const openedAt: Array<number> = [];
    const timedFetch: SseFetch = (url, init) => {
      openedAt.push(performance.now());
      return fetch(url, init);
    };
    return { fetch: timedFetch, sent, openedAt };
  };

  it.live("subscribes again after a stop, from where it got to, each wait longer up to a cap", () =>
    Effect.gen(function* () {
      // The first connection says one frame and ends; the client reconnects on its own and is
      // refused three times; the fourth subscription stays open.
      const { fetch, sent, openedAt } = timed([
        respond([tick("e:4", 4)]),
        status(401),
        status(401),
        status(401),
        respond([tick("e:5", 5)], { open: true }),
      ]);
      const heard: Array<number> = [];
      const stops: Array<string> = [];
      const reached = Promise.withResolvers<void>();
      const follow = followSse({
        url: "http://mend.test/api/events",
        schema: Tick,
        fetch,
        retryMs: [30, 60],
        onMessage: (message) => {
          heard.push(message.data.n);
          if (message.data.n === 5) reached.resolve();
        },
        onStopped: (error) => stops.push(error._tag),
        ...fast,
      });
      yield* Effect.promise(() => reached.promise);
      follow.close();
      expect(heard).toEqual([4, 5]);
      expect(stops).toEqual(["SseRefusedError", "SseRefusedError", "SseRefusedError"]);
      // Every subscription after a stop asks to carry on from the last frame it heard.
      expect(sent.slice(2).map((headers) => headers["last-event-id"])).toEqual([
        "e:4",
        "e:4",
        "e:4",
      ]);
      const waits = openedAt.slice(1).map((at, index) => at - (openedAt[index] ?? 0));
      expect(waits[1]).toBeGreaterThanOrEqual(25);
      expect(waits[2]).toBeGreaterThanOrEqual(55);
      expect(waits[3]).toBeGreaterThanOrEqual(55);
    }),
  );

  it.live(
    "on wake, subscribes a stopped stream at once, and an open one again only on restart",
    () =>
      Effect.gen(function* () {
        const { fetch, sent } = timed([
          status(401),
          respond([], { open: true }),
          respond([], { open: true }),
        ]);
        const stopped = Promise.withResolvers<void>();
        const follow = followSse({
          url: "http://mend.test/api/events",
          schema: Tick,
          fetch,
          // Far longer than the test: only a wake opens the stream again.
          retryMs: [60_000],
          onMessage: () => undefined,
          onStopped: () => stopped.resolve(),
        });
        yield* Effect.promise(() => stopped.promise);
        expect(sent).toHaveLength(1);
        follow.wake();
        yield* Effect.sleep("20 millis");
        expect(sent).toHaveLength(2);
        // No frame had an id yet: the server is asked to say what may have been missed.
        expect(sent[1]?.["last-event-id"]).toBe("0");
        follow.wake();
        yield* Effect.sleep("20 millis");
        expect(sent).toHaveLength(2);
        follow.wake({ restart: true });
        yield* Effect.sleep("20 millis");
        expect(sent).toHaveLength(3);
        follow.close();
      }),
  );

  it.live("closing it ends the wait for the next subscription", () =>
    Effect.gen(function* () {
      const { fetch, sent } = timed([status(401), status(401)]);
      const stopped = Promise.withResolvers<void>();
      const follow = followSse({
        url: "http://mend.test/api/events",
        schema: Tick,
        fetch,
        retryMs: [20],
        onMessage: () => undefined,
        onStopped: () => stopped.resolve(),
      });
      yield* Effect.promise(() => stopped.promise);
      follow.close();
      yield* Effect.sleep("60 millis");
      expect(sent).toHaveLength(1);
    }),
  );
});
