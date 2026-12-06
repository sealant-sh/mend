import { type BusSignal, MendPointer } from "@mend/db";
import { type Cause, Deferred, Effect, Option, Queue, Schema, Stream } from "effect";

interface SignalRecord {
  readonly signal: BusSignal;
  readonly handled: Deferred.Deferred<void>;
}

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(MendPointer));

/** The events bus as one event worker hears it, with the test's controls over it. */
export interface BusSignals {
  readonly stream: Stream.Stream<BusSignal>;
  /** Delivers `payload` and returns once the worker has handled it. */
  readonly publish: (payload: string) => Effect.Effect<void, Cause.TimeoutError>;
  /** The bus lost its LISTEN, or listens again: whatever was notified in between is gone. */
  readonly resync: Effect.Effect<void, Cause.TimeoutError>;
  readonly ready: Deferred.Deferred<void>;
  readonly closed: () => boolean;
  readonly shutdown: Effect.Effect<void>;
}

/**
 * What an event worker hears from the events bus, one signal per pull with no prefetch: the next
 * pull acknowledges the signal before it, so `publish` and `resync` return once the worker has
 * handled theirs. A payload the bus could not decode never reaches a subscriber, so it is dropped
 * here as the bus drops it.
 */
export const makeBusSignals: Effect.Effect<BusSignals> = Effect.gen(function* () {
  const records = yield* Queue.unbounded<SignalRecord>();
  const ready = yield* Deferred.make<void>();
  let closed = false;
  const stream: Stream.Stream<BusSignal> = Stream.fromPull(
    Effect.sync(() => {
      let previous: Deferred.Deferred<void> | undefined;
      return Effect.gen(function* () {
        yield* Deferred.succeed(ready, undefined);
        if (previous !== undefined) yield* Deferred.succeed(previous, undefined);
        const record = yield* Queue.take(records);
        previous = record.handled;
        return [record.signal] as const;
      });
    }),
  ).pipe(
    Stream.ensuring(
      Effect.sync(() => {
        closed = true;
      }),
    ),
  );
  const offer = (signal: BusSignal) =>
    Effect.gen(function* () {
      const handled = yield* Deferred.make<void>();
      yield* Queue.offer(records, { signal, handled });
      yield* Deferred.await(handled);
    }).pipe(Effect.timeout("2 seconds"));
  const publish = (payload: string) =>
    Option.match(decodeEvent(payload), {
      onNone: () => Effect.void,
      onSome: (event) => offer({ kind: "event", seq: 0, event, payload }),
    });
  return {
    stream,
    publish,
    resync: offer({ kind: "resync", seq: 0, reason: "listen-resumed" }),
    ready,
    closed: () => closed,
    shutdown: Queue.shutdown(records),
  };
});
