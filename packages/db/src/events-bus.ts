import { PgClient } from "@effect/sql-pg";
import { Cause, Effect, Layer, PubSub, Ref, Schedule, Schema, Stream } from "effect";
import * as Context from "effect/Context";
import type * as Scope from "effect/Scope";

import { MendPointer, openEvents } from "./events.ts";

/**
 * What subscribers receive: a decoded pointer event with its original payload, or `resync` when
 * events may have been missed: once when the listen connection is lost (`listen-lost`), and once
 * when it listens again (`listen-resumed`). `seq` counts the bus's signals from 1, so a subscriber
 * that sees one skipped knows the sliding buffer dropped signals it was too slow to take.
 */
export type BusSignal =
  | {
      readonly kind: "event";
      readonly seq: number;
      readonly event: MendPointer;
      readonly payload: string;
    }
  | {
      readonly kind: "resync";
      readonly seq: number;
      readonly reason: "listen-lost" | "listen-resumed";
    };

/** A signal before the bus numbers it. */
export type BusSignalInput =
  | Omit<Extract<BusSignal, { readonly kind: "event" }>, "seq">
  | Omit<Extract<BusSignal, { readonly kind: "resync" }>, "seq">;

/**
 * One application-owned fan-out of the `mend_events` NOTIFY channel. A single LISTEN per process
 * publishes into a sliding buffer; each SSE stream and event worker subscribes and only
 * unsubscribes when it ends. Streams used to call `sql.listen` themselves, and the shared
 * connection's per-stream UNLISTEN meant one closing browser silenced every other stream on the
 * process. A worker that listened itself stopped for good when its connection dropped; the bus
 * reconnects and says `resync`.
 */
export class EventBus extends Context.Service<
  EventBus,
  {
    readonly subscribe: Effect.Effect<PubSub.Subscription<BusSignal>, never, Scope.Scope>;
  }
>()("@mend/db/EventBus") {
  static readonly layer: Layer.Layer<EventBus, never, PgClient.PgClient> = Layer.effect(
    EventBus,
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      return yield* makeEventBus(openEvents(sql));
    }),
  );
}

/** A slow subscriber loses the oldest pointers, never slows the others; clients re-read anyway. */
const BUFFER = 1024;

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(MendPointer));

/** Publish every decodable payload of one stream of NOTIFY payloads; undecodable ones drop. */
export const pumpEvents = <E, R>(
  publish: (signal: BusSignalInput) => Effect.Effect<void>,
  payloads: Stream.Stream<string, E, R>,
) =>
  Stream.runForEach(payloads, (payload) => {
    const decoded = decodeEvent(payload);
    return decoded._tag === "Some"
      ? publish({ kind: "event", event: decoded.value, payload })
      : Effect.void;
  });

type BusEvent = Extract<BusSignal, { readonly kind: "event" }>;

/**
 * The payloads a subscription to the bus hears, for a worker written against a stream of NOTIFY
 * payloads: it shares the process's one LISTEN instead of pinning a pool connection of its own.
 */
export const busPayloads = (subscription: PubSub.Subscription<BusSignal>) =>
  Stream.fromSubscription(subscription).pipe(
    Stream.filter((signal): signal is BusEvent => signal.kind === "event"),
    Stream.map((signal) => signal.payload),
  );

/**
 * `open` LISTENs, succeeding once the LISTEN is confirmed, with the payloads from then on. Whatever
 * is notified while not listening is gone, so subscribers hear `resync` twice per outage: when the
 * connection is lost, and once it listens again, so a change made in between is read too. A
 * database that stays down adds nothing: no subscriber refetches on every failed attempt.
 */
export const makeEventBus = <E, R>(
  open: Effect.Effect<Stream.Stream<string, E>, E, R | Scope.Scope>,
): Effect.Effect<EventBus["Service"], never, Scope.Scope | Exclude<R, Scope.Scope>> =>
  Effect.gen(function* () {
    const pubsub = yield* PubSub.sliding<BusSignal>(BUFFER);
    // One writer at a time (the listen fiber below), so the numbers go out in order.
    let seq = 0;
    const publish = (signal: BusSignalInput) =>
      Effect.suspend(() => {
        seq += 1;
        return PubSub.publish(pubsub, { ...signal, seq });
      }).pipe(Effect.asVoid);
    const down = yield* Ref.make(false);
    const attempt = Effect.scoped(
      Effect.gen(function* () {
        const payloads = yield* open;
        if (yield* Ref.getAndSet(down, false)) {
          yield* publish({ kind: "resync", reason: "listen-resumed" });
        }
        yield* pumpEvents(publish, payloads);
      }),
    ).pipe(
      // The reconnect loop is a supervision boundary: any failure of the connection is logged
      // whole and the loop reconnects; an interrupt is the process stopping, and stops it.
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => Effect.logWarning("the events listen connection ended; reconnecting", cause),
      ),
      Effect.andThen(
        Effect.gen(function* () {
          if (!(yield* Ref.getAndSet(down, true))) {
            yield* publish({ kind: "resync", reason: "listen-lost" });
          }
        }),
      ),
    );
    const reconnect = Schedule.min([
      Schedule.exponential("1 second"),
      Schedule.spaced("30 seconds"),
    ]);
    yield* Effect.forkScoped(Effect.repeat(attempt, reconnect));
    return { subscribe: PubSub.subscribe(pubsub) };
  });
