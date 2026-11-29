import { PgClient } from "@effect/sql-pg";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { type MendPointer, notifyEvent } from "./events.ts";

/**
 * Announces a pointer for state a process holds in memory, not in a row: a clone's progress, the
 * waiting line of a conversation, a Boat key's full check. A write to a table announces from its
 * repo instead, inside the write's transaction where it has one (`notifyEvent`).
 */
export class EventPublisher extends Context.Service<
  EventPublisher,
  {
    readonly publish: (pointer: MendPointer) => Effect.Effect<void>;
  }
>()("@mend/db/EventPublisher") {}

export const EventPublisherLive: Layer.Layer<EventPublisher, never, PgClient.PgClient> =
  Layer.effect(
    EventPublisher,
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      return EventPublisher.of({ publish: (pointer) => notifyEvent(sql, pointer) });
    }),
  );

/** An in-memory publisher for tests: `published` holds each pointer in the order it was sent. */
export const makeEventPublisherMemory = () => {
  const published: Array<MendPointer> = [];
  const layer: Layer.Layer<EventPublisher> = Layer.succeed(
    EventPublisher,
    EventPublisher.of({ publish: (pointer) => Effect.sync(() => void published.push(pointer)) }),
  );
  return { published, layer };
};
