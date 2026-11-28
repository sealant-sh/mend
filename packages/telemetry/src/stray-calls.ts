import { Context, Effect, Fiber, Option, References, Tracer } from "effect";

import { Tracing } from "./trace-shape.ts";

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
  const fiber = Fiber.getCurrent();
  if (fiber === undefined || !startsTraceAt(fiber)) return;
  const chain = chainOf(fiber.getRef(References.CurrentStackFrame));
  if (options.named === true && chain.length === 0) return;
  const key = `${call} ${chain.join(" < ")}`;
  if (said.has(key) || said.size >= REMEMBERED) return;
  said.add(key);
  Effect.runForkWith(fiber.context)(
    Effect.logWarning("telemetry: a sealant call outside any span starts its own trace").pipe(
      Effect.annotateLogs({ call, caller: chain.length === 0 ? "unknown" : chain.join(" < ") }),
    ),
  );
};

/** Forget what was said: for tests. */
export const resetStrayCalls = (): void => said.clear();
