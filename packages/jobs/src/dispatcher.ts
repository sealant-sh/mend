import { IssuesRepo, SettingsRepo } from "@mend/db";
import { detachTrace, quietWhenIdle, survivePass } from "@mend/telemetry";
import { Config, Duration, Effect, Layer, Option, Schedule } from "effect";
import * as Context from "effect/Context";

import { RunStarter } from "./run-starter.ts";

/** What one dispatch pass observed and did — returned so tests can assert it. */
export interface DispatchTick {
  readonly concurrency: number;
  readonly mending: number;
  readonly started: boolean;
}

/**
 * The user-visible queue is domain state (`issues.position`), never a job
 * queue. This single loop fills free mending slots from the top of `queued`.
 * Gate 1 stays human: nothing lands in `queued` unless a person dragged it.
 */
export class Dispatcher extends Context.Service<
  Dispatcher,
  {
    readonly tick: () => Effect.Effect<DispatchTick>;
    /** Poll-driven for now; LISTEN/NOTIFY wake-ups arrive with M1. */
    readonly run: () => Effect.Effect<void>;
  }
>()("@mend/jobs/Dispatcher") {
  static readonly layer: Layer.Layer<
    Dispatcher,
    Config.ConfigError,
    IssuesRepo | RunStarter | SettingsRepo
  > = Layer.effect(
    Dispatcher,
    Effect.gen(function* () {
      const issues = yield* IssuesRepo;
      const settings = yield* SettingsRepo;
      const starter = yield* RunStarter;
      // Missing means the default; a value that is not a duration fails the boot.
      const interval = yield* Config.Duration("MEND_DISPATCH_INTERVAL").pipe(
        Config.withDefault(Duration.seconds(5)),
      );

      const tick = Effect.fn("Dispatcher.tick")(function* () {
        const current = yield* settings.get();
        const mending = yield* issues.countByStage("mending");
        const free = current.concurrency - mending;
        if (free <= 0) return { concurrency: current.concurrency, mending, started: false };

        const top = yield* issues.topOfQueued();
        if (Option.isNone(top)) {
          return { concurrency: current.concurrency, mending, started: false };
        }

        yield* starter.start(top.value);
        return { concurrency: current.concurrency, mending, started: true };
      });

      // No span covers the poll, which lasts as long as the process: each tick is its own trace,
      // and one that started nothing leaves none (SLNT-1404).
      const run = Effect.fnUntraced(function* () {
        yield* Effect.logInfo("dispatcher: polling").pipe(
          Effect.annotateLogs({ interval: Duration.format(interval) }),
        );
        yield* tick().pipe(
          survivePass("dispatcher: tick failed"),
          Effect.repeat(Schedule.spaced(interval)),
          quietWhenIdle,
          detachTrace,
        );
      });

      return { tick, run };
    }),
  );
}
