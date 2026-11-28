import { Context, Effect, Fiber, Option, References, Tracer } from "effect";

import { DetachedAt, Tracing } from "./trace-shape.ts";

/**
 * A call to sealant made outside every span of Mend's (SLNT-1404): its trace would start at the
 * call itself, and Sentry would read the SDK's `sealant.sdk.<group>.<endpoint>` as a transaction
 * that says nothing about the Mend work it served. The fix is always the caller's: name the unit
 * of work it belongs to (`inOwnTrace`), or run it `untraced` when it is a poll. So each one is said
 * once, as a warning naming the `Effect.fn` chain that made it, to find it by.
 */

/** At most this many distinct callers are remembered; beyond it nothing more is said. */
const REMEMBERED = 256;
/** How many frames of the `Effect.fn` chain a warning names. */
const FRAMES = 8;

const said = new Set<string>();

/** Where a frame's function was called: the first `at` line of its stack. */
const locationOf = (frame: References.StackFrame): string | undefined => {
  const line = frame
    .stack()
    ?.split("\n")
    .find((entry) => entry.trim().startsWith("at "));
  return line?.trim().slice(3);
};

/** The `Effect.fn` chain `frame` sits in, innermost first; definitions left out. */
const chainOf = (frame: References.StackFrame | undefined): Array<string> => {
  const names: Array<string> = [];
  for (let current = frame; current !== undefined && names.length < FRAMES; ) {
    if (!current.name.endsWith(" (definition)")) {
      const location = locationOf(current);
      names.push(location === undefined ? current.name : `${current.name} (${location})`);
    }
    current = current.parent;
  }
  return names;
};

/** The frames of the code that cut the work loose, past the forking helpers themselves. */
const forkedFrom = (site: Error | undefined): string | undefined => {
  const frames = site?.stack
    ?.split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .map((line) => line.slice(3))
    // Effect's own plumbing (`pipe`, `dual`) and the forking helpers say nothing of who forked.
    .filter(
      (line) =>
        !/\b(detachTrace|forkSite|forkSealantBackground|forkSealantAwaited|dual|pipeArguments)\b|\.pipe \(|\/effect\/dist\/|\/@mend\/sealant\/|request-priority/.test(
          line,
        ),
    );
  return frames === undefined || frames.length === 0 ? undefined : frames.slice(0, 5).join(" < ");
};

/**
 * Whether `fiber` would start a trace at its next span: it traces, exports, and has no span.
 * A fiber with tracing or propagation off sends nothing, so it is never a stray.
 */
const startsTraceAt = (fiber: Fiber.Fiber<unknown, unknown>): boolean =>
  fiber.getRef(Tracing) &&
  fiber.getRef(References.TracerEnabled) &&
  !fiber.getRef(Tracer.DisablePropagation) &&
  fiber.getRef(Tracer.Tracer) !== Tracer.nativeTracer &&
  Option.isNone(Context.getOption(fiber.context, Tracer.ParentSpan));

/**
 * Say, once per caller, that the current fiber is calling `call` outside any span. Synchronous
 * and safe anywhere: with no fiber running, a fiber that has a span or does not trace, or no
 * `Effect.fn` chain to name when `named` is set, it says nothing.
 */
export const reportStrayCall = (call: string, options: { readonly named?: boolean } = {}): void => {
  // Past the bound nothing more is said, so nothing is formatted either.
  if (said.size >= REMEMBERED) return;
  const fiber = Fiber.getCurrent();
  if (fiber === undefined || !startsTraceAt(fiber)) return;
  const chain = chainOf(fiber.getRef(References.CurrentStackFrame));
  if (options.named === true && chain.length === 0) return;
  const detachedAt = forkedFrom(fiber.getRef(DetachedAt));
  if (detachedAt !== undefined) chain.unshift(`detached at ${detachedAt}`);
  const key = `${call} ${chain.join(" < ")}`;
  if (said.has(key)) return;
  said.add(key);
  Effect.runForkWith(fiber.context)(
    Effect.logWarning("telemetry: a sealant call outside any span starts its own trace").pipe(
      Effect.annotateLogs({ call, caller: chain.length === 0 ? "unknown" : chain.join(" < ") }),
    ),
  );
};

/** Forget what was said: for tests. */
export const resetStrayCalls = (): void => said.clear();
