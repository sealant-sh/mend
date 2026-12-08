import { SessionId } from "@mend/domain";
import { Effect, Context, Layer } from "effect";

import { makeLaunchGate } from "../../launch-gate.ts";
import type { LaunchGate } from "../../launch-gate.ts";
import { launchCancelled } from "../capture.ts";
import { LaunchCancelledError } from "../refusals.ts";
import { stopUnderWay as stopUnderWayIn, SessionScopeRegistry } from "../session-scope-registry.ts";

/** What SessionGates offers the rest of the engine. */
export interface SessionGatesShape {
  readonly launchGate: LaunchGate;
  readonly stoppedDuringLaunch: (sessionId: SessionId) => boolean;
  readonly conversationStarting: (sessionId: SessionId) => boolean;
  readonly awaitConversationStarting: (sessionId: SessionId) => Effect.Effect<void>;
  readonly refuseIfStoppedDuringLaunch: (
    sessionId: SessionId,
  ) => Effect.Effect<void, LaunchCancelledError>;
  readonly stopTailRunning: (sessionId: SessionId) => boolean;
  readonly stopTailsSettled: (sessionId: SessionId) => Effect.Effect<void>;
  readonly stopUnderWay: (sessionId: SessionId) => boolean;
}

/**
 * Each session's gates in this process: one launch verb at a time, and whether a Stop, a stop tail
 * or a conversation launch is under way (`launch-gate.ts`).
 */
export class SessionGates extends Context.Service<SessionGates, SessionGatesShape>()(
  "@mend/sessions/engine/capture/SessionGates",
) {
  static readonly make: Effect.Effect<SessionGatesShape, never, SessionScopeRegistry> = Effect.gen(
    function* () {
      // Each session's live state, locks and background fibers in this process.
      const sessionScopes = yield* SessionScopeRegistry;

      /** One launch verb per session at a time (`launch-gate.ts`). */
      const launchGate = makeLaunchGate(sessionScopes);

      /**
       * Its owner stopped the session while a launch was under way (alpha 2026-10-01, 3c4e991b).
       * The stop came two seconds before the agent's process row: it found no agent to end,
       * settled `stopped` and drained the executor, and the launch went on, started the agent and
       * its row reopened the session as `running`, with nothing behind it once the drain ended the
       * machine. A launch looks here just before it starts the agent
       * (`refuseIfStoppedDuringLaunch`), and one that started it anyway is stopped again as it
       * ends (`oneLaunch`).
       */
      const stoppedDuringLaunch = (sessionId: SessionId) =>
        sessionScopes.peek(sessionId).stoppedDuringLaunch;

      /**
       * A conversation launch is under way for the session (`launchProtocol`), from its admission
       * to its end: a message sent meanwhile, before its process is hosted, waits for that process
       * on the server (SLNT-1237).
       */
      const conversationStarting = (sessionId: SessionId) =>
        sessionScopes.peek(sessionId).conversationStarting;

      /**
       * Until a conversation launch of the session is under way here that no Stop has cancelled;
       * at once when one is. A cancelled one only stands down, and keeps nothing for its agent.
       */
      const awaitConversationStarting = (sessionId: SessionId) =>
        Effect.asVoid(
          sessionScopes.awaitState(
            sessionId,
            (state) => state.conversationStarting && !state.stoppedDuringLaunch,
          ),
        );

      /** The launch stands down before its agent starts: nothing of it runs after the stop. */
      const refuseIfStoppedDuringLaunch = (sessionId: SessionId) =>
        Effect.suspend(() =>
          stoppedDuringLaunch(sessionId) ? Effect.fail(launchCancelled()) : Effect.void,
        );

      /** The session's forked stop tail (harvest, then the sweep) is still running here. */
      const stopTailRunning = (sessionId: SessionId) => sessionScopes.peek(sessionId).stopTail;

      /**
       * Until every Stop of the session in flight has ended, its tail and later Stops' included:
       * the discard waits for all of them before it releases the lease.
       */
      const stopTailsSettled = (sessionId: SessionId) =>
        Effect.asVoid(sessionScopes.awaitState(sessionId, (state) => state.stopsInFlight === 0));

      /** A Stop asked and not yet answered: a planned relaunch picked up meanwhile launches nothing. */
      const stopUnderWay = (sessionId: SessionId) => stopUnderWayIn(sessionScopes.peek(sessionId));

      return SessionGates.of({
        launchGate,
        stoppedDuringLaunch,
        conversationStarting,
        awaitConversationStarting,
        refuseIfStoppedDuringLaunch,
        stopTailRunning,
        stopTailsSettled,
        stopUnderWay,
      });
    },
  );
  static readonly layer: Layer.Layer<SessionGates, never, SessionScopeRegistry> = Layer.effect(
    this,
    this.make,
  );
}
