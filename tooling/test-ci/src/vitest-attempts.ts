import { afterEach, beforeEach } from "vitest";
import type { TestContext } from "vitest";

declare module "vitest" {
  interface TaskMeta {
    /** Each attempt's duration in milliseconds, in order: the CI reporter's retry evidence. */
    mendCiAttemptsMs?: ReadonlyArray<number>;
  }
}

// Captured before any test can install fake timers, which replace `performance.now`.
const now = performance.now.bind(performance);

/**
 * CI only (vitestCiGuard adds this setup file with the retry). Vitest reports one duration for a
 * retried test, its attempts added together, so each attempt is timed here: from the first
 * `beforeEach` to the end of `afterEach`. Fixture setup outside that window is not counted.
 */
beforeEach(({ task, onTestFinished }) => {
  const started = now();
  onTestFinished(() => {
    task.meta.mendCiAttemptsMs = [...(task.meta.mendCiAttemptsMs ?? []), now() - started];
  });
});

/**
 * Vitest gives every attempt of a test the same context, and a timeout aborts that context's
 * signal for good. `@effect/vitest` runs each Effect test with the signal, so an Effect test that
 * timed out was interrupted the moment its retry started and could never pass (SLNT-1460).
 *
 * So an attempt that starts with an aborted signal gets one of its own; a first attempt keeps
 * Vitest's. Vitest's timeout cannot reach the new signal, so it is aborted here when the attempt
 * fails: whatever the attempt left running is interrupted, and `@effect/vitest` waits for its
 * finalizers, before the next attempt or test starts. Unlike Vitest's abort at the timeout itself,
 * this one comes after the test file's own `afterEach` hooks, which run before a setup file's.
 */
const retrySignals = new WeakMap<TestContext["task"], AbortController>();

// A setup file's `beforeEach` runs before the test file's, so every hook sees the new signal.
beforeEach(({ task, signal }) => {
  if (!signal.aborted) return;
  const controller = new AbortController();
  retrySignals.set(task, controller);
  Object.defineProperty(task.context, "signal", {
    value: controller.signal,
    configurable: true,
    enumerable: true,
    writable: true,
  });
});

afterEach(({ task }) => {
  const controller = retrySignals.get(task);
  if (controller === undefined) return;
  retrySignals.delete(task);
  if (task.result?.state === "fail") {
    controller.abort(new Error(`The attempt failed; ending what it left running: ${task.name}`));
  }
});
