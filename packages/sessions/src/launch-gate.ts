import type { SessionId } from "@mend/domain";
import { SealantPlatformError } from "@mend/sealant";
import { Effect } from "effect";

import type {
  SessionGate,
  SessionLiveState,
  SessionScopeRegistryShape,
} from "./engine/session-scope-registry.ts";
import { launchUnderWay } from "./engine/session-scope-registry.ts";

/** The code of a launch refused because another launch of the session is still under way. */
export const SESSION_STARTING = "session_starting";

/** The code of a launch or follow-up refused because the session's agent is already live. */
export const SESSION_ACTIVE = "session_active";

export const LAUNCH_UNDER_WAY_WORDS =
  "starting · a launch of this session is already under way · nothing new started";

/** Whether a launch waiting for the current holder may retry admission. */
export type LaunchRelease = "released" | "cancelled" | "superseded";

/**
 * One launch verb per session at a time (alpha 2026-09-30, 523ce2cb). A resume leaves the settled
 * row as it is until its agent runs, so a second resume sent meanwhile (a phone still showing
 * Resume) found nothing live, drained the first one's new executor and created another, three
 * times over, while the first carried on setting up a machine that was gone. The gate refuses
 * the second; the first carries on, and the gate opens again however it ends.
 *
 * The gate is the `gate` of the session's live state (`SessionScopeRegistry`), and a hold keeps
 * the session's scope open, so the state lives exactly as long as someone holds or waits for it.
 */
export interface LaunchGate {
  readonly run: (
    sessionId: SessionId,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | SealantPlatformError, R>;
  /**
   * `run`, answering a refusal with `refused` (a public launch says why in its own terms; a hold
   * answers the session as it stands). Work between launches (`runBetween`) is waited for, not
   * refused.
   */
  readonly runOr: <A2, E2, R2>(
    sessionId: SessionId,
    refused: Effect.Effect<A2, E2, R2>,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A | A2, E | E2, R | R2>;
  /**
   * `run`, waiting for the launch under way to end instead of refusing. For Mend's own recovery
   * of an agent a restart left behind (SLNT-167): it must run, but only between launches, and it
   * reads what it recovers again once it holds the gate.
   */
  readonly runWhenFree: (
    sessionId: SessionId,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /**
   * Work between the session's launches, not a launch (a display going back, ADR 0020): it waits
   * for the holder as `runWhenFree` does, and a launch sent while it runs waits for it in turn
   * instead of being refused. `underWay` stays false: nothing of the session is starting.
   */
  readonly runBetween: (
    sessionId: SessionId,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** `runBetween` while nothing holds the gate; `busy` at once otherwise. */
  readonly runBetweenOr: <A2, E2, R2>(
    sessionId: SessionId,
    busy: Effect.Effect<A2, E2, R2>,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A | A2, E | E2, R | R2>;
  /**
   * Wait only for the current holder. One waiter retries admission after its release; the
   * others are superseded, even if that retry finishes before they wake.
   */
  readonly awaitCurrent: (sessionId: SessionId) => Effect.Effect<LaunchRelease>;
  /** A person's new Stop cancels launches waiting for the old holder's teardown. */
  readonly cancelWaiting: (sessionId: SessionId) => Effect.Effect<void>;
  /** A new launch waits for the current holder, even if that holder was stopped. */
  readonly waitingForRelease: (sessionId: SessionId) => boolean;
  /**
   * A launch of the session is under way, or waits for work between launches to end; that work
   * alone is not one.
   */
  readonly underWay: (sessionId: SessionId) => boolean;
}

type Held = Extract<SessionGate, { readonly _tag: "Held" }>;
type Holder = Held["holder"];

/** The hold taken, or the one in the way. */
type Taking =
  | { readonly taken: true; readonly turn: number }
  | { readonly taken: false; readonly by: Held };

const take =
  (holder: Holder) =>
  (state: SessionLiveState): readonly [Taking, SessionLiveState] =>
    state.gate._tag === "Held"
      ? [{ taken: false, by: state.gate }, state]
      : [
          { taken: true, turn: state.turns },
          {
            ...state,
            gate: { _tag: "Held", holder, turn: state.turns, waiters: 0, cancels: 0 },
            turns: state.turns + 1,
          },
        ];

const give =
  (turn: number) =>
  (state: SessionLiveState): SessionLiveState =>
    state.gate._tag === "Held" && state.gate.turn === turn
      ? { ...state, gate: { _tag: "Free" } }
      : state;

/** The hold `by` has ended: the gate is free, or held by a later turn. */
const endedHold = (by: Held) => (state: SessionLiveState) =>
  state.gate._tag === "Free" || state.gate.turn !== by.turn;

/** Registers a waiter on the current hold, or answers that nothing holds the gate. */
const register = (state: SessionLiveState): readonly [Held | null, SessionLiveState] =>
  state.gate._tag === "Free"
    ? [null, state]
    : [state.gate, { ...state, gate: { ...state.gate, waiters: state.gate.waiters + 1 } }];

const unregister =
  (by: Held) =>
  (state: SessionLiveState): SessionLiveState =>
    state.gate._tag === "Held" && state.gate.turn === by.turn && state.gate.cancels === by.cancels
      ? { ...state, gate: { ...state.gate, waiters: Math.max(0, state.gate.waiters - 1) } }
      : state;

/** The first waiter on a hold to see its release retries admission; the rest give way. */
const admit =
  (by: Held) =>
  (state: SessionLiveState): readonly [LaunchRelease, SessionLiveState] =>
    state.admittedTurn >= by.turn
      ? ["superseded", state]
      : ["released", { ...state, admittedTurn: by.turn }];

export const makeLaunchGate = (registry: SessionScopeRegistryShape): LaunchGate => {
  /**
   * Takes the gate as `holder` and runs `effect` under it, or answers `busy` with the hold in the
   * way. The gate is given back however `effect` ends, and taking it cannot be interrupted
   * between the take and the release being installed.
   */
  const holding =
    (sessionId: SessionId, holder: Holder) =>
    <A, E, R, A2, E2, R2>(
      effect: Effect.Effect<A, E, R>,
      busy: (by: Held) => Effect.Effect<A2, E2, R2>,
    ): Effect.Effect<A | A2, E | E2, R | R2> =>
      registry.hold(sessionId)(
        Effect.uninterruptibleMask((restore) =>
          Effect.flatMap(
            registry.modify(sessionId, take(holder)),
            (taking): Effect.Effect<A | A2, E | E2, R | R2> =>
              taking.taken
                ? restore(effect).pipe(
                    Effect.ensuring(registry.update(sessionId, give(taking.turn))),
                  )
                : restore(busy(taking.by)),
          ),
        ),
      );

  const awaitRelease = (sessionId: SessionId, by: Held) =>
    Effect.asVoid(registry.awaitState(sessionId, endedHold(by)));

  /** Counted as queued while it waits, so a Stop sent meanwhile finds the launch. */
  const queueBehind = (sessionId: SessionId, by: Held) =>
    Effect.acquireUseRelease(
      registry.update(sessionId, (state) => ({ ...state, queued: state.queued + 1 })),
      () => awaitRelease(sessionId, by),
      () =>
        registry.update(sessionId, (state) => ({
          ...state,
          queued: Math.max(0, state.queued - 1),
        })),
    );

  const runOr =
    <A2, E2, R2>(sessionId: SessionId, refused: Effect.Effect<A2, E2, R2>) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | A2, E | E2, R | R2> => {
      const attempt: Effect.Effect<A | A2, E | E2, R | R2> = holding(sessionId, "launch")(
        effect,
        (by) =>
          by.holder === "launch"
            ? refused
            : Effect.andThen(
                queueBehind(sessionId, by),
                Effect.suspend(() => attempt),
              ),
      );
      return attempt;
    };

  const whenFree =
    (sessionId: SessionId, holder: Holder) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
      const attempt: Effect.Effect<A, E, R> = holding(sessionId, holder)(effect, (by) =>
        Effect.andThen(
          awaitRelease(sessionId, by),
          Effect.suspend(() => attempt),
        ),
      );
      return attempt;
    };

  const awaitCurrent = (sessionId: SessionId): Effect.Effect<LaunchRelease> =>
    registry.hold(sessionId)(
      Effect.uninterruptibleMask((restore) =>
        Effect.flatMap(
          registry.modify(sessionId, register),
          (by): Effect.Effect<LaunchRelease> =>
            by === null
              ? Effect.succeed("released")
              : restore(
                  registry.awaitState(
                    sessionId,
                    (state) =>
                      endedHold(by)(state) ||
                      (state.gate._tag === "Held" && state.gate.cancels !== by.cancels),
                  ),
                ).pipe(
                  Effect.ensuring(registry.update(sessionId, unregister(by))),
                  Effect.flatMap((state) =>
                    endedHold(by)(state)
                      ? registry.modify(sessionId, admit(by))
                      : Effect.succeed<LaunchRelease>("cancelled"),
                  ),
                ),
        ),
      ),
    );

  return {
    run: (sessionId) =>
      runOr(
        sessionId,
        Effect.fail(
          new SealantPlatformError({
            code: SESSION_STARTING,
            status: 409,
            message: LAUNCH_UNDER_WAY_WORDS,
            cause: null,
          }),
        ),
      ),
    runOr,
    runWhenFree: (sessionId) => whenFree(sessionId, "launch"),
    runBetween: (sessionId) => whenFree(sessionId, "between"),
    runBetweenOr:
      <A2, E2, R2>(sessionId: SessionId, busy: Effect.Effect<A2, E2, R2>) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        holding(sessionId, "between")(effect, () => busy),
    awaitCurrent,
    cancelWaiting: (sessionId) =>
      registry.update(sessionId, (state) =>
        state.gate._tag === "Held" && state.gate.waiters > 0
          ? { ...state, gate: { ...state.gate, waiters: 0, cancels: state.gate.cancels + 1 } }
          : state,
      ),
    waitingForRelease: (sessionId) => {
      const { gate } = registry.peek(sessionId);
      return gate._tag === "Held" && gate.waiters > 0;
    },
    underWay: (sessionId) => launchUnderWay(registry.peek(sessionId)),
  };
};
