import { SessionId } from "@mend/domain";
import { describe, expect, it, TestClock } from "@mend/test-ci/effect-vitest";
import { Deferred, Duration, Effect, Exit, Fiber, Option, Scope, Stream } from "effect";

import {
  idleState,
  isIdle,
  launchUnderWay,
  SESSION_SCOPE_IDLE,
  type SessionLiveState,
  SessionScopeRegistry,
} from "./session-scope-registry.ts";

const a = SessionId.make("session-a");
const b = SessionId.make("session-b");

const withRegistry = <A, E>(
  body: (registry: SessionScopeRegistry["Service"]) => Effect.Effect<A, E, SessionScopeRegistry>,
) =>
  Effect.gen(function* () {
    return yield* body(yield* SessionScopeRegistry);
  }).pipe(Effect.provide(SessionScopeRegistry.layer));

describe("SessionScopeRegistry", () => {
  it.effect("keeps one session's permits, fibers and state out of another's", () =>
    withRegistry((registry) =>
      Effect.gen(function* () {
        const holding = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const locked = yield* registry
          .withPermit(
            a,
            "harvest",
          )(Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release))))
          .pipe(Effect.forkChild);
        yield* Deferred.await(holding);

        // A's permit is taken; B's of the same name is not.
        const other = yield* registry.withPermit(b, "harvest")(Effect.succeed("b ran"));
        const sameUnavailable = yield* registry
          .withPermit(
            a,
            "harvest",
          )(Effect.succeed("a ran"))
          .pipe(Effect.timeoutOption(Duration.seconds(1)), Effect.forkChild);
        yield* TestClock.adjust(Duration.seconds(1));
        const sameOutcome = yield* Fiber.join(sameUnavailable);

        yield* registry.update(a, (state) => ({ ...state, stoppedDuringLaunch: true }));
        const aFiber = yield* registry.fork(a, "watch", Effect.never);
        const bFiber = yield* registry.fork(b, "watch", Effect.never);
        yield* registry.evict(a);

        const aExit = yield* Fiber.await(aFiber);
        const bStillRunning = bFiber.pollUnsafe() === undefined;
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(locked);

        return {
          other,
          sameTimedOut: sameOutcome._tag === "None",
          bState: registry.peek(b),
          aInterrupted: Exit.hasInterrupts(aExit),
          bStillRunning,
        };
      }),
    ).pipe(
      Effect.map((outcome) => {
        expect(outcome.other).toBe("b ran");
        expect(outcome.sameTimedOut).toBe(true);
        expect(outcome.bState.stoppedDuringLaunch).toBe(false);
        expect(outcome.aInterrupted).toBe(true);
        expect(outcome.bStillRunning).toBe(true);
      }),
    ),
  );

  it.effect("evicting a session interrupts every fiber it forked and closes its scope", () =>
    withRegistry((registry) =>
      Effect.gen(function* () {
        const finalized: string[] = [];
        const started = yield* Deferred.make<void>();
        const tracked = (name: string) =>
          Effect.never.pipe(
            Effect.ensuring(Effect.sync(() => finalized.push(name))),
            Effect.onInterrupt(() => Effect.void),
          );
        yield* registry.use(a, (session) =>
          Scope.addFinalizer(
            session.scope,
            Effect.sync(() => finalized.push("scope")),
          ),
        );
        const drain = yield* registry.fork(a, "drain", tracked("drain"));
        const sync = yield* registry.fork(
          a,
          "sync",
          Deferred.succeed(started, undefined).pipe(Effect.andThen(tracked("sync"))),
        );
        yield* Deferred.await(started);
        const liveBefore = yield* registry.live;

        yield* registry.evict(a);
        yield* Fiber.await(drain);
        yield* Fiber.await(sync);
        return { finalized, liveBefore, liveAfter: yield* registry.live };
      }),
    ).pipe(
      Effect.map(({ finalized, liveBefore, liveAfter }) => {
        expect(liveBefore).toBe(1);
        expect(liveAfter).toBe(0);
        expect(finalized.toSorted()).toEqual(["drain", "scope", "sync"]);
      }),
    ),
  );

  it.effect("one name runs one fiber: forkIfMissing leaves the one running alone", () =>
    withRegistry((registry) =>
      Effect.gen(function* () {
        const runs: string[] = [];
        const gate = yield* Deferred.make<void>();
        const first = yield* registry.fork(
          a,
          "supervise",
          Effect.sync(() => runs.push("first")).pipe(Effect.andThen(Deferred.await(gate))),
        );
        const second = yield* registry.forkIfMissing(
          a,
          "supervise",
          Effect.sync(() => runs.push("second")),
        );
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(first);
        const third = yield* registry.forkIfMissing(
          a,
          "supervise",
          Effect.sync(() => runs.push("third")),
        );
        if (Option.isSome(third)) yield* Fiber.join(third.value);
        return { runs, skipped: Option.isNone(second) };
      }),
    ).pipe(
      Effect.map(({ runs, skipped }) => {
        expect(skipped).toBe(true);
        expect(runs).toEqual(["first", "third"]);
      }),
    ),
  );

  it.effect("a scope nobody holds is closed after its idle time, and its state forgotten", () =>
    withRegistry((registry) =>
      Effect.gen(function* () {
        yield* registry.update(a, (state) => ({ ...state, turns: 3 }));
        const kept = registry.peek(a).turns;

        yield* TestClock.adjust(Duration.subtract(SESSION_SCOPE_IDLE, Duration.seconds(1)));
        const liveBeforeIdle = yield* registry.live;
        // Holding it again restarts its idle time.
        yield* registry.hold(a)(Effect.void);
        yield* TestClock.adjust(Duration.subtract(SESSION_SCOPE_IDLE, Duration.seconds(1)));
        const liveAfterTouch = yield* registry.live;

        yield* TestClock.adjust(Duration.seconds(2));
        return {
          kept,
          liveBeforeIdle,
          liveAfterTouch,
          liveAfterIdle: yield* registry.live,
          forgotten: registry.peek(a),
        };
      }),
    ).pipe(
      Effect.map((outcome) => {
        expect(outcome.kept).toBe(3);
        expect(outcome.liveBeforeIdle).toBe(1);
        expect(outcome.liveAfterTouch).toBe(1);
        expect(outcome.liveAfterIdle).toBe(0);
        expect(outcome.forgotten).toEqual(idleState);
      }),
    ),
  );

  it.effect("a fiber still running keeps its session's scope open past the idle time", () =>
    withRegistry((registry) =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const fiber = yield* registry.fork(a, "drain", Deferred.await(release));
        yield* TestClock.adjust(Duration.times(SESSION_SCOPE_IDLE, 3));
        const whileRunning = yield* registry.live;
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(fiber);
        yield* TestClock.adjust(Duration.sum(SESSION_SCOPE_IDLE, Duration.seconds(1)));
        return { whileRunning, after: yield* registry.live };
      }),
    ).pipe(
      Effect.map(({ whileRunning, after }) => {
        expect(whileRunning).toBe(1);
        expect(after).toBe(0);
      }),
    ),
  );

  it.effect("publishes each step of a launch and of the Stop that ends it", () =>
    withRegistry((registry) =>
      Effect.gen(function* () {
        const steps = [
          // Admitted: a launch holds the gate and its conversation is starting.
          (state: SessionLiveState): SessionLiveState => ({
            ...state,
            gate: { _tag: "Held", holder: "launch", turn: state.turns, waiters: 0, cancels: 0 },
            turns: state.turns + 1,
            conversationStarting: true,
          }),
          // The launch has ended and its agent runs: nothing is under way here.
          (state: SessionLiveState): SessionLiveState => ({
            ...state,
            gate: { _tag: "Free" },
            conversationStarting: false,
          }),
          // A Stop is asked.
          (state: SessionLiveState): SessionLiveState => ({
            ...state,
            stopsAsked: 1,
            stopsInFlight: 1,
          }),
          // It is answered, and its tail drains the executor.
          (state: SessionLiveState): SessionLiveState => ({
            ...state,
            stopsAsked: 0,
            stopTail: true,
          }),
          // The tail has ended.
          (state: SessionLiveState): SessionLiveState => ({
            ...state,
            stopsInFlight: 0,
            stopTail: false,
          }),
        ];
        return yield* registry.hold(a)(
          Effect.gen(function* () {
            const watcher = yield* registry
              .changes(a)
              .pipe(Stream.take(steps.length + 1), Stream.runCollect, Effect.forkChild);
            yield* Effect.yieldNow;
            for (const step of steps) yield* registry.update(a, step);
            return [...(yield* Fiber.join(watcher))].map(phaseOf);
          }),
        );
      }),
    ).pipe(
      Effect.map((phases) => {
        expect(phases).toEqual(["idle", "launching", "idle", "stopping", "draining", "idle"]);
      }),
    ),
  );

  it.effect("awaitState answers the first state that satisfies it", () =>
    withRegistry((registry) =>
      Effect.gen(function* () {
        const waiter = yield* registry
          .awaitState(a, (state) => state.stopsAsked > 0)
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* registry.update(a, (state) => ({ ...state, queued: 1 }));
        const stillWaiting = waiter.pollUnsafe() === undefined;
        yield* registry.update(a, (state) => ({ ...state, stopsAsked: 1 }));
        const answered = yield* Fiber.join(waiter);
        return { stillWaiting, answered };
      }),
    ).pipe(
      Effect.map(({ stillWaiting, answered }) => {
        expect(stillWaiting).toBe(true);
        expect(answered.stopsAsked).toBe(1);
        expect(launchUnderWay(answered)).toBe(true);
      }),
    ),
  );
});

/** A coarse reading of the state, for the lifecycle test. */
const phaseOf = (state: SessionLiveState) =>
  launchUnderWay(state)
    ? "launching"
    : state.stopsAsked > 0
      ? "stopping"
      : state.stopTail
        ? "draining"
        : isIdle(state)
          ? "idle"
          : "busy";
