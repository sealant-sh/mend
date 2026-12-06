import * as os from "node:os";
import { Worker } from "node:worker_threads";

import { Deferred, Duration, Effect, Exit, Layer, Schema, Semaphore, type Scope } from "effect";
import * as Context from "effect/Context";

import type { FramebufferRead } from "./rfb-framebuffer.ts";

export type WorkerRequest =
  | { readonly _tag: "Decode"; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly _tag: "Copy" }
  | { readonly _tag: "Encode"; readonly bytes: Uint8Array<ArrayBuffer> }
  /** The thread finishes the request it is on, answers it, and exits. */
  | { readonly _tag: "Stop" };

/** `Started` is the thread's first message, once its module has loaded; the rest answer requests. */
export type WorkerReply =
  | { readonly _tag: "Started" }
  | { readonly _tag: "Decoded"; readonly read: FramebufferRead }
  | { readonly _tag: "Pixels"; readonly pixels: Uint8Array<ArrayBuffer> }
  | { readonly _tag: "Png"; readonly png: Uint8Array };

type Reply<Tag extends WorkerReply["_tag"]> = Extract<WorkerReply, { readonly _tag: Tag }>;

/** `screen-worker.ts` beside this module, as tests and `node` running the source load it. */
export const SCREEN_WORKER = new URL("./screen-worker.ts", import.meta.url);
/**
 * The module each screen thread runs: this package's own, unless the process ships its own build
 * of it (the API's bundle does) and says so with `Layer.succeed`.
 */
export const ScreenWorkerModule: Context.Reference<URL> = Context.Reference<URL>(
  "@mend/sessions/screen/ScreenWorkerModule",
  { defaultValue: () => SCREEN_WORKER },
);
/** At most this many decodes, and as many encodes, run at once across every hand. */
export const SCREEN_WORKERS_AT_ONCE = Math.max(1, Math.min(4, os.availableParallelism() - 1));
export const DECODE_DEADLINE = Duration.seconds(2);
export const ENCODE_DEADLINE = Duration.seconds(2);

export class WorkerStopped extends Schema.TaggedError<WorkerStopped>()("WorkerStopped", {
  reason: Schema.Literals(["deadline", "failed"]),
}) {}

export interface Decoder {
  readonly decode: (bytes: Uint8Array) => Effect.Effect<FramebufferRead, WorkerStopped>;
  readonly copy: Effect.Effect<Uint8Array<ArrayBuffer>, WorkerStopped>;
  /** Fails once the decoder's thread has gone, whether or not a request was waiting. */
  readonly stopped: Effect.Effect<never, WorkerStopped>;
}

export class ScreenWorkers extends Context.Service<
  ScreenWorkers,
  {
    /** One hand's framebuffer, on a thread of its own until the scope closes. */
    readonly decoder: Effect.Effect<Decoder, never, Scope.Scope>;
    readonly encodePng: (
      pixels: Uint8Array<ArrayBuffer>,
    ) => Effect.Effect<Uint8Array, WorkerStopped>;
  }
>()("@mend/sessions/screen/ScreenWorkers") {
  static readonly layer: Layer.Layer<ScreenWorkers> = Layer.effect(
    ScreenWorkers,
    Effect.gen(function* () {
      const url = yield* ScreenWorkerModule;
      const decodes = yield* Semaphore.make(SCREEN_WORKERS_AT_ONCE);
      const encodes = yield* Semaphore.make(SCREEN_WORKERS_AT_ONCE);
      const idle: Array<Thread> = [];
      yield* Effect.addFinalizer(() => Effect.forEach(idle.splice(0), (thread) => thread.stop));
      return {
        decoder: Effect.acquireRelease(
          Effect.sync(() => threadOf(url)),
          (thread) => thread.stop,
        ).pipe(
          Effect.map((thread) => ({
            decode: (bytes) =>
              decodes.withPermit(
                thread
                  .ask({ _tag: "Decode", bytes: new Uint8Array(bytes) }, "Decoded", DECODE_DEADLINE)
                  .pipe(Effect.map((reply) => reply.read)),
              ),
            copy: thread
              .ask({ _tag: "Copy" }, "Pixels", DECODE_DEADLINE)
              .pipe(Effect.map((reply) => reply.pixels)),
            stopped: thread.stopped,
          })),
        ),
        encodePng: (pixels) =>
          encodes.withPermit(
            Effect.suspend(() => {
              const thread = idle.pop() ?? threadOf(url);
              return thread.ask({ _tag: "Encode", bytes: pixels }, "Png", ENCODE_DEADLINE).pipe(
                Effect.onExit((exit) =>
                  Exit.isSuccess(exit) ? Effect.sync(() => idle.push(thread)) : thread.stop,
                ),
                Effect.map((reply) => reply.png),
              );
            }),
          ),
      };
    }),
  );
}

interface Thread {
  readonly ask: <Tag extends WorkerReply["_tag"]>(
    request: WorkerRequest,
    tag: Tag,
    deadline: Duration.Duration,
  ) => Effect.Effect<Reply<Tag>, WorkerStopped>;
  /** Asks the thread to stop, and waits until it has. */
  readonly stop: Effect.Effect<void>;
  readonly stopped: Effect.Effect<never, WorkerStopped>;
}

const isReply = <Tag extends WorkerReply["_tag"]>(
  reply: WorkerReply | undefined,
  tag: Tag,
): reply is Reply<Tag> => reply?._tag === tag;

const STOP: WorkerRequest = { _tag: "Stop" };

/**
 * A thread is never `terminate()`d. Terminating one between a zlib handle's construction and its
 * init, which every decode and encode does, aborts the whole process in Node's cleanup
 * (`close before init`, SLNT-759). So a stop is a message the thread reads once it has answered
 * the request it is on, and a request past its deadline leaves its thread to finish that request and
 * exit: a decode or encode is bounded by the bytes it was given, so the thread always does.
 */
const threadOf = (url: URL): Thread => {
  const worker = new Worker(url);
  worker.unref();
  let alive = true;
  let stopAsked = false;
  let ending: WorkerStopped["reason"] = "failed";
  const started = Deferred.makeUnsafe<void>();
  const exited = Deferred.makeUnsafe<void>();
  const waiting: Array<(reply: WorkerReply | undefined) => void> = [];
  const watchers: Array<() => void> = [];
  const stopped = () => {
    alive = false;
    Deferred.doneUnsafe(started, Exit.void);
    for (const resume of waiting.splice(0)) resume(undefined);
    for (const notify of watchers.splice(0)) notify();
  };
  worker.on("message", (reply: WorkerReply) => {
    if (reply._tag === "Started") Deferred.doneUnsafe(started, Exit.void);
    else waiting.shift()?.(reply);
  });
  worker.on("error", stopped);
  worker.on("exit", () => {
    stopped();
    Deferred.doneUnsafe(exited, Exit.void);
  });
  const askToStop = () => {
    if (stopAsked) return;
    stopAsked = true;
    // Held until it exits, so that a wait for the exit is not cut short by an empty event loop.
    worker.ref();
    worker.postMessage(STOP, []);
  };
  const stop = Effect.suspend(() => {
    if (!alive) return Effect.void;
    askToStop();
    return Deferred.await(exited);
  });
  const failed = new WorkerStopped({ reason: "failed" });
  return {
    stop,
    stopped: Effect.callback<never, WorkerStopped>((resume) => {
      const end = () => resume(Effect.fail(new WorkerStopped({ reason: ending })));
      if (!alive) return end();
      watchers.push(end);
    }),
    // The deadline bounds the request, not the thread's start, which a busy machine can make long.
    ask: (request, tag, deadline) =>
      Effect.andThen(
        Deferred.await(started),
        Effect.callback<WorkerReply | undefined>((resume) => {
          if (!alive) return resume(Effect.succeed(undefined));
          waiting.push((reply) => resume(Effect.succeed(reply)));
          worker.postMessage(request, "bytes" in request ? [request.bytes.buffer] : []);
        }).pipe(
          Effect.flatMap((reply) =>
            isReply(reply, tag) ? Effect.succeed(reply) : Effect.fail(failed),
          ),
          Effect.timeoutOrElse({
            duration: deadline,
            orElse: () =>
              Effect.sync(() => {
                ending = "deadline";
                askToStop();
                stopped();
              }).pipe(Effect.andThen(Effect.fail(new WorkerStopped({ reason: "deadline" })))),
          }),
        ),
      ),
  };
};
