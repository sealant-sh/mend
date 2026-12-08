import {
  StoreFailure,
  NotFound,
  SessionNotSteerable,
  CurrentUser,
  deviceIdOf,
} from "@mend/api-contracts";
import { SessionsRepo, SessionControlEventsRepo } from "@mend/db";
import type { SessionId } from "@mend/domain";
import { runsInTerminal, type SessionControlKind } from "@mend/domain/workbench";
import { LaunchActions, type SessionTurnRefusedError } from "@mend/sessions";
import { Effect, Option } from "effect";

import { engineFailureAsStoreFailure } from "../../../engine-failure.ts";

/** What more than one part of the sessions group reads. */

/**
 * `attempt` in a stopped conversation the request asks to resume. When `attempt` finds nothing
 * live, Mend resumes the session on its own harness and tries `attempt` once more. A resume
 * another request already made counts as made; one still under way is waited for. If that one
 * left nothing live, this request resumes the session itself, so its failure is this request's
 * to report. A session that resumes in a terminal is not resumed for a message: it is typed to
 * there.
 */
export const resumingInto = <A, E, R>(
  sessionId: SessionId,
  attempt: Effect.Effect<A, E, R>,
  notLive: (error: E) => boolean,
) =>
  attempt.pipe(
    Effect.catchIf(notLive, (refused) =>
      Effect.gen(function* () {
        // The session's recorded mode (SLNT-1235): a terminal is typed to, never resumed for this.
        const mode = (yield* (yield* SessionsRepo).byId(sessionId).pipe(Effect.option)).pipe(
          Option.map((session) => session.mode),
          Option.getOrNull,
        );
        if (runsInTerminal(mode)) return yield* Effect.fail(refused);
        const launchActions = yield* LaunchActions;
        // Another request's resume got there first (its agent is live), or is still under way
        // (waited for): either way this request's resume is made.
        const joined = yield* resumeAgent(sessionId, null, false).pipe(
          Effect.as(false),
          Effect.catchTag("SessionResumeRefusedError", (refusal) =>
            refusal.reason === "agent-live"
              ? Effect.succeed(false)
              : launchActions.awaitLaunch(sessionId).pipe(Effect.as(true)),
          ),
        );
        if (!joined) return yield* attempt;
        return yield* attempt.pipe(
          Effect.catchIf(notLive, () =>
            resumeAgent(sessionId, null, false).pipe(
              Effect.catchTag("SessionResumeRefusedError", asStoreFailure),
              Effect.andThen(attempt),
            ),
          ),
        );
      }),
    ),
  );

/**
 * A message in a stopped conversation the request asks to resume (SLNT-1666). Like
 * `resumingInto`, except that the request never waits for the resumed agent: a resume can build a
 * workspace image for many minutes, longer than the server holds a request open. When `attempt`
 * finds nothing live, Mend starts the resume on the session's own harness, or finds the one
 * another request started, and waits only until that resume's conversation launch is admitted;
 * from then on the engine keeps the message for the agent it brings up, and `attempt` answers
 * at once. The resume goes on without the request. One that ends before that (refused, or
 * already done) is waited for as before: its refusal is this request's to report.
 */
export const resumingMessageInto = <A, E, R>(
  sessionId: SessionId,
  attempt: Effect.Effect<A, E, R>,
  notLive: (error: E) => boolean,
) =>
  attempt.pipe(
    Effect.catchIf(notLive, (refused) =>
      Effect.gen(function* () {
        const mode = (yield* (yield* SessionsRepo).byId(sessionId).pipe(Effect.option)).pipe(
          Option.map((session) => session.mode),
          Option.getOrNull,
        );
        if (runsInTerminal(mode)) return yield* Effect.fail(refused);
        const launchActions = yield* LaunchActions;
        const started = launchActions.awaitConversationStart(sessionId);
        // The resume, raced against its conversation launch's admission: the refusal it answered,
        // null once it ended with its agent live or once a message can wait for it. The loser of
        // the race is only this request's wait: the resume runs detached from it (`LaunchActions`).
        const resumed = Effect.raceFirst(
          resumeAgent(sessionId, null, false).pipe(
            Effect.as(null),
            Effect.catchTag("SessionResumeRefusedError", Effect.succeed),
          ),
          started.pipe(Effect.as(null)),
        );
        const refusal = yield* resumed;
        // Another request's resume is still under way (or one a Stop cancelled is standing down):
        // the message waits for it to end or to be a conversation start.
        if (refusal !== null && refusal.reason !== "agent-live")
          yield* Effect.raceFirst(launchActions.awaitLaunch(sessionId), started);
        // Whatever it waited for left nothing live: this request resumes the session itself, once,
        // and its refusal is this request's to report.
        return yield* attempt.pipe(
          Effect.catchIf(notLive, () =>
            Effect.gen(function* () {
              const again = yield* resumed;
              if (again !== null) return yield* asStoreFailure(again);
              return yield* attempt;
            }),
          ),
        );
      }),
    ),
  );

/** A refusal a client shows as it is, in the engine's words. */
export const asStoreFailure = (error: { readonly message: string }) =>
  Effect.fail(new StoreFailure({ message: error.message }));

/**
 * Relaunch the agent a session ended (`POST /sessions/:id/resume`, and a message that asks to
 * resume), its refusals in words a client shows as they are. A resume the session does not take
 * (`SessionResumeRefusedError`: already live, or a launch under way) keeps its tag, so a message
 * that asks to resume can tell the two apart.
 */
export const resumeAgent = (sessionId: SessionId, harness: string | null, fresh: boolean) =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    const launchActions = yield* LaunchActions;
    return yield* launchActions
      .resumeSession(
        sessionId,
        harness,
        fresh,
        caller.user.id,
        deviceIdOf(caller.credential) ?? null,
      )
      .pipe(
        Effect.catchTag("SessionNotFoundError", () => Effect.fail(new NotFound({ id: sessionId }))),
        Effect.catchTag("LegacyBenchReadOnlyError", () =>
          Effect.fail(new StoreFailure({ message: "Legacy bench sessions are review-only." })),
        ),
        Effect.catchTag("ProjectNotFoundError", () => Effect.fail(new NotFound({ id: sessionId }))),
        Effect.catchTag("SessionNotLiveError", () =>
          Effect.fail(new StoreFailure({ message: "The retained workspace is not reachable." })),
        ),
        engineFailureAsStoreFailure,
      );
  });

/** A refused turn as the API says it: the sender's own login named when it refused. */
export const turnRefusal = (sessionId: SessionId, error: SessionTurnRefusedError) =>
  new SessionNotSteerable({
    sessionId,
    message: error.message,
    ...(error.login === undefined ? {} : { login: error.login }),
  });

/** Record who steered a session, after the act succeeded (docs/adr/0003). */
export const recordControl = (
  sessionId: SessionId,
  kind: SessionControlKind,
  refId: string | null,
) =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    yield* (yield* SessionControlEventsRepo).record({
      sessionId,
      actorUserId: caller.user.id,
      kind,
      refId,
    });
  });
