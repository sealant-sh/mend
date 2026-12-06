import { Cause, Exit, Runtime } from "effect";

/**
 * The signals that stop the gateway, and the code each exits with: 128 plus its number. As the
 * API's (`apps/api/src/shutdown.ts`).
 */
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

export type StopSignal = keyof typeof SIGNAL_EXIT_CODES;

export const STOP_SIGNALS: ReadonlyArray<StopSignal> = ["SIGTERM", "SIGINT"];

/**
 * `runMain`'s teardown, reporting the signal that stopped the process. `runMain` interrupts the
 * main fiber on SIGINT and SIGTERM alike and unwinds every finalizer first; Effect's own teardown
 * then exits 130 for either, so an orchestrator that sent SIGTERM could not tell it apart from a
 * Ctrl-C. Anything else (success, a failure, an interruption with no signal) is Effect's default.
 */
export const signalTeardown =
  (received: () => StopSignal | undefined): Runtime.Teardown =>
  (exit, onExit) => {
    const signal = received();
    if (signal !== undefined && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
      onExit(SIGNAL_EXIT_CODES[signal]);
      return;
    }
    Runtime.defaultTeardown(exit, onExit);
  };

/** Notes the first stop signal the process receives, for `signalTeardown`. */
export const recordStopSignal = (): (() => StopSignal | undefined) => {
  let received: StopSignal | undefined;
  for (const signal of STOP_SIGNALS) {
    process.once(signal, () => {
      received ??= signal;
    });
  }
  return () => received;
};
