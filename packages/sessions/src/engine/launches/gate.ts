import { SessionProcessesRepo, SessionsRepo } from "@mend/db";
import { SessionId } from "@mend/domain";
import { Effect, Fiber } from "effect";

import {
  type LaunchAdmission,
  Restart,
  refusalError,
  underWayRefusal,
  refusalOf,
  agentRanIn,
} from "../../launch-admission.ts";
import { launchCancelled } from "../capture.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { SessionLiveness } from "../conversation-state/session-liveness.ts";
import { LaunchCancelledError, launchUnderWayError } from "../refusals.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import type { Stops } from "./stop.ts";

export type GatingDeps = Pick<Stops, "stopAfterStoppedLaunch">;

/**
 * The launch gate around every launch verb: one launch at a time per session, a Stop that came in
 * during a launch run once it ends, and the public verbs' admission (SLNT-167).
 */
export const makeGating = (deps: GatingDeps) =>
  Effect.gen(function* () {
    const { stopAfterStoppedLaunch } = deps;

    const scope = yield* Effect.scope;

    const sessions = yield* SessionsRepo;

    const processes = yield* SessionProcessesRepo;

    const { launchGate, stoppedDuringLaunch, refuseIfStoppedDuringLaunch } = yield* SessionGates;

    const { agentIsLive } = yield* SessionLiveness;

    const { holdingLaunch } = yield* ProcessExits;

    const stoppedLaunch =
      (sessionId: SessionId) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.tap(() => refuseIfStoppedDuringLaunch(sessionId)),
          Effect.catchCause((cause) =>
            Effect.andThen(refuseIfStoppedDuringLaunch(sessionId), Effect.failCause(cause)),
          ),
          Effect.ensuring(stopAfterStoppedLaunch(sessionId)),
        );

    const gatedLaunch =
      <A2, E2, R2>(sessionId: SessionId, refused: Effect.Effect<A2, E2, R2>) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) => {
        const attempt: Effect.Effect<A | A2, E | E2 | LaunchCancelledError, R | R2> =
          Effect.suspend(() => {
            if (!launchGate.underWay(sessionId)) {
              return launchGate.runOr(
                sessionId,
                refused,
              )(stoppedLaunch(sessionId)(holdingLaunch(sessionId)(effect)));
            }
            if (!stoppedDuringLaunch(sessionId)) return refused;
            return launchGate
              .awaitCurrent(sessionId)
              .pipe(
                Effect.flatMap((release) =>
                  release === "cancelled"
                    ? Effect.fail(launchCancelled())
                    : release === "superseded"
                      ? refused
                      : attempt,
                ),
              );
          });
        return attempt;
      };

    const oneLaunch = (sessionId: SessionId) =>
      gatedLaunch(sessionId, Effect.fail(launchUnderWayError()));

    /**
     * An agent Mend recovers on its own after a restart (SLNT-167). It waits for a launch under
     * way instead of being refused, then holds the gate as any launch does: no launch is admitted
     * against the agent it is about to replace, and it never starts over what such a launch
     * started. It reads what it recovers again once it holds the gate.
     */
    const queuedLaunch =
      (sessionId: SessionId) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        launchGate.runWhenFree(sessionId)(
          stoppedLaunch(sessionId)(holdingLaunch(sessionId)(effect)),
        );

    /**
     * A launch verb, run detached and joined: the caller waits for it as before, but a caller
     * interrupted meanwhile (an HTTP client that gave up, a phone app sent to the background)
     * interrupts only its wait. Before, it cut the launch wherever it stood — after the agent
     * started and before its process row and `running` were written (alpha 2026-09-30).
     */
    const detached = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.forkIn(effect, scope).pipe(Effect.flatMap(Fiber.join));

    /**
     * The public launch verbs only (SLNT-167): the launch runs over what its caller named, as
     * the session reads once the launch holds the gate, after any Stop queued ahead of it. A
     * refusal tears nothing down and writes nothing; while another launch verb holds the gate,
     * the refusal says so in the same terms. Resume, handoff and follow-up keep `oneLaunch`.
     */
    const admittedLaunch =
      (sessionId: SessionId, { over, onAdmitted }: LaunchAdmission = { over: Restart }) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        gatedLaunch(
          sessionId,
          sessions
            .byId(sessionId)
            .pipe(
              Effect.flatMap((session) =>
                Effect.fail(refusalError(sessionId, underWayRefusal(over, session.settledAt))),
              ),
            ),
        )(
          Effect.gen(function* () {
            const session = yield* sessions.byId(sessionId);
            const refusal = refusalOf(over, {
              status: session.status,
              settledAt: session.settledAt,
              agentLive: yield* agentIsLive(session, "replaceable"),
              underWay: false,
              agentRan: agentRanIn(yield* processes.listForSession(sessionId)),
            });
            if (refusal !== null) return yield* refusalError(sessionId, refusal);
            if (onAdmitted !== undefined) yield* onAdmitted;
            return yield* effect;
          }),
        );

    return { detached, oneLaunch, queuedLaunch, admittedLaunch, gatedLaunch };
  });

export type Gating = Effect.Success<ReturnType<typeof makeGating>>;
