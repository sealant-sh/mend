import { SCREEN_LIMITS, type ScreenActionResult } from "@mend/domain/workbench";
import { withSealantRequestPriority } from "@mend/sealant";
import type { ForwardBytes } from "@mend/sealant";
import { logFailureByName } from "@mend/telemetry";
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Queue,
  Redacted,
  Schema,
  Semaphore,
} from "effect";

import type { Step } from "./hand-steps.ts";
import {
  type Held,
  type Input,
  NOTHING_HELD,
  clientCutText,
  encodeInput,
  framebufferUpdateRequest,
  hold,
  releaseAll,
} from "./rfb-client.ts";
import {
  type FramebufferRefusal,
  HAND_SETUP,
  SCREEN_HEIGHT,
  SCREEN_WIDTH,
} from "./rfb-framebuffer.ts";
import { ByteQueue } from "./rfb-queue.ts";
import { type SignInRefusal, VncSignIn } from "./rfb-sign-in.ts";
import { ScreenWorkers, type WorkerStopped } from "./screen-workers.ts";

const SETTLE_QUIET_MS = 300;
const SETTLE_MOST_MS = 2_000;
const SLICE_MS = 100;
const PACE_MS = 20;
const QUEUED_AT_MOST = 256;
const SIGN_IN_DEADLINE = Duration.seconds(10);
/** Longest a server message read in part may go without another byte. */
const STALL_DEADLINE = Duration.seconds(10);
const RELEASE_DEADLINE = Duration.seconds(1);
/** Shift, Control, Caps Lock, Shift Lock, Meta, Alt, Super and Hyper, then AltGr. */
const MODIFIERS = [...Array.from({ length: 14 }, (_, at) => 0xffe1 + at), 0xfe03];
const BOOT_RESET = [
  encodeInput({ _tag: "Pointer", buttons: 0, x: 0, y: 0 }),
  ...MODIFIERS.map((keysym) => encodeInput({ _tag: "Key", down: false, keysym })),
];

/**
 * Xvnc binds a keysym its keymap lacks to a spare keycode and, once none is spare, rebinds one, so
 * an X client must have read each such key before the next is sent.
 */
const rebound = (input: Input | undefined) =>
  input?._tag === "Key" &&
  !input.down &&
  ((input.keysym >= 0xa0 && input.keysym <= 0xff) || input.keysym >= 0x01000000);

/**
 * X copies a keyboard's keymap into the master keyboard when that keyboard sends a key after
 * another one did, which drops a keysym Xvnc had just added to the master. A Shift tap first makes
 * Xvnc's keyboard the master's current one.
 */
const SHIFT_TAP: ReadonlyArray<Input> = [
  { _tag: "Key", down: true, keysym: 0xffe1 },
  { _tag: "Key", down: false, keysym: 0xffe1 },
];

/** A step's inputs in the runs that each end at a rebound key, which the next must wait behind. */
const pacedRuns = (inputs: ReadonlyArray<Input>): ReadonlyArray<ReadonlyArray<Input>> => {
  const sent = inputs.some(rebound) ? [...SHIFT_TAP, ...inputs] : inputs;
  const runs: Array<ReadonlyArray<Input>> = [];
  let from = 0;
  for (let at = 0; at < sent.length - 1; at++) {
    if (!rebound(sent[at])) continue;
    runs.push(sent.slice(from, at + 1));
    from = at + 1;
  }
  runs.push(sent.slice(from));
  return runs;
};

export type HandEndReason =
  | SignInRefusal
  | FramebufferRefusal
  | "sign-in-deadline"
  | "decode-deadline"
  | "decoder-failed"
  | "stream-stalled"
  | "connection-failed"
  | "closed";

const isHandEndReason = (value: unknown): value is HandEndReason => typeof value === "string";

export class HandEnded extends Schema.TaggedError<HandEnded>()("HandEnded", {
  reason: Schema.declare(isHandEndReason),
}) {}

export interface Answer {
  readonly results: ReadonlyArray<ScreenActionResult>;
  readonly png: Uint8Array;
}

export interface Hand {
  /** Runs each step while `epoch` is current and the batch is within its limit, then answers the settled frame. */
  readonly act: (
    steps: ReadonlyArray<Step>,
    epoch: number,
  ) => Effect.Effect<Answer, HandEnded | WorkerStopped>;
  readonly look: Effect.Effect<Uint8Array, HandEnded | WorkerStopped>;
  /** A holder's input, sent only while `epoch` is current. */
  readonly relay: (inputs: ReadonlyArray<Input>, epoch: number) => Effect.Effect<void, HandEnded>;
  /** A holder's paste, put on the screen's clipboard only while `epoch` is current; true once sent. */
  readonly paste: (text: string, epoch: number) => Effect.Effect<boolean, HandEnded>;
  /** A key-up and a button-up for everything held, at each change of holder, ahead of the queue. */
  readonly release: Effect.Effect<void, HandEnded>;
  readonly ended: Effect.Effect<never, HandEnded>;
}

export interface HandOptions {
  readonly bytes: ForwardBytes;
  readonly password: Redacted.Redacted;
  readonly currentEpoch: Effect.Effect<number>;
}

const ended = (reason: HandEndReason) => new HandEnded({ reason });
const decoderEnded = (stopped: WorkerStopped) =>
  ended(stopped.reason === "deadline" ? "decode-deadline" : "decoder-failed");

/** The screen's one input connection: signs in, keeps the framebuffer current, and runs one queue. */
export const openHand = Effect.fnUntraced(function* (options: HandOptions) {
  const { bytes, currentEpoch } = options;
  const workers = yield* ScreenWorkers;
  const decoder = yield* workers.decoder;
  const end = yield* Deferred.make<never, HandEnded>();
  const ready = yield* Deferred.make<void>();
  const writing = yield* Semaphore.make(1);
  const tasks = yield* Queue.bounded<Effect.Effect<void>>(QUEUED_AT_MOST);
  /** Releases, each run as soon as the task running now is done, ahead of everything in `tasks`. */
  const releases: Array<Effect.Effect<void>> = [];
  const nextTask = Effect.suspend(() => releases.shift() ?? Effect.flatten(Queue.take(tasks)));
  let held: Held = NOTHING_HELD;
  let lastUpdate = 0;

  const send = (messages: ReadonlyArray<Uint8Array>) =>
    writing
      .withPermit(bytes.write(Buffer.concat(messages)))
      .pipe(Effect.mapError(() => ended("connection-failed")));
  const press = (inputs: ReadonlyArray<Input>) =>
    Effect.suspend(() => {
      held = inputs.reduce(hold, held);
      return send(inputs.map(encodeInput));
    });
  /**
   * Runs `effect` only while the hand is open. The hand's ending interrupts it, and its failure or
   * defect ends the hand: a reader that died must not leave it open with nobody reading. `end`
   * races first, so a hand already ended never starts `effect`.
   */
  const whileOpen = <A>(effect: Effect.Effect<A, HandEnded>) =>
    Deferred.await(end).pipe(
      Effect.raceFirst(effect),
      Effect.onError((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : Deferred.failCause(end, cause),
      ),
    );
  const current = (epoch: number) => Effect.map(currentEpoch, (now) => now === epoch);
  const sleepUntil = (until: () => number, epoch: number | undefined) =>
    Effect.gen(function* () {
      for (;;) {
        const left = until() - (yield* Clock.currentTimeMillis);
        if (left <= 0 || (epoch !== undefined && !(yield* current(epoch)))) return;
        yield* Effect.sleep(Math.min(left, SLICE_MS));
      }
    });
  const settledFrame = (epoch?: number) =>
    Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis;
      const quietAt = () => Math.max(lastUpdate, start) + SETTLE_QUIET_MS;
      yield* sleepUntil(() => Math.min(quietAt(), start + SETTLE_MOST_MS), epoch);
      return yield* decoder.copy.pipe(Effect.mapError(decoderEnded));
    });
  const skipped = (epoch: number, limit: number): Effect.Effect<ScreenActionResult | undefined> =>
    Effect.gen(function* () {
      if (!(yield* current(epoch))) return "skipped: taken over";
      if ((yield* Clock.currentTimeMillis) >= limit) return "skipped: time limit";
      return undefined;
    });
  const pressPaced = (
    inputs: ReadonlyArray<Input>,
    epoch: number,
    limit: number,
  ): Effect.Effect<ScreenActionResult, HandEnded> =>
    Effect.gen(function* () {
      for (const [at, run] of pacedRuns(inputs).entries()) {
        if (at > 0) {
          yield* Effect.sleep(PACE_MS);
          const skip = yield* skipped(epoch, limit);
          if (skip !== undefined) {
            yield* press(releaseAll(held));
            return skip;
          }
        }
        yield* press(run);
      }
      return "done";
    });
  const perform = (
    step: Step,
    epoch: number,
    limit: number,
  ): Effect.Effect<ScreenActionResult, HandEnded> =>
    step._tag === "Inputs"
      ? pressPaced(step.inputs, epoch, limit)
      : Effect.flatMap(Clock.currentTimeMillis, (now) =>
          sleepUntil(() => Math.min(now + step.ms, limit), epoch),
        ).pipe(Effect.as("done"));
  const enqueue = <A>(
    task: Effect.Effect<A, HandEnded>,
    offer: (queued: Effect.Effect<void>) => Effect.Effect<unknown>,
  ) =>
    whileOpen(
      Effect.gen(function* () {
        const done = yield* Deferred.make<A, HandEnded>();
        yield* offer(Deferred.into(whileOpen(task), done).pipe(Effect.asVoid));
        return yield* Deferred.await(done);
      }),
    );
  const run = <A>(task: Effect.Effect<A, HandEnded>) =>
    enqueue(task, (queued) => Queue.offer(tasks, queued));
  const runFirst = <A>(task: Effect.Effect<A, HandEnded>) =>
    enqueue(task, (queued) =>
      Effect.sync(() => {
        releases.push(queued);
        // Wakes a queue waiting empty; a full one is not waiting, and takes the release next.
        Queue.offerUnsafe(
          tasks,
          Effect.suspend(() => releases.shift() ?? Effect.void),
        );
      }),
    );

  const reader = Effect.gen(function* () {
    const signIn = new VncSignIn(Redacted.value(options.password));
    const handshake = new ByteQueue();
    let signedIn = false;
    let partial = false;
    const readServer = () => {
      const read = bytes.read().pipe(Effect.mapError(() => ended("connection-failed")));
      return partial
        ? read.pipe(
            Effect.timeoutOrElse({
              duration: STALL_DEADLINE,
              orElse: () => Effect.fail(ended("stream-stalled")),
            }),
          )
        : read;
    };
    for (;;) {
      const read = yield* readServer();
      if (read.kind === "eof") return yield* ended("closed");
      let chunk = read.bytes;
      if (!signedIn) {
        handshake.push(chunk);
        const step = signIn.read(handshake);
        if (step._tag === "Refused") return yield* ended(step.reason);
        yield* send(step.send);
        if (step._tag === "Pending") continue;
        signedIn = true;
        chunk = handshake.take(handshake.length);
        if (chunk.length === 0) continue;
      }
      const decoded = yield* decoder.decode(chunk).pipe(Effect.mapError(decoderEnded));
      if (decoded._tag === "Refused") return yield* ended(decoded.reason);
      partial = decoded.partial;
      for (const event of decoded.events) {
        if (event._tag === "Ready") {
          yield* send([...HAND_SETUP, ...BOOT_RESET]);
          yield* Deferred.succeed(ready, undefined);
        } else if (event._tag === "Updated") {
          lastUpdate = yield* Clock.currentTimeMillis;
          yield* send([framebufferUpdateRequest(true, SCREEN_WIDTH, SCREEN_HEIGHT)]);
        }
      }
    }
  });

  yield* Effect.forkScoped(
    Effect.forever(nextTask).pipe(
      logFailureByName("screen hand: the task loop stopped"),
      withSealantRequestPriority("normal"),
    ),
  );
  yield* Effect.forkScoped(whileOpen(reader).pipe(withSealantRequestPriority("normal")));
  yield* Effect.forkScoped(
    whileOpen(decoder.stopped.pipe(Effect.mapError(decoderEnded))).pipe(
      withSealantRequestPriority("normal"),
    ),
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Deferred.fail(end, ended("closed"));
      yield* Effect.suspend(() => press(releaseAll(held))).pipe(
        Effect.timeout(RELEASE_DEADLINE),
        Effect.ignore({ log: "Warn", message: "hand: press failed; skipped" }),
      );
      yield* bytes.close();
    }),
  );
  yield* whileOpen(
    Deferred.await(ready).pipe(
      Effect.timeoutOrElse({
        duration: SIGN_IN_DEADLINE,
        orElse: () => Effect.fail(ended("sign-in-deadline")),
      }),
    ),
  );

  const act = (steps: ReadonlyArray<Step>, epoch: number) =>
    run(
      Effect.gen(function* () {
        const limit = (yield* Clock.currentTimeMillis) + SCREEN_LIMITS.batchMs;
        const results: Array<ScreenActionResult> = [];
        for (const step of steps) {
          const skip =
            results.find((result) => result !== "done") ?? (yield* skipped(epoch, limit));
          results.push(skip ?? (yield* perform(step, epoch, limit)));
        }
        return { results, pixels: yield* settledFrame(epoch) };
      }),
    ).pipe(
      Effect.flatMap(({ results, pixels }) =>
        Effect.map(workers.encodePng(pixels), (png) => ({ results, png })),
      ),
    );

  return {
    act,
    look: run(settledFrame()).pipe(Effect.flatMap(workers.encodePng)),
    relay: (inputs, epoch) =>
      run(Effect.flatMap(current(epoch), (now) => (now ? press(inputs) : Effect.void))),
    paste: (text, epoch) =>
      run(
        Effect.flatMap(current(epoch), (now) =>
          now ? Effect.as(send([clientCutText(text)]), true) : Effect.succeed(false),
        ),
      ),
    release: runFirst(Effect.suspend(() => press(releaseAll(held)))),
    ended: Deferred.await(end),
  } satisfies Hand;
});
