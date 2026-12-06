import { Cause, Effect, Option } from "effect";

import type { AgentProtocolError } from "./types.ts";

/** How an adapter reports the end of its agent's output: the process is over either way. */
export interface OutputEnd {
  /**
   * The output ended: the agent exited or closed its stdout. A function, called only then: an
   * adapter's `publish` hands its event to `onEvent` as it is built, and the host reads where
   * the output stands when it is handed one.
   */
  readonly ended: () => Effect.Effect<void>;
  /** Reading it failed: `message` is what the process's `runtime.error` says. */
  readonly failed: (message: string, cause: unknown) => Effect.Effect<void>;
}

/**
 * Runs an adapter's output reader to its end and reports that end, whatever it was. A typed
 * transport failure keeps its message. A defect, from handling what was read (an `onEvent` whose
 * write died), is logged in full and reported the same way. Before, only typed failures were
 * caught, so a defect ended the reader without a word: the process stayed hosted with nobody
 * reading it, its turn read "running" until Stop, and every RPC waited out its timeout. An
 * interruption is the adapter closing, and reports nothing.
 */
export const readOutput = (
  harness: string,
  read: Effect.Effect<void, AgentProtocolError>,
  end: OutputEnd,
): Effect.Effect<void> =>
  read.pipe(
    Effect.matchCauseEffect({
      onSuccess: () => end.ended(),
      onFailure: (cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        const error = Cause.findErrorOption(cause);
        if (Option.isSome(error))
          return end.failed(`${harness} transport ended: ${error.value.message}`, error.value);
        return Effect.logError(`${harness} output reader failed`).pipe(
          Effect.annotateLogs({ cause: Cause.pretty(cause) }),
          Effect.andThen(
            end.failed(
              `Mend stopped reading ${harness}'s output after an error.`,
              Cause.squash(cause),
            ),
          ),
        );
      },
    }),
    // A report that fails is logged, never lost with the fiber.
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logError(`${harness} output reader: reporting its end failed`).pipe(
            Effect.annotateLogs({ cause: Cause.pretty(cause) }),
          ),
    ),
  );
