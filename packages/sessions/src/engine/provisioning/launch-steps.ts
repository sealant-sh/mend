import { SessionsRepo, SessionProcessesRepo, ScreensRepo } from "@mend/db";
import {
  type SessionId,
  type WorkspaceImage,
  SealantWorkspaceId,
  imageHasScreen,
} from "@mend/domain";
import { isLiveAgentProcess, type DisplayNumber } from "@mend/domain/workbench";
import { Effect, Clock, Layer } from "effect";
import * as Context from "effect/Context";

import { type ScreenUser } from "../../screen/script.ts";

/** Small steps every launch takes: the session's display reserved, whether its screen is still wanted, and each step's time logged. */
export interface LaunchStepsShape {
  /**
   * Whether the session still runs: unsettled, with a live agent. Read under the screen's own
   * lock, so a screen Mend starts by itself never lands after the session stopped.
   */
  readonly screenWanted: (sessionId: SessionId) => Effect.Effect<boolean>;
  readonly timeLaunchStep: (
    sessionId: SessionId,
    phase: string,
  ) => <A, E, R>(operation: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /**
   * The session's display in this workspace for a process it opens there as its person (ADR
   * 0020, "One display per session"): reserved at its first launch when the workspace's image
   * has a screen, kept for the session's life; null without a screen, without a person (the
   * screen runs only as one), or with every display taken.
   */
  readonly displayOfLaunch: (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
    image: WorkspaceImage | null,
    user: ScreenUser | null,
  ) => Effect.Effect<{ display: DisplayNumber; user: ScreenUser } | null>;
}

/** Small steps every launch takes: the session's display reserved, whether its screen is still wanted, and each step's time logged. */
export class LaunchSteps extends Context.Service<LaunchSteps, LaunchStepsShape>()(
  "@mend/sessions/engine/provisioning/LaunchSteps",
) {
  static readonly make: Effect.Effect<
    LaunchStepsShape,
    never,
    SessionProcessesRepo | ScreensRepo | SessionsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const screens = yield* ScreensRepo;

    /**
     * The session's display in this workspace for a process it opens there as its person (ADR
     * 0020, "One display per session"): reserved at its first launch when the workspace's image
     * has a screen, kept for the session's life; null without a screen, without a person (the
     * screen runs only as one), or with every display taken.
     */
    const displayOfLaunch = (
      sessionId: SessionId,
      workspaceId: SealantWorkspaceId,
      image: WorkspaceImage | null,
      user: ScreenUser | null,
    ) =>
      user !== null && imageHasScreen(image)
        ? screens.reserve({ sessionId, workspaceId }).pipe(
            Effect.map((screen) => ({ display: screen.display, user })),
            Effect.catchTag("ScreenDisplaysFullError", () =>
              Effect.logWarning("session engine: no display left for the session's screen").pipe(
                Effect.annotateLogs({ sessionId, workspaceId }),
                Effect.as(null),
              ),
            ),
          )
        : Effect.succeed(null);

    /**
     * Whether the session still runs: unsettled, with a live agent. Read under the screen's own
     * lock, so a screen Mend starts by itself never lands after the session stopped.
     */
    const screenWanted = (sessionId: SessionId) =>
      Effect.gen(function* () {
        const session = yield* sessions
          .byId(sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (session === null || session.settledAt !== null) return false;
        return (yield* processes.listForSession(sessionId)).some(isLiveAgentProcess);
      });

    // A cold launch crosses several SDK boundaries. Keep their elapsed time visible in the
    // ordinary logs, without argv, paths, credentials, output or error contents.
    const timeLaunchStep =
      (sessionId: SessionId, phase: string) =>
      <A, E, R>(operation: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
        Effect.suspend(() => {
          const started = clock.currentTimeNanosUnsafe();
          return operation.pipe(
            Effect.onExit((exit) =>
              Effect.logInfo("session engine: launch timing").pipe(
                Effect.annotateLogs({
                  sessionId,
                  phase,
                  outcome: exit._tag,
                  elapsedMs: Number(clock.currentTimeNanosUnsafe() - started) / 1_000_000,
                }),
              ),
            ),
          );
        });

    return LaunchSteps.of({ screenWanted, timeLaunchStep, displayOfLaunch });
  });
  static readonly layerNoDeps: Layer.Layer<
    LaunchSteps,
    never,
    SessionProcessesRepo | ScreensRepo | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    LaunchSteps,
    never,
    SessionProcessesRepo | ScreensRepo | SessionsRepo
  > = this.layerNoDeps;
}
